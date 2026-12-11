import { baseDoc, DuplicateKeyError } from "@/core/store";
import type * as T from "@/core/types";
import { Actor, Ctx, forbidden, notFound, requireAdmin } from "./context";
import { releaseMaturedEarnings, ensureWallet } from "./wallet";
import { toPublicProduct } from "./products";

// ------------------------------------------------------------ wishlist
export async function toggleWishlist(ctx: Ctx, actor: Actor, productId: string) {
  const product = await ctx.store.products.findById(productId);
  if (!product || product.status !== "approved") throw notFound("Product not found");
  const existing = await ctx.store.wishlists.findOne({ userId: actor.userId, productId });
  if (existing) { await ctx.store.wishlists.deleteOne({ id: existing.id }); return { wishlisted: false }; }
  try { await ctx.store.wishlists.insert({ ...baseDoc(), userId: actor.userId, productId }); } catch (e) { if (!(e instanceof DuplicateKeyError)) throw e; }
  return { wishlisted: true };
}

export async function listWishlist(ctx: Ctx, actor: Actor) {
  const rows = await ctx.store.wishlists.find({ userId: actor.userId }, { sort: { createdAt: -1 } });
  const out = [];
  for (const w of rows) {
    const p = await ctx.store.products.findById(w.productId);
    if (p && p.status === "approved") out.push(toPublicProduct(p));
  }
  return out;
}

// ------------------------------------------------------- notifications
export const listNotifications = (ctx: Ctx, actor: Actor) =>
  ctx.store.notifications.find({ userId: actor.userId }, { sort: { createdAt: -1 }, limit: 50 });

export const unreadCount = (ctx: Ctx, actor: Actor) => ctx.store.notifications.count({ userId: actor.userId, read: false });

export async function markNotificationRead(ctx: Ctx, actor: Actor, id: string) {
  // filter includes userId so one user can never mark another's notification
  await ctx.store.notifications.updateOne({ id, userId: actor.userId }, { $set: { read: true } });
}

// ------------------------------------------------------ seller dashboard
export async function sellerDashboard(ctx: Ctx, actor: Actor) {
  const seller = await ctx.store.seller_profiles.findOne({ userId: actor.userId });
  if (!seller) throw forbidden("You do not have a seller account");
  await releaseMaturedEarnings(ctx, seller.id);
  const wallet = await ensureWallet(ctx, seller.id);
  const items = await ctx.store.order_items.find({ sellerId: seller.id }, { sort: { createdAt: -1 } });
  const sales: (T.OrderItem & { orderStatus: T.OrderStatus })[] = [];
  for (const i of items) {
    const o = await ctx.store.orders.findById(i.orderId);
    if (o && (o.status === "paid" || o.status === "refunded")) sales.push({ ...i, orderStatus: o.status });
  }
  const paid = sales.filter((s) => s.orderStatus === "paid");
  return {
    store: { id: seller.id, storeName: seller.storeName, slug: seller.slug, status: seller.status },
    stats: {
      totalSales: paid.length,
      totalRevenueMinor: paid.reduce((s, i) => s + i.priceMinor, 0),
      totalOrders: new Set(paid.map((i) => i.orderId)).size,
      availableMinor: wallet.availableMinor,
      pendingMinor: wallet.pendingMinor,
    },
    // buyer identity is deliberately omitted from the seller's sales view
    sales: sales.slice(0, 100).map((s) => ({ id: s.id, productTitle: s.productTitle, priceMinor: s.priceMinor, commissionMinor: s.commissionMinor, sellerEarningsMinor: s.sellerEarningsMinor, orderStatus: s.orderStatus, createdAt: s.createdAt })),
  };
}

export async function sellerReviews(ctx: Ctx, actor: Actor) {
  const seller = await ctx.store.seller_profiles.findOne({ userId: actor.userId });
  if (!seller) throw forbidden("You do not have a seller account");
  const mine = await ctx.store.products.find({ sellerId: seller.id });
  const ids = new Set(mine.map((p) => p.id));
  const titles = new Map(mine.map((p) => [p.id, p.title]));
  return (await ctx.store.reviews.find({}, { sort: { createdAt: -1 } }))
    .filter((r) => ids.has(r.productId))
    .map((r) => ({ id: r.id, productTitle: titles.get(r.productId), rating: r.rating, body: r.body, sellerResponse: r.sellerResponse, createdAt: r.createdAt }));
}

// ------------------------------------------------------------ admin
export async function adminStats(ctx: Ctx, actor: Actor) {
  requireAdmin(actor);
  const paid = await ctx.store.orders.find({ status: "paid" });
  const paidIds = new Set(paid.map((o) => o.id));
  const items = (await ctx.store.order_items.find({})).filter((i) => paidIds.has(i.orderId));
  return {
    users: await ctx.store.users.count({}),
    sellers: await ctx.store.seller_profiles.count({ status: "approved" }),
    pendingSellers: await ctx.store.seller_profiles.count({ status: "pending" }),
    pendingProducts: await ctx.store.products.count({ status: "pending" }),
    pendingWithdrawals: await ctx.store.withdrawal_requests.count({ status: "pending" }),
    orders: paid.length,
    grossSalesMinor: paid.reduce((s, o) => s + o.totalMinor, 0),
    commissionMinor: items.reduce((s, i) => s + i.commissionMinor, 0),
  };
}

export async function adminCommissionHistory(ctx: Ctx, actor: Actor) {
  requireAdmin(actor);
  const items = (await ctx.store.order_items.find({ commissionMinor: { $gt: 0 } }, { sort: { createdAt: -1 }, limit: 200 }));
  return items.map((i) => ({ orderItemId: i.id, productTitle: i.productTitle, sellerId: i.sellerId, priceMinor: i.priceMinor, commissionBps: i.commissionBps, commissionMinor: i.commissionMinor, createdAt: i.createdAt }));
}

export async function adminList<K extends "users" | "orders" | "payments" | "withdrawal_requests" | "audit_logs" | "seller_profiles" | "products" | "reviews">(
  ctx: Ctx, actor: Actor, collection: K, filter: Record<string, unknown> = {}, limit = 100,
) {
  requireAdmin(actor);
  const rows = await (ctx.store[collection] as { find(f: object, o: object): Promise<unknown[]> }).find(filter, { sort: { createdAt: -1 }, limit: Math.min(limit, 200) });
  if (collection === "users") return (rows as T.User[]).map(({ passwordHash: _p, ...u }) => u);
  return rows;
}
