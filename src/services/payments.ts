import { DuplicateKeyError, baseDoc } from "@/core/store";
import type { VerifyResult } from "@/core/gateway";
import { verifyPaystackSignature } from "@/core/security";
import { Actor, AppError, Ctx, audit, forbidden, notFound, notify, notifyAdmins } from "./context";
import { creditSale, reverseSale } from "./wallet";
import { getSettings } from "./settings";

export type SettleOutcome = "paid" | "already_paid" | "failed" | "pending" | "mismatch" | "unknown_order";

/**
 * Settle an order from a gateway-verified result. The ONLY way an order becomes "paid".
 *
 * Idempotency: the pending→paid transition is a single conditional write, so exactly one caller "wins" and runs
 * the one-time side effects (sales counters, notifications). Seller credits are written with unique idempotency
 * keys on every call, so a replay — duplicate webhook, callback + webhook race, retry after a crash — can only
 * fill in anything missing; it can never double-credit.
 */
export async function settleOrder(ctx: Ctx, reference: string, v: VerifyResult): Promise<SettleOutcome> {
  const order = await ctx.store.orders.findOne({ reference });
  const payment = await ctx.store.payments.findOne({ reference });
  if (!order || !payment) return "unknown_order";

  if (v.status === "success") {
    // Never trust the amount/currency/reference blindly: they must match what we stored when the order was created.
    if (v.reference !== reference || v.amountMinor !== order.totalMinor || v.currency !== order.currency) {
      await ctx.store.payments.updateOne({ id: payment.id }, { $set: { failureReason: `Amount mismatch: expected ${order.totalMinor} ${order.currency}, got ${v.amountMinor} ${v.currency}` } });
      await audit(ctx, null, "payment.mismatch", { type: "order", id: order.id }, { expected: order.totalMinor, got: v.amountMinor, currency: v.currency });
      await notifyAdmins(ctx, "payment_mismatch", "Payment amount mismatch", `Order ${reference} was paid with an unexpected amount and was NOT fulfilled.`, "/admin/payments");
      return "mismatch";
    }
    return completeOrder(ctx, reference, { channel: v.channel, gatewayTransactionId: v.gatewayTransactionId });
  }

  if (v.status === "failed" || v.status === "abandoned") {
    const flipped = await ctx.store.orders.updateOne({ id: order.id, status: "pending" }, { $set: { status: "failed" } });
    if (flipped) {
      await ctx.store.payments.updateOne({ id: payment.id }, { $set: { status: "failed", failureReason: v.failureReason ?? v.status } });
      await notify(ctx, order.buyerId, "payment_failed", "Payment failed", "Your payment did not go through. You have not been charged for this order.", "/cart");
      return "failed";
    }
    return order.status === "paid" ? "already_paid" : "failed";
  }
  return "pending";
}

/** Marks a pending/failed order paid and runs fulfilment. Callers must have verified the payment first. */
export async function completeOrder(ctx: Ctx, reference: string, info: { channel?: string; gatewayTransactionId?: string }): Promise<SettleOutcome> {
  const order = await ctx.store.orders.findOne({ reference });
  const payment = await ctx.store.payments.findOne({ reference });
  if (!order || !payment) return "unknown_order";

  const won = await ctx.store.orders.updateOne({ id: order.id, status: { $in: ["pending", "failed"] } }, { $set: { status: "paid", paidAt: ctx.now() } });
  if (won) {
    await ctx.store.payments.updateOne({ id: payment.id }, { $set: { status: "success", channel: info.channel, gatewayTransactionId: info.gatewayTransactionId, failureReason: undefined } });
  } else if (order.status !== "paid") {
    return "already_paid"; // refunded: never resurrect
  }

  const settings = await getSettings(ctx);
  const items = await ctx.store.order_items.find({ orderId: order.id });
  for (const item of items) {
    await creditSale(ctx, item, settings.earningsHoldDays); // idempotent per item
    if (won) {
      await ctx.store.products.updateOne({ id: item.productId }, { $inc: { salesCount: 1 } });
      if (item.sellerId) {
        const seller = await ctx.store.seller_profiles.findById(item.sellerId);
        if (seller) await notify(ctx, seller.userId, "new_order", "New sale", `"${item.productTitle}" was purchased.`, "/seller/sales");
      }
    }
  }
  if (won) {
    await notify(ctx, order.buyerId, "purchase_success", "Purchase successful", "Your downloads are ready.", `/account/orders/${order.id}`);
    return "paid";
  }
  return "already_paid";
}

