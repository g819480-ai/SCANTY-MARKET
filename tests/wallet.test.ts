import test from "node:test";
import assert from "node:assert/strict";
import { buyAndPay, expectStatus, makeAdmin, makeBuyer, makeCategory, makeCtx, makeProduct, makeSeller, type TestEnv } from "./helpers";
import * as auth from "@/services/auth";
import * as wallet from "@/services/wallet";
import * as payments from "@/services/payments";
import * as q from "@/services/queries";
import * as settings from "@/services/settings";

/** Seller with GHS 90 earned (after the hold), and an approved payout account. */
async function richSeller(holdDays = 0) {
  const ctx = makeCtx();
  const admin = await makeAdmin(ctx);
  await settings.updateSettings(ctx, admin, { earningsHoldDays: holdDays, minWithdrawalMinor: 1000 });
  const cat = await makeCategory(ctx, admin);
  const seller = await makeSeller(ctx, admin, "seller@x.com");
  const product = await makeProduct(ctx, seller.actor, cat.id, "100.00", "Earner", admin);
  const buyer = await makeBuyer(ctx, "buyer@x.com");
  await buyAndPay(ctx, buyer, [product.id]);
  const acct = await auth.addPayoutAccount(ctx, seller.actor, { kind: "mobile_money", provider: "MTN", accountName: "Kofi Mensah", accountNumber: "0244123456" });
  await auth.approvePayoutAccount(ctx, admin, seller.sellerId, acct.id);
  return { ctx, admin, seller, product, buyer, acct, cat };
}

const walletOf = (ctx: TestEnv, sellerId: string) => ctx.store.wallets.findOne({ sellerId }).then((w) => w!);

test("earnings stay pending during the hold period, then become available", async () => {
  const { ctx, seller } = await richSeller(7);
  let w = await walletOf(ctx, seller.sellerId);
  assert.deepEqual([w.pendingMinor, w.availableMinor], [9000, 0]);
  ctx.clock.t += 6 * 86_400_000;
  assert.equal(await wallet.releaseMaturedEarnings(ctx), 0);
  ctx.clock.t += 2 * 86_400_000;
  assert.equal(await wallet.releaseMaturedEarnings(ctx), 1);
  assert.equal(await wallet.releaseMaturedEarnings(ctx), 0); // idempotent
  w = await walletOf(ctx, seller.sellerId);
  assert.deepEqual([w.pendingMinor, w.availableMinor, w.lifetimeEarningsMinor], [0, 9000, 9000]);
});

test("wallet dashboard figures: sales, revenue, orders, available/pending", async () => {
  const { ctx, seller } = await richSeller(7);
  const d = await q.sellerDashboard(ctx, seller.actor);
  assert.deepEqual(d.stats, { totalSales: 1, totalRevenueMinor: 10000, totalOrders: 1, availableMinor: 0, pendingMinor: 9000 });
  assert.equal(JSON.stringify(d.sales).includes("buyerId"), false);
});

test("withdrawal happy path: request → pending → approve → paid, balances and notifications follow", async () => {
  const { ctx, admin, seller, acct } = await richSeller(0);
  const wd = await wallet.requestWithdrawal(ctx, seller.actor, 6000, acct.id);
  assert.equal(wd.status, "pending");
  let w = await walletOf(ctx, seller.sellerId);
  assert.equal(w.availableMinor, 3000); // held immediately
  await wallet.reviewWithdrawal(ctx, admin, wd.id, "approve");
  await wallet.markWithdrawalPaid(ctx, admin, wd.id, "MOMO-TXN-123");
  w = await walletOf(ctx, seller.sellerId);
  assert.deepEqual([w.availableMinor, w.withdrawnMinor, w.lifetimeEarningsMinor], [3000, 6000, 9000]);
  assert.equal((await ctx.store.withdrawal_requests.findById(wd.id))!.status, "paid");
  for (const type of ["withdrawal_requested", "withdrawal_approved", "withdrawal_paid"])
    assert.ok(await ctx.store.notifications.findOne({ userId: seller.actor.userId, type }), type);
  assert.equal((await wallet.reconcileWallet(ctx, seller.sellerId)).availableMinor, 3000);
});

test("rejected withdrawal returns the funds; reviewing twice is refused", async () => {
  const { ctx, admin, seller, acct } = await richSeller(0);
  const wd = await wallet.requestWithdrawal(ctx, seller.actor, 5000, acct.id);
  await wallet.reviewWithdrawal(ctx, admin, wd.id, "reject", "Details mismatch");
  assert.equal((await walletOf(ctx, seller.sellerId)).availableMinor, 9000);
  await expectStatus(wallet.reviewWithdrawal(ctx, admin, wd.id, "reject"), 409);
  await expectStatus(wallet.reviewWithdrawal(ctx, admin, wd.id, "approve"), 409);
  assert.equal((await walletOf(ctx, seller.sellerId)).availableMinor, 9000); // not credited twice
  assert.ok(await ctx.store.notifications.findOne({ userId: seller.actor.userId, type: "withdrawal_rejected" }));
});

