import { baseDoc, DuplicateKeyError } from "@/core/store";
import type * as T from "@/core/types";
import { Actor, AppError, Ctx, audit, badRequest, conflict, forbidden, notFound, notify, requireAdmin } from "./context";
import { getSettings } from "./settings";

/**
 * LEDGER MODEL (all amounts are positive minor units; direction is implied by type/status)
 *
 *   sale_credit        status pending|available|reversed   -> seller's share of a sale
 *   refund_reversal    audit row proving a sale_credit was reversed
 *   withdrawal_hold    available -= amount (on request)
 *   withdrawal_release available += amount (on rejection)
 *   withdrawal_paid    withdrawn += amount (on payout)
 *
 *   available = Σ sale_credit(available) − Σ hold + Σ release
 *   pending   = Σ sale_credit(pending)
 *   lifetime  = Σ sale_credit(pending|available)
 *   withdrawn = Σ withdrawal_paid
 *
 * Every ledger row has a unique idempotencyKey, so replays (duplicate webhooks, retries, crashes) can never
 * credit twice. The `wallets` document is a cached projection updated with atomic $inc operations;
 * `reconcileWallet` recomputes it from the ledger and is the source of truth if the two ever diverge.
 * Sellers have no API that writes either collection.
 */

export async function ensureWallet(ctx: Ctx, sellerId: string): Promise<T.Wallet> {
  const existing = await ctx.store.wallets.findOne({ sellerId });
  if (existing) return existing;
  try {
    return await ctx.store.wallets.insert({
      ...baseDoc(), sellerId, availableMinor: 0, pendingMinor: 0, lifetimeEarningsMinor: 0, withdrawnMinor: 0, commissionDeductedMinor: 0,
    });
  } catch (e) {
    if (e instanceof DuplicateKeyError) return (await ctx.store.wallets.findOne({ sellerId }))!;
    throw e;
  }
}

/** Credit a seller for one order item. Returns false if this item was already credited. */
export async function creditSale(ctx: Ctx, item: T.OrderItem, holdDays: number): Promise<boolean> {
  if (!item.sellerId || item.sellerEarningsMinor <= 0) return false; // platform-owned or free: no earnings
  await ensureWallet(ctx, item.sellerId);
  const availableNow = holdDays <= 0;
  try {
    await ctx.store.wallet_transactions.insert({
      ...baseDoc(), sellerId: item.sellerId, type: "sale_credit", amountMinor: item.sellerEarningsMinor,
      grossMinor: item.priceMinor, commissionMinor: item.commissionMinor,
      status: availableNow ? "available" : "pending",
      availableAt: availableNow ? undefined : new Date(ctx.now().getTime() + holdDays * 86_400_000),
      orderItemId: item.id, idempotencyKey: `sale:${item.id}`,
    });
  } catch (e) {
    if (e instanceof DuplicateKeyError) return false; // already credited — never credit twice
    throw e;
  }
  await ctx.store.wallets.updateOne({ sellerId: item.sellerId }, {
    $inc: {
      [availableNow ? "availableMinor" : "pendingMinor"]: item.sellerEarningsMinor,
      lifetimeEarningsMinor: item.sellerEarningsMinor,
      commissionDeductedMinor: item.commissionMinor,
    },
  });
  return true;
}

/** Move earnings whose hold period has passed from pending to available. Safe to run repeatedly. */
export async function releaseMaturedEarnings(ctx: Ctx, sellerId?: string): Promise<number> {
  const filter: Record<string, unknown> = { type: "sale_credit", status: "pending", availableAt: { $lte: ctx.now() } };
  if (sellerId) filter.sellerId = sellerId;
  const due = await ctx.store.wallet_transactions.find(filter, { limit: 500 });
  let moved = 0;
  for (const tx of due) {
    const claimed = await ctx.store.wallet_transactions.updateOne({ id: tx.id, status: "pending" }, { $set: { status: "available" } });
    if (!claimed) continue;
    await ctx.store.wallets.updateOne({ sellerId: tx.sellerId }, { $inc: { pendingMinor: -tx.amountMinor, availableMinor: tx.amountMinor } });
    moved++;
  }
  return moved;
}