/** Browser returned from the gateway: ask the gateway (not the browser) what happened. */
export async function verifyAndSettle(ctx: Ctx, actor: Actor | null, reference: string) {
  if (!ctx.gateway) throw new AppError(503, "payments_not_configured", "Payments are not configured");
  const order = await ctx.store.orders.findOne({ reference });
  if (!order || (actor && order.buyerId !== actor.userId && actor.role !== "admin")) throw notFound("Order not found");
  const result = await ctx.gateway.verify(reference);
  const outcome = await settleOrder(ctx, reference, result);
  return { outcome, orderId: order.id };
}

/**
 * Webhook entry point. Order of checks: signature → dedupe → server-side verification → settle.
 * The webhook body is never used as proof of payment; we re-fetch the transaction from the gateway.
 */
export async function handleWebhook(ctx: Ctx, rawBody: string, signature: string | null, secretKey: string) {
  if (!verifyPaystackSignature(rawBody, signature, secretKey)) throw new AppError(401, "bad_signature", "Invalid signature");
  let payload: { event?: string; data?: { id?: number | string; reference?: string } };
  try { payload = JSON.parse(rawBody); } catch { throw new AppError(400, "bad_request", "Invalid JSON"); }
  const event = String(payload.event ?? "");
  const data = payload.data ?? {};
  const reference = data.reference ? String(data.reference) : undefined;
  const eventKey = `paystack:${event}:${data.id ?? reference ?? "unknown"}`;

  let record;
  try {
    record = await ctx.store.payment_events.insert({ ...baseDoc(), eventKey, provider: "paystack", type: event, reference });
  } catch (e) {
    if (!(e instanceof DuplicateKeyError)) throw e;
    record = await ctx.store.payment_events.findOne({ eventKey });
    if (record?.processedAt) return { duplicate: true, outcome: null as SettleOutcome | null }; // already handled: acknowledge, do nothing
  }

  let outcome: SettleOutcome | null = null;
  if ((event === "charge.success" || event === "charge.failed") && reference) {
    if (!ctx.gateway) throw new AppError(503, "payments_not_configured", "Payments are not configured");
    outcome = await settleOrder(ctx, reference, await ctx.gateway.verify(reference));
  }
  await ctx.store.payment_events.updateOne({ eventKey }, { $set: { processedAt: ctx.now() } });
  return { duplicate: false, outcome };
}

/**
 * Admin refund: flips the order to refunded, reverses the seller ledger entries and ends download access.
 * The money itself is returned to the buyer through the Paystack dashboard/API; this records and enforces it here.
 */
export async function refundOrder(ctx: Ctx, actor: Actor, orderId: string) {
  if (actor.role !== "admin") throw forbidden();
  const order = await ctx.store.orders.findById(orderId);
  if (!order) throw notFound("Order not found");
  if (order.status !== "paid" && order.status !== "refunded") throw new AppError(409, "conflict", "Only paid orders can be refunded");
  const items = await ctx.store.order_items.find({ orderId });
  // Reverse ledger first: if a seller already withdrew the money this throws and the order stays paid.
  for (const item of items) await reverseSale(ctx, item);
  if (order.status === "paid") {
    await ctx.store.orders.updateOne({ id: orderId, status: "paid" }, { $set: { status: "refunded", refundedAt: ctx.now() } });
    await ctx.store.payments.updateOne({ orderId }, { $set: { status: "refunded" } });
    await notify(ctx, order.buyerId, "order_refunded", "Order refunded", `Order ${order.reference} was refunded.`, `/account/orders/${order.id}`);
  }
  await audit(ctx, actor.userId, "order.refund", { type: "order", id: orderId });
}
