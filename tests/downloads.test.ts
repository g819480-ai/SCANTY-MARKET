import test from "node:test";
import assert from "node:assert/strict";
import { buyAndPay, expectStatus, makeAdmin, makeBuyer, makeCategory, makeCtx, makeProduct, makeSeller } from "./helpers";
import * as checkout from "@/services/checkout";
import * as downloads from "@/services/downloads";
import * as payments from "@/services/payments";
import * as products from "@/services/products";
import * as reviews from "@/services/reviews";

async function setup() {
  const ctx = makeCtx();
  const admin = await makeAdmin(ctx);
  const cat = await makeCategory(ctx, admin);
  const seller = await makeSeller(ctx, admin, "seller@x.com");
  const product = await makeProduct(ctx, seller.actor, cat.id, "40.00", "Downloadable", admin);
  const buyer = await makeBuyer(ctx, "buyer@x.com");
  return { ctx, admin, seller, product, buyer };
}

test("unpaid orders cannot produce a download link", async () => {
  const { ctx, buyer, product } = await setup();
  const co = await checkout.createCheckout(ctx, buyer, [product.id]); // pending
  const item = (await ctx.store.order_items.find({ orderId: co.orderId }))[0];
  await expectStatus(downloads.createDownloadLink(ctx, buyer, item.id), 403);
});

test("paid buyer gets a time-limited link that delivers the private file", async () => {
  const { ctx, buyer, product } = await setup();
  const paid = await buyAndPay(ctx, buyer, [product.id]);
  const item = (await ctx.store.order_items.find({ orderId: paid.orderId }))[0];
  const link = await downloads.createDownloadLink(ctx, buyer, item.id);
  assert.equal(link.expiresInSeconds, 300);
  assert.ok(!link.url.includes("private-products")); // storage key never leaks into the URL
  const token = link.url.split("/").pop()!;
  const res = await downloads.redeemDownload(ctx, buyer, token);
  assert.equal(res.kind, "bytes");
  assert.equal(res.kind === "bytes" && res.fileName, "bot.zip");
});

test("links expire", async () => {
  const { ctx, buyer, product } = await setup();
  const paid = await buyAndPay(ctx, buyer, [product.id]);
  const item = (await ctx.store.order_items.find({ orderId: paid.orderId }))[0];
  const token = (await downloads.createDownloadLink(ctx, buyer, item.id)).url.split("/").pop()!;
  ctx.clock.t += 301 * 1000;
  await expectStatus(downloads.redeemDownload(ctx, buyer, token), 403);
});

test("another user cannot request or redeem someone else's download (IDOR)", async () => {
  const { ctx, buyer, product } = await setup();
  const paid = await buyAndPay(ctx, buyer, [product.id]);
  const item = (await ctx.store.order_items.find({ orderId: paid.orderId }))[0];
  const intruder = await makeBuyer(ctx, "intruder@x.com");
  await expectStatus(downloads.createDownloadLink(ctx, intruder, item.id), 404);
  const token = (await downloads.createDownloadLink(ctx, buyer, item.id)).url.split("/").pop()!;
  await expectStatus(downloads.redeemDownload(ctx, intruder, token), 403); // leaked link is useless to others
  await expectStatus(downloads.redeemDownload(ctx, buyer, token + "tampered"), 403);
});

test("a refund after link creation blocks redemption", async () => {
  const { ctx, buyer, product, admin } = await setup();
  const paid = await buyAndPay(ctx, buyer, [product.id]);
  const item = (await ctx.store.order_items.find({ orderId: paid.orderId }))[0];
  const token = (await downloads.createDownloadLink(ctx, buyer, item.id)).url.split("/").pop()!;
  await payments.refundOrder(ctx, admin, paid.orderId);
  await expectStatus(downloads.redeemDownload(ctx, buyer, token), 403);
  await expectStatus(downloads.createDownloadLink(ctx, buyer, item.id), 403);
});

test("removing a product does not revoke access for people who already bought it", async () => {
  const { ctx, buyer, product, seller } = await setup();
  const paid = await buyAndPay(ctx, buyer, [product.id]);
  await products.deleteProduct(ctx, seller.actor, product.id);
  const item = (await ctx.store.order_items.find({ orderId: paid.orderId }))[0];
  const token = (await downloads.createDownloadLink(ctx, buyer, item.id)).url.split("/").pop()!;
  assert.equal((await downloads.redeemDownload(ctx, buyer, token)).kind, "bytes");
  // ...but nobody new can buy it
  const other = await makeBuyer(ctx, "late@x.com");
  await expectStatus(checkout.createCheckout(ctx, other, [product.id]), 400);
});

test("S3-style storage returns a short-lived redirect instead of proxying bytes", async () => {
  const { ctx, buyer, product } = await setup();
  ctx.storage.presignGet = async (key, name, ttl) => `https://bucket.example/${key}?name=${name}&ttl=${ttl}`;
  const paid = await buyAndPay(ctx, buyer, [product.id]);
  const item = (await ctx.store.order_items.find({ orderId: paid.orderId }))[0];
  const token = (await downloads.createDownloadLink(ctx, buyer, item.id)).url.split("/").pop()!;
  const res = await downloads.redeemDownload(ctx, buyer, token);
  assert.equal(res.kind, "redirect");
  assert.match(res.kind === "redirect" ? res.url : "", /ttl=60/);
});

test("reviews: only verified purchasers, once per purchase, with ratings aggregated; reports and moderation work", async () => {
  const { ctx, buyer, product, admin, seller } = await setup();
  const stranger = await makeBuyer(ctx, "stranger@x.com");
  const paid = await buyAndPay(ctx, buyer, [product.id]);
  const item = (await ctx.store.order_items.find({ orderId: paid.orderId }))[0];
  await expectStatus(reviews.createReview(ctx, stranger, item.id, 5, "Great stuff here"), 403);
  await expectStatus(reviews.createReview(ctx, buyer, item.id, 9, "Great stuff here"), 400);
  const r = await reviews.createReview(ctx, buyer, item.id, 4, "Great stuff here");
  await expectStatus(reviews.createReview(ctx, buyer, item.id, 5, "Second try here"), 409);
  const p = (await ctx.store.products.findById(product.id))!;
  assert.equal(p.ratingAvg, 4);
  assert.equal(p.ratingCount, 1);
  assert.equal((await ctx.store.seller_profiles.findById(seller.sellerId))!.ratingAvg, 4);

  await reviews.reportReview(ctx, stranger, r.id, "Spam");
  await expectStatus(reviews.reportReview(ctx, stranger, r.id, "Spam"), 409);
  assert.equal((await ctx.store.reviews.findById(r.id))!.reportCount, 1);
  await reviews.respondToReview(ctx, seller.actor, r.id, "Thank you!");
  const otherSeller = await makeSeller(ctx, admin, "o@x.com", "Other Store");
  await expectStatus(reviews.respondToReview(ctx, otherSeller.actor, r.id, "Not mine"), 404);
  await expectStatus(reviews.moderateReview(ctx, buyer, r.id, "hidden"), 403);
  await reviews.moderateReview(ctx, admin, r.id, "hidden");
  assert.equal((await ctx.store.products.findById(product.id))!.ratingCount, 0);
});
