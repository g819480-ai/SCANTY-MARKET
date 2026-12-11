import { baseDoc, DuplicateKeyError } from "@/core/store";
import { Actor, Ctx, badRequest, conflict, forbidden, notFound, notify, requireAdmin, str, audit } from "./context";

async function recompute(ctx: Ctx, productId: string) {
  const rows = await ctx.store.reviews.find({ productId, status: "visible" });
  const count = rows.length;
  const avg = count ? Math.round((rows.reduce((s, r) => s + r.rating, 0) / count) * 10) / 10 : 0;
  await ctx.store.products.updateOne({ id: productId }, { $set: { ratingAvg: avg, ratingCount: count } });
  const product = await ctx.store.products.findById(productId);
  if (product?.sellerId) {
    const mine = await ctx.store.products.find({ sellerId: product.sellerId });
    const ids = new Set(mine.map((p) => p.id));
    const all = (await ctx.store.reviews.find({ status: "visible" })).filter((r) => ids.has(r.productId));
    const sAvg = all.length ? Math.round((all.reduce((s, r) => s + r.rating, 0) / all.length) * 10) / 10 : 0;
    await ctx.store.seller_profiles.updateOne({ id: product.sellerId }, { $set: { ratingAvg: sAvg, ratingCount: all.length } });
  }
}

/** Only a buyer with a PAID order item can review, once per purchase (unique index on orderItemId). */
export async function createReview(ctx: Ctx, actor: Actor, orderItemId: string, rating: unknown, body: unknown) {
  const item = await ctx.store.order_items.findById(orderItemId);
  if (!item || item.buyerId !== actor.userId) throw forbidden("Only verified purchasers can review this product");
  const order = await ctx.store.orders.findById(item.orderId);
  if (!order || order.status !== "paid") throw forbidden("Only verified purchasers can review this product");
  if (typeof rating !== "number" || !Number.isInteger(rating) || rating < 1 || rating > 5) throw badRequest("Rating must be 1-5");
  const text = str(body, "Review", 3, 2000);
  try {
    const r = await ctx.store.reviews.insert({
      ...baseDoc(), productId: item.productId, buyerId: actor.userId, orderItemId, rating, body: text, status: "visible", reportCount: 0,
    });
    await recompute(ctx, item.productId);
    const product = await ctx.store.products.findById(item.productId);
    if (product?.sellerId) {
      const seller = await ctx.store.seller_profiles.findById(product.sellerId);
      if (seller) await notify(ctx, seller.userId, "new_review", "New review", `"${product.title}" received a ${rating}-star review.`, "/seller/reviews");
    }
    return r;
  } catch (e) {
    if (e instanceof DuplicateKeyError) throw conflict("You have already reviewed this purchase");
    throw e;
  }
}

export async function reportReview(ctx: Ctx, actor: Actor, reviewId: string, reason: unknown) {
  const review = await ctx.store.reviews.findById(reviewId);
  if (!review) throw notFound("Review not found");
  try {
    await ctx.store.review_reports.insert({ ...baseDoc(), reviewId, reporterId: actor.userId, reason: str(reason, "Reason", 3, 500) });
  } catch (e) {
    if (e instanceof DuplicateKeyError) throw conflict("You already reported this review");
    throw e;
  }
  await ctx.store.reviews.updateOne({ id: reviewId }, { $inc: { reportCount: 1 } });
}

export async function moderateReview(ctx: Ctx, actor: Actor, reviewId: string, status: "visible" | "hidden") {
  requireAdmin(actor);
  const review = await ctx.store.reviews.findById(reviewId);
  if (!review) throw notFound("Review not found");
  await ctx.store.reviews.updateOne({ id: reviewId }, { $set: { status } });
  await recompute(ctx, review.productId);
  await audit(ctx, actor.userId, `review.${status}`, { type: "review", id: reviewId });
}

/** A seller may answer reviews on their own products only. */
export async function respondToReview(ctx: Ctx, actor: Actor, reviewId: string, response: unknown) {
  const review = await ctx.store.reviews.findById(reviewId);
  const seller = await ctx.store.seller_profiles.findOne({ userId: actor.userId });
  const product = review ? await ctx.store.products.findById(review.productId) : null;
  if (!review || !seller || !product || product.sellerId !== seller.id) throw notFound("Review not found");
  await ctx.store.reviews.updateOne({ id: reviewId }, { $set: { sellerResponse: str(response, "Response", 2, 1000) } });
}

export async function productReviews(ctx: Ctx, productId: string) {
  const rows = await ctx.store.reviews.find({ productId, status: "visible" }, { sort: { createdAt: -1 }, limit: 50 });
  return rows.map((r) => ({ id: r.id, rating: r.rating, body: r.body, sellerResponse: r.sellerResponse, createdAt: r.createdAt })); // no buyer id
}