/** Reverse the seller credit for a refunded item. */
export async function reverseSale(ctx: Ctx, item: T.OrderItem): Promise<void> {
  if (!item.sellerId || item.sellerEarningsMinor <= 0) return;
  const credit = await ctx.store.wallet_transactions.findOne({ idempotencyKey: `sale:${item.id}` });
  if (!credit) return;
  try {
    await ctx.store.wallet_transactions.insert({
      ...baseDoc(), sellerId: item.sellerId, type: "refund_reversal", amountMinor: credit.amountMinor, status: "settled",
      orderItemId: item.id, idempotencyKey: `refund:${item.id}`,
    });
  } catch (e) {
    if (e instanceof DuplicateKeyError) return; // already reversed
    throw e;
  }
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const fresh = (await ctx.store.wallet_transactions.findById(credit.id))!;
      const amt = fresh.amountMinor;
      if (fresh.status === "pending") {
        if (await ctx.store.wallet_transactions.updateOne({ id: fresh.id, status: "pending" }, { $set: { status: "reversed" } })) {
          await ctx.store.wallets.updateOne({ sellerId: fresh.sellerId }, { $inc: { pendingMinor: -amt, lifetimeEarningsMinor: -amt, commissionDeductedMinor: -item.commissionMinor } });
          return;
        }
      } else if (fresh.status === "available") {
        // never let the balance go negative
        const debited = await ctx.store.wallets.updateOne(
          { sellerId: fresh.sellerId, availableMinor: { $gte: amt } },
          { $inc: { availableMinor: -amt, lifetimeEarningsMinor: -amt, commissionDeductedMinor: -item.commissionMinor } },
        );
        if (!debited) throw conflict("The seller has already withdrawn these earnings. Resolve this refund manually before retrying.");
        if (await ctx.store.wallet_transactions.updateOne({ id: fresh.id, status: "available" }, { $set: { status: "reversed" } })) return;
        // status changed under us: undo the debit and retry
        await ctx.store.wallets.updateOne({ sellerId: fresh.sellerId }, { $inc: { availableMinor: amt, lifetimeEarningsMinor: amt, commissionDeductedMinor: item.commissionMinor } });
      } else return; // already reversed
    }
    throw conflict("Could not reverse earnings; please retry");
  } catch (e) {
    // allow a later retry to start again
    await ctx.store.wallet_transactions.deleteOne({ idempotencyKey: `refund:${item.id}` });
    throw e;
  }
}

/** Recompute a wallet from the ledger (source of truth) and overwrite the cached projection. */
export async function reconcileWallet(ctx: Ctx, sellerId: string): Promise<T.Wallet> {
  await ensureWallet(ctx, sellerId);
  const rows = await ctx.store.wallet_transactions.find({ sellerId });
  let available = 0, pending = 0, lifetime = 0, withdrawn = 0, commission = 0;
  for (const r of rows) {
    if (r.type === "sale_credit" && r.status !== "reversed") {
      lifetime += r.amountMinor;
      commission += r.commissionMinor ?? 0;
      if (r.status === "pending") pending += r.amountMinor; else available += r.amountMinor;
    } else if (r.type === "withdrawal_hold") available -= r.amountMinor;
    else if (r.type === "withdrawal_release") available += r.amountMinor;
    else if (r.type === "withdrawal_paid") withdrawn += r.amountMinor;
  }
  await ctx.store.wallets.updateOne({ sellerId }, { $set: { availableMinor: available, pendingMinor: pending, lifetimeEarningsMinor: lifetime, withdrawnMinor: withdrawn, commissionDeductedMinor: commission } });
  return (await ctx.store.wallets.findOne({ sellerId }))!;
}

// ----------------------------------------------------------- withdrawals
export async function requestWithdrawal(ctx: Ctx, actor: Actor, amountMinor: unknown, payoutAccountId: unknown) {
  const seller = await ctx.store.seller_profiles.findOne({ userId: actor.userId });
  if (!seller) throw forbidden("You do not have a seller account");
  if (seller.status !== "approved") throw forbidden("Your seller account is not active");
  if (typeof amountMinor !== "number" || !Number.isSafeInteger(amountMinor) || amountMinor <= 0) throw badRequest("Enter a valid amount");
  const settings = await getSettings(ctx);
  if (amountMinor < settings.minWithdrawalMinor) throw badRequest("Amount is below the minimum withdrawal");
  const account = seller.payoutAccounts.find((a) => a.id === payoutAccountId);
  if (!account) throw badRequest("Choose one of your payout accounts");
  if (!account.approved) throw badRequest("This payout account has not been approved yet");

  await releaseMaturedEarnings(ctx, seller.id);
  await ensureWallet(ctx, seller.id);
  // Atomic guard: the debit only succeeds if enough is available *at this instant*, so two concurrent requests cannot both pass.
  const debited = await ctx.store.wallets.updateOne({ sellerId: seller.id, availableMinor: { $gte: amountMinor } }, { $inc: { availableMinor: -amountMinor } });
  if (!debited) throw badRequest("Amount exceeds your available balance");
  try {
    const { id: _id, approved: _a, ...snapshot } = account;
    const wd = await ctx.store.withdrawal_requests.insert({
      ...baseDoc(), sellerId: seller.id, amountMinor, payoutAccountId: account.id, payoutSnapshot: snapshot, status: "pending",
    });
    await ctx.store.wallet_transactions.insert({
      ...baseDoc(), sellerId: seller.id, type: "withdrawal_hold", amountMinor, status: "settled", withdrawalId: wd.id, idempotencyKey: `wd-hold:${wd.id}`,
    });
    const admins = await ctx.store.users.find({ role: "admin", status: "active" });
    for (const a of admins) await notify(ctx, a.id, "withdrawal_requested", "Withdrawal requested", `${seller.storeName} requested a withdrawal.`, "/admin/withdrawals");
    await notify(ctx, seller.userId, "withdrawal_requested", "Withdrawal requested", "Your request is pending review.", "/seller/wallet");
    return wd;
  } catch (e) {
    await ctx.store.wallets.updateOne({ sellerId: seller.id }, { $inc: { availableMinor: amountMinor } }); // undo debit
    throw e;
  }
}