test("cannot withdraw more than available, below the minimum, pending money, or to unapproved accounts", async () => {
  const { ctx, seller, acct } = await richSeller(0);
  await expectStatus(wallet.requestWithdrawal(ctx, seller.actor, 9001, acct.id), 400);
  await expectStatus(wallet.requestWithdrawal(ctx, seller.actor, 500, acct.id), 400);
  await expectStatus(wallet.requestWithdrawal(ctx, seller.actor, -5000, acct.id), 400);
  await expectStatus(wallet.requestWithdrawal(ctx, seller.actor, 1.5, acct.id), 400);
  await expectStatus(wallet.requestWithdrawal(ctx, seller.actor, "9000", acct.id), 400);
  await expectStatus(wallet.requestWithdrawal(ctx, seller.actor, 2000, "not-my-account"), 400);
  const fresh = await auth.addPayoutAccount(ctx, seller.actor, { kind: "bank", provider: "GCB", accountName: "Kofi", accountNumber: "1234567890" });
  await expectStatus(wallet.requestWithdrawal(ctx, seller.actor, 2000, fresh.id), 400); // not approved
  const h = await richSeller(7);
  await expectStatus(wallet.requestWithdrawal(h.ctx, h.seller.actor, 2000, h.acct.id), 400); // all pending
});

test("concurrent withdrawal requests cannot overdraw (no double spend)", async () => {
  const { ctx, seller, acct } = await richSeller(0); // 9000 available
  const results = await Promise.allSettled(Array.from({ length: 5 }, () => wallet.requestWithdrawal(ctx, seller.actor, 5000, acct.id)));
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  const w = await walletOf(ctx, seller.sellerId);
  assert.equal(w.availableMinor, 4000);
  assert.ok(w.availableMinor >= 0);
  assert.equal((await wallet.reconcileWallet(ctx, seller.sellerId)).availableMinor, 4000);
});

test("only admins can review or pay withdrawals; sellers cannot touch other sellers' payout accounts or wallets", async () => {
  const { ctx, admin, seller, acct } = await richSeller(0);
  const wd = await wallet.requestWithdrawal(ctx, seller.actor, 2000, acct.id);
  await expectStatus(wallet.reviewWithdrawal(ctx, seller.actor, wd.id, "approve"), 403);
  await expectStatus(wallet.markWithdrawalPaid(ctx, seller.actor, wd.id, "REF-1"), 403);
  await expectStatus(auth.approvePayoutAccount(ctx, seller.actor, seller.sellerId, acct.id), 403);
  await expectStatus(wallet.markWithdrawalPaid(ctx, admin, wd.id, "REF-1"), 409); // must be approved first
  const other = await makeSeller(ctx, admin, "other@x.com", "Other Shop");
  await expectStatus(wallet.requestWithdrawal(ctx, other.actor, 2000, acct.id), 400); // someone else's account id
  assert.equal((await wallet.sellerWallet(ctx, other.actor)).wallet.availableMinor, 0);
  const buyer = await makeBuyer(ctx, "nosell@x.com");
  await expectStatus(wallet.sellerWallet(ctx, buyer), 403);
  await expectStatus(wallet.requestWithdrawal(ctx, buyer, 2000, acct.id), 403);
});

test("refund of already-available earnings is reversed; refund after withdrawal is blocked, not negative", async () => {
  const { ctx, admin, seller, acct, product } = await richSeller(0);
  const buyer2 = await makeBuyer(ctx, "b2@x.com");
  const second = await buyAndPay(ctx, buyer2, [product.id]);
  assert.equal((await walletOf(ctx, seller.sellerId)).availableMinor, 18000);
  await payments.refundOrder(ctx, admin, second.orderId);
  assert.equal((await walletOf(ctx, seller.sellerId)).availableMinor, 9000);

  const wd = await wallet.requestWithdrawal(ctx, seller.actor, 9000, acct.id); // withdraw everything
  const buyer3 = await makeBuyer(ctx, "b3@x.com");
  const first = (await ctx.store.orders.find({ buyerId: (await ctx.store.users.findOne({ email: "buyer@x.com" }))!.id }))[0];
  await expectStatus(payments.refundOrder(ctx, admin, first.id), 409);
  assert.equal((await ctx.store.orders.findById(first.id))!.status, "paid"); // unchanged
  assert.equal((await walletOf(ctx, seller.sellerId)).availableMinor, 0); // never negative
  void wd; void buyer3;
  assert.equal((await wallet.reconcileWallet(ctx, seller.sellerId)).availableMinor, 0);
});

test("wallet projection always equals the ledger after a mixed history", async () => {
  const { ctx, admin, seller, acct, product } = await richSeller(0);
  const b2 = await makeBuyer(ctx, "b2@x.com");
  await buyAndPay(ctx, b2, [product.id]);
  const wd1 = await wallet.requestWithdrawal(ctx, seller.actor, 4000, acct.id);
  await wallet.reviewWithdrawal(ctx, admin, wd1.id, "approve");
  await wallet.markWithdrawalPaid(ctx, admin, wd1.id, "REF-A");
  const wd2 = await wallet.requestWithdrawal(ctx, seller.actor, 3000, acct.id);
  await wallet.reviewWithdrawal(ctx, admin, wd2.id, "reject");
  const cached = await walletOf(ctx, seller.sellerId);
  const truth = await wallet.reconcileWallet(ctx, seller.sellerId);
  for (const k of ["availableMinor", "pendingMinor", "lifetimeEarningsMinor", "withdrawnMinor", "commissionDeductedMinor"] as const)
    assert.equal(cached[k], truth[k], k);
  assert.equal(truth.availableMinor, 14000);
  assert.equal(truth.withdrawnMinor, 4000);
});
