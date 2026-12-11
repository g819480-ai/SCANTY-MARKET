import { randomBytes } from "node:crypto";
import { baseDoc } from "@/core/store";
import type * as T from "@/core/types";
import { resolveCommissionBps, splitSale } from "@/core/money";
import { Actor, AppError, Ctx, badRequest, conflict, notFound } from "./context";
import { getSettings } from "./settings";
import { completeOrder } from "./payments";

export class PaymentsNotConfiguredError extends AppError {
  constructor() {
    super(503, "payments_not_configured", "Online payments are not available yet. Please try again later.");
  }
}

/**
 * Create an order from product ids. Prices, commission and ownership are all computed here on the server;
 * nothing money-related is accepted from the client except which products are wanted.
 */
export async function createCheckout(ctx: Ctx, actor: Actor, productIds: unknown) {
  if (!Array.isArray(productIds) || productIds.length === 0 || productIds.length > 20) throw badRequest("Choose between 1 and 20 products");
  const ids = [...new Set(productIds.map((x) => String(x)))];
  const buyer = await ctx.store.users.findById(actor.userId);
  if (!buyer) throw notFound("Account not found");
  const settings = await getSettings(ctx);

  const lines: { product: T.Product; split: ReturnType<typeof splitSale> }[] = [];
  for (const id of ids) {
    const product = await ctx.store.products.findById(id);
    if (!product || product.status !== "approved") throw badRequest("One of the products is no longer available");
    const seller = product.sellerId ? await ctx.store.seller_profiles.findById(product.sellerId) : null;
    if (product.sellerId && (!seller || seller.status !== "approved")) throw badRequest("One of the products is no longer available");
    if (seller && seller.userId === actor.userId) throw badRequest("You cannot buy your own product");
    if (await ownsProduct(ctx, actor.userId, product.id)) throw conflict(`You already own "${product.title}"`);
    const category = await ctx.store.categories.findById(product.categoryId);
    const bps = resolveCommissionBps({ sellerBps: seller?.commissionBps, categoryBps: category?.commissionBps, globalBps: settings.commissionBps });
    lines.push({ product, split: splitSale(product.priceMinor, bps, product.sellerId === null) });
  }
  const totalMinor = lines.reduce((s, l) => s + l.product.priceMinor, 0);
  if (totalMinor > 0 && !ctx.gateway) throw new PaymentsNotConfiguredError();

  const reference = `SCM-${Date.now().toString(36).toUpperCase()}-${randomBytes(5).toString("hex").toUpperCase()}`;
  const order = await ctx.store.orders.insert({ ...baseDoc(), reference, buyerId: actor.userId, totalMinor, currency: "GHS", status: "pending" });
  for (const { product, split } of lines) {
    await ctx.store.order_items.insert({
      ...baseDoc(), orderId: order.id, buyerId: actor.userId, productId: product.id, productTitle: product.title, sellerId: product.sellerId,
      priceMinor: product.priceMinor,
      commissionBps: split.commissionBps,
      commissionMinor: split.commissionMinor, // snapshot: later rate changes never alter past orders
      sellerEarningsMinor: split.sellerEarningsMinor,
    });
  }

  if (totalMinor === 0) {
    await ctx.store.payments.insert({ ...baseDoc(), orderId: order.id, provider: "free", reference, amountMinor: 0, currency: "GHS", status: "initialized" });
    await completeOrder(ctx, reference, { channel: "free" });
    return { orderId: order.id, reference, free: true as const, authorizationUrl: null };
  }

  await ctx.store.payments.insert({ ...baseDoc(), orderId: order.id, provider: "paystack", reference, amountMinor: totalMinor, currency: "GHS", status: "initialized" });
  try {
    const init = await ctx.gateway!.initialize({
      email: buyer.email, amountMinor: totalMinor, reference,
      callbackUrl: `${ctx.config.appUrl}/checkout/complete`,
      metadata: { orderId: order.id },
    });
    return { orderId: order.id, reference, free: false as const, authorizationUrl: init.authorizationUrl };
  } catch (e) {
    await ctx.store.orders.updateOne({ id: order.id, status: "pending" }, { $set: { status: "failed" } });
    await ctx.store.payments.updateOne({ reference }, { $set: { status: "failed", failureReason: "Could not start payment" } });
    throw new AppError(502, "gateway_error", "We could not start the payment. Please try again.");
  }
}

export async function ownsProduct(ctx: Ctx, userId: string, productId: string): Promise<boolean> {
  const items = await ctx.store.order_items.find({ buyerId: userId, productId });
  for (const it of items) {
    const o = await ctx.store.orders.findById(it.orderId);
    if (o?.status === "paid") return true;
  }
  return false;
}

export async function listOrders(ctx: Ctx, actor: Actor) {
  const orders = await ctx.store.orders.find({ buyerId: actor.userId }, { sort: { createdAt: -1 }, limit: 100 });
  return orders;
}

/** Buyers can only read their own orders (404 otherwise — no ID probing). */
export async function getOrder(ctx: Ctx, actor: Actor, orderId: string) {
  const order = await ctx.store.orders.findById(orderId);
  if (!order || order.buyerId !== actor.userId) throw notFound("Order not found");
  const items = await ctx.store.order_items.find({ orderId });
  const payment = await ctx.store.payments.findOne({ orderId });
  return {
    order,
    items: items.map((i) => ({ id: i.id, productId: i.productId, productTitle: i.productTitle, priceMinor: i.priceMinor })),
    payment: payment ? { status: payment.status, channel: payment.channel, provider: payment.provider } : null,
  };
}
