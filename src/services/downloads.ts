import { signToken, verifyToken } from "@/core/security";
import { safeDownloadName } from "@/core/files";
import { Actor, Ctx, audit, forbidden, notFound } from "./context";

/**
 * Step 1: the signed-in buyer asks for a link. We confirm they own a PAID order item, then mint a
 * short-lived token bound to that user and item. The private storage key is never revealed.
 */
export async function createDownloadLink(ctx: Ctx, actor: Actor, orderItemId: string) {
  const item = await ctx.store.order_items.findById(orderItemId);
  if (!item || item.buyerId !== actor.userId) throw notFound("Item not found"); // no ID probing
  const order = await ctx.store.orders.findById(item.orderId);
  if (!order || order.status !== "paid") throw forbidden("This purchase is not paid");
  const ttl = ctx.config.downloadTtlSeconds;
  const token = signToken(ctx.config.downloadSecret, { oi: item.id, uid: actor.userId }, ttl, ctx.now().getTime());
  return { url: `/api/downloads/${token}`, expiresInSeconds: ttl };
}

export type DownloadResult =
  | { kind: "redirect"; url: string }
  | { kind: "bytes"; bytes: Uint8Array; fileName: string };

/**
 * Step 2: redeem the token. Authorization is re-checked at redemption time (the order could have been
 * refunded since the link was issued) and the token only works for the user it was issued to.
 */
export async function redeemDownload(ctx: Ctx, actor: Actor, token: string): Promise<DownloadResult> {
  const claims = verifyToken<{ oi: string; uid: string }>(ctx.config.downloadSecret, token, ctx.now().getTime());
  if (!claims || claims.uid !== actor.userId) throw forbidden("This download link is invalid or has expired");
  const item = await ctx.store.order_items.findById(claims.oi);
  if (!item || item.buyerId !== actor.userId) throw forbidden("This download link is invalid or has expired");
  const order = await ctx.store.orders.findById(item.orderId);
  if (!order || order.status !== "paid") throw forbidden("This purchase is not paid");
  // Deliberately NOT filtered on product.status: removed listings stay downloadable for people who already paid.
  const product = await ctx.store.products.findById(item.productId);
  if (!product) throw notFound("File not found");
  await audit(ctx, actor.userId, "download", { type: "order_item", id: item.id });
  const fileName = safeDownloadName(product.fileName);
  if (ctx.storage.presignGet) return { kind: "redirect", url: await ctx.storage.presignGet(product.fileKey, fileName, 60) };
  const bytes = await ctx.storage.get(product.fileKey);
  if (!bytes) throw notFound("File not found");
  return { kind: "bytes", bytes, fileName };
}