export async function reviewWithdrawal(ctx: Ctx, actor: Actor, id: string, decision: "approve" | "reject", note?: string) {
  requireAdmin(actor);
  const wd = await ctx.store.withdrawal_requests.findById(id);
  if (!wd) throw notFound("Withdrawal not found");
  const to = decision === "approve" ? "approved" : "rejected";
  // exactly one reviewer can move a request out of "pending"
  const claimed = await ctx.store.withdrawal_requests.updateOne({ id, status: "pending" }, { $set: { status: to, reviewedBy: actor.userId, reviewNote: note } });
  if (!claimed) throw conflict("This withdrawal has already been reviewed");
  const seller = (await ctx.store.seller_profiles.findById(wd.sellerId))!;
  if (decision === "reject") {
    try {
      await ctx.store.wallet_transactions.insert({
        ...baseDoc(), sellerId: wd.sellerId, type: "withdrawal_release", amountMinor: wd.amountMinor, status: "settled", withdrawalId: id, idempotencyKey: `wd-release:${id}`,
      });
      await ctx.store.wallets.updateOne({ sellerId: wd.sellerId }, { $inc: { availableMinor: wd.amountMinor } });
    } catch (e) { if (!(e instanceof DuplicateKeyError)) throw e; }
  }
  await notify(ctx, seller.userId, decision === "approve" ? "withdrawal_approved" : "withdrawal_rejected",
    decision === "approve" ? "Withdrawal approved" : "Withdrawal rejected",
    decision === "approve" ? "Your withdrawal was approved and will be paid out shortly." : `Your withdrawal was rejected${note ? `: ${note}` : ""}. The funds are back in your balance.`, "/seller/wallet");
  await audit(ctx, actor.userId, `withdrawal.${decision}`, { type: "withdrawal", id }, { amountMinor: wd.amountMinor });
}

/** Record that an approved withdrawal has actually been sent (bank/MoMo transfer reference required). */
export async function markWithdrawalPaid(ctx: Ctx, actor: Actor, id: string, payoutReference: string) {
  requireAdmin(actor);
  if (!payoutReference || payoutReference.trim().length < 3) throw badRequest("A payout reference is required");
  const wd = await ctx.store.withdrawal_requests.findById(id);
  if (!wd) throw notFound("Withdrawal not found");
  const claimed = await ctx.store.withdrawal_requests.updateOne({ id, status: "approved" }, { $set: { status: "paid", payoutReference: payoutReference.trim() } });
  if (!claimed) throw conflict("Only approved withdrawals can be marked as paid");
  try {
    await ctx.store.wallet_transactions.insert({
      ...baseDoc(), sellerId: wd.sellerId, type: "withdrawal_paid", amountMinor: wd.amountMinor, status: "settled", withdrawalId: id, idempotencyKey: `wd-paid:${id}`,
    });
    await ctx.store.wallets.updateOne({ sellerId: wd.sellerId }, { $inc: { withdrawnMinor: wd.amountMinor } });
  } catch (e) { if (!(e instanceof DuplicateKeyError)) throw e; }
  const seller = (await ctx.store.seller_profiles.findById(wd.sellerId))!;
  await notify(ctx, seller.userId, "withdrawal_paid", "Withdrawal paid", "Your withdrawal has been sent.", "/seller/wallet");
  await audit(ctx, actor.userId, "withdrawal.paid", { type: "withdrawal", id }, { payoutReference });
}

export async function sellerWallet(ctx: Ctx, actor: Actor) {
  const seller = await ctx.store.seller_profiles.findOne({ userId: actor.userId });
  if (!seller) throw forbidden("You do not have a seller account");
  await releaseMaturedEarnings(ctx, seller.id);
  const wallet = await ensureWallet(ctx, seller.id);
  const [transactions, withdrawals] = await Promise.all([
    ctx.store.wallet_transactions.find({ sellerId: seller.id }, { sort: { createdAt: -1 }, limit: 100 }),
    ctx.store.withdrawal_requests.find({ sellerId: seller.id }, { sort: { createdAt: -1 }, limit: 50 }),
  ]);
  return { wallet, transactions, withdrawals };
}

export { AppError };
