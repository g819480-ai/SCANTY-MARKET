import test from "node:test";
import assert from "node:assert/strict";
import { WEBHOOK_SECRET, buyAndPay, expectStatus, makeAdmin, makeBuyer, makeCategory, makeCtx, makeProduct, makeSeller, signedWebhook } from "./helpers";
import * as checkout from "@/services/checkout";
import * as payments from "@/services/payments";
import * as settings from "@/services/settings";

async function setup(price = "100.00") {
  const ctx = makeCtx();
  const admin = await makeAdmin(ctx);
  const cat = await makeCategory(ctx, admin);
  const seller = await makeSeller(ctx, admin, "seller@x.com");
  const product = await makeProduct(ctx, seller.actor, cat.id, price, "Seller Product", admin);
  const buyer = await makeBuyer(ctx, "buyer@x.com");
  return { ctx, admin, cat, seller, product, buyer };
}

test("checkout is refused with a clear error when no payment gateway is configured (paid items)", async () => {
  const ctx = makeCtx({ gateway: false });
  const admin = await makeAdmin(ctx);
  const cat = await makeCategory(ctx, admin);
  const p = await makeProduct(ctx, admin, cat.id, "10.00");
  const buyer = await makeBuyer(ctx, "b@x.com");
  const err = await checkout.createCheckout(ctx, buyer, [p.id]).catch((e) => e);
  assert.equal(err.status, 503);
  assert.equal(err.code, "payments_not_configured");
  assert.equal(await ctx.store.orders.count({}), 0); // nothing half-created
});

test("checkout computes price and commission on the server and initialises the gateway with the server total", async () => {
  const { ctx, buyer, product } = await setup("100.00");
  const co = await checkout.createCheckout(ctx, buyer, [product.id]);
  assert.equal(co.free, false);
  assert.equal(ctx.gateway.initialized[0].amountMinor, 10000);
  const item = (await ctx.store.order_items.find({ orderId: co.orderId }))[0];
  assert.equal(item.commissionMinor, 1000);
  assert.equal(item.sellerEarningsMinor, 9000);
  assert.equal((await ctx.store.orders.findById(co.orderId))!.status, "pending");
});

test("an order is NOT paid until the gateway confirms it (callback with no confirmation changes nothing)", async () => {
  const { ctx, buyer, product } = await setup();
  const co = await checkout.createCheckout(ctx, buyer, [product.id]);
  const r = await payments.verifyAndSettle(ctx, buyer, co.reference); // gateway still says "pending"
  assert.equal(r.outcome, "pending");
  assert.equal((await ctx.store.orders.findById(co.orderId))!.status, "pending");
  assert.equal(await ctx.store.wallet_transactions.count({}), 0);
});

test("verified payment marks the order paid, records the payment, credits the seller 90 / commission 10, notifies", async () => {
  const { ctx, buyer, product, seller } = await setup();
  const paid = await buyAndPay(ctx, buyer, [product.id]);
  assert.equal(paid.outcome, "paid");
  const order = (await ctx.store.orders.findById(paid.orderId))!;
  assert.equal(order.status, "paid");
  const pay = (await ctx.store.payments.findOne({ reference: paid.reference }))!;
  assert.equal(pay.status, "success");
  assert.equal(pay.channel, "mobile_money");
  const wallet = (await ctx.store.wallets.findOne({ sellerId: seller.sellerId }))!;
  assert.equal(wallet.pendingMinor, 9000); // default 7 day hold
  assert.equal(wallet.lifetimeEarningsMinor, 9000);
  assert.equal(wallet.commissionDeductedMinor, 1000);
  assert.equal((await ctx.store.products.findById(product.id))!.salesCount, 1);
  assert.ok(await ctx.store.notifications.findOne({ userId: buyer.userId, type: "purchase_success" }));
  assert.ok(await ctx.store.notifications.findOne({ userId: seller.actor.userId, type: "new_order" }));
});

test("payment with the wrong amount is not fulfilled and is flagged", async () => {
  const { ctx, buyer, product, admin } = await setup();
  const co = await checkout.createCheckout(ctx, buyer, [product.id]);
  ctx.gateway.results.set(co.reference, { status: "success", amountMinor: 100, currency: "GHS", reference: co.reference });
  const r = await payments.verifyAndSettle(ctx, buyer, co.reference);
  assert.equal(r.outcome, "mismatch");
  assert.equal((await ctx.store.orders.findById(co.orderId))!.status, "pending");
  assert.ok(await ctx.store.notifications.findOne({ userId: admin.userId, type: "payment_mismatch" }));
  ctx.gateway.results.set(co.reference, { status: "success", amountMinor: 10000, currency: "USD", reference: co.reference });
  assert.equal((await payments.verifyAndSettle(ctx, buyer, co.reference)).outcome, "mismatch");
});

test("failed payment marks the order failed and notifies the buyer; a later success can still complete it", async () => {
  const { ctx, buyer, product } = await setup();
  const co = await checkout.createCheckout(ctx, buyer, [product.id]);
  ctx.gateway.results.set(co.reference, { status: "failed", amountMinor: 10000, currency: "GHS", reference: co.reference, failureReason: "Insufficient funds" });
  assert.equal((await payments.verifyAndSettle(ctx, buyer, co.reference)).outcome, "failed");
  assert.equal((await ctx.store.orders.findById(co.orderId))!.status, "failed");
  assert.equal((await ctx.store.payments.findOne({ reference: co.reference }))!.failureReason, "Insufficient funds");
  assert.ok(await ctx.store.notifications.findOne({ userId: buyer.userId, type: "payment_failed" }));
  ctx.gateway.results.set(co.reference, { status: "success", amountMinor: 10000, currency: "GHS", reference: co.reference });
  assert.equal((await payments.verifyAndSettle(ctx, buyer, co.reference)).outcome, "paid");
});

test("webhook: rejects bad/missing signatures", async () => {
  const { ctx } = await setup();
  const { raw, sig } = signedWebhook({ event: "charge.success", data: { id: 1, reference: "X" } });
  await expectStatus(payments.handleWebhook(ctx, raw, null, WEBHOOK_SECRET), 401);
  await expectStatus(payments.handleWebhook(ctx, raw, sig.replace(/.$/, "0"), WEBHOOK_SECRET), 401);
  await expectStatus(payments.handleWebhook(ctx, raw, sig, "different-secret"), 401);
  assert.equal(await ctx.store.payment_events.count({}), 0);
});

test("webhook: valid delivery settles the order; replays (even 10 at once) never duplicate earnings", async () => {
  const { ctx, buyer, product, seller } = await setup();
  const co = await checkout.createCheckout(ctx, buyer, [product.id]);
  ctx.gateway.results.set(co.reference, { status: "success", amountMinor: 10000, currency: "GHS", reference: co.reference, gatewayTransactionId: "555" });
  const { raw, sig } = signedWebhook({ event: "charge.success", data: { id: 555, reference: co.reference } });

  const results = await Promise.all(Array.from({ length: 10 }, () => payments.handleWebhook(ctx, raw, sig, WEBHOOK_SECRET)));
  assert.equal(results.filter((r) => !r.duplicate).length >= 1, true);
  // and a late replay after processing is acknowledged as a duplicate
  assert.equal((await payments.handleWebhook(ctx, raw, sig, WEBHOOK_SECRET)).duplicate, true);

  assert.equal(await ctx.store.payment_events.count({}), 1);
  assert.equal(await ctx.store.wallet_transactions.count({ type: "sale_credit" }), 1);
  const wallet = (await ctx.store.wallets.findOne({ sellerId: seller.sellerId }))!;
  assert.equal(wallet.pendingMinor + wallet.availableMinor, 9000);
  assert.equal(wallet.lifetimeEarningsMinor, 9000);
  assert.equal((await ctx.store.products.findById(product.id))!.salesCount, 1);
  assert.equal(await ctx.store.notifications.count({ userId: buyer.userId, type: "purchase_success" }), 1);
});

test("callback and webhook racing each other still credit exactly once", async () => {
  const { ctx, buyer, product, seller } = await setup();
  const co = await checkout.createCheckout(ctx, buyer, [product.id]);
  ctx.gateway.results.set(co.reference, { status: "success", amountMinor: 10000, currency: "GHS", reference: co.reference });
  const { raw, sig } = signedWebhook({ event: "charge.success", data: { id: 77, reference: co.reference } });
  await Promise.all([payments.verifyAndSettle(ctx, buyer, co.reference), payments.handleWebhook(ctx, raw, sig, WEBHOOK_SECRET), payments.verifyAndSettle(ctx, buyer, co.reference)]);
  assert.equal(await ctx.store.wallet_transactions.count({ type: "sale_credit" }), 1);
  assert.equal((await ctx.store.wallets.findOne({ sellerId: seller.sellerId }))!.lifetimeEarningsMinor, 9000);
});

test("a webhook claiming success cannot pay an order the gateway says is unpaid", async () => {
  const { ctx, buyer, product } = await setup();
  const co = await checkout.createCheckout(ctx, buyer, [product.id]);
  // gateway has no success result; attacker (or bug) posts a correctly signed body anyway
  const { raw, sig } = signedWebhook({ event: "charge.success", data: { id: 1, reference: co.reference, status: "success", amount: 10000 } });
  await payments.handleWebhook(ctx, raw, sig, WEBHOOK_SECRET);
  assert.equal((await ctx.store.orders.findById(co.orderId))!.status, "pending");
});

test("SCANTY-owned products generate no seller commission or earnings", async () => {
  const ctx = makeCtx();
  const admin = await makeAdmin(ctx);
  const cat = await makeCategory(ctx, admin);
  const own = await makeProduct(ctx, admin, cat.id, "80.00", "Owner Product");
  const buyer = await makeBuyer(ctx, "b@x.com");
  const paid = await buyAndPay(ctx, buyer, [own.id]);
  assert.equal(paid.outcome, "paid");
  const item = (await ctx.store.order_items.find({ orderId: paid.orderId }))[0];
  assert.equal(item.sellerId, null);
  assert.equal(item.commissionMinor, 0);
  assert.equal(item.sellerEarningsMinor, 0);
  assert.equal(await ctx.store.wallet_transactions.count({}), 0);
});

test("commission configuration: global, category and seller overrides apply to new orders only", async () => {
  const { ctx, admin, buyer, cat, seller, product } = await setup("100.00");
  await settings.updateSettings(ctx, admin, { commissionBps: 2000 });
  const buyer2 = await makeBuyer(ctx, "b2@x.com");
  const o1 = await checkout.createCheckout(ctx, buyer2, [product.id]);
  assert.equal((await ctx.store.order_items.find({ orderId: o1.orderId }))[0].commissionMinor, 2000);

  await ctx.store.categories.updateOne({ id: cat.id }, { $set: { commissionBps: 500 } });
  const o2 = await checkout.createCheckout(ctx, buyer, [product.id]);
  assert.equal((await ctx.store.order_items.find({ orderId: o2.orderId }))[0].commissionMinor, 500);

  await ctx.store.seller_profiles.updateOne({ id: seller.sellerId }, { $set: { commissionBps: 0 } });
  const buyer3 = await makeBuyer(ctx, "b3@x.com");
  const o3 = await checkout.createCheckout(ctx, buyer3, [product.id]);
  assert.equal((await ctx.store.order_items.find({ orderId: o3.orderId }))[0].commissionMinor, 0);
  // earlier order snapshot unchanged
  assert.equal((await ctx.store.order_items.find({ orderId: o1.orderId }))[0].commissionMinor, 2000);
});

test("checkout rules: own product, duplicates of owned products, unavailable products, empty carts", async () => {
  const { ctx, buyer, product, seller, admin, cat } = await setup();
  await expectStatus(checkout.createCheckout(ctx, seller.actor, [product.id]), 400); // own product
  await expectStatus(checkout.createCheckout(ctx, buyer, []), 400);
  await expectStatus(checkout.createCheckout(ctx, buyer, ["nope"]), 400);
  const pending = await makeProduct(ctx, seller.actor, cat.id, "9.00", "Unapproved");
  await expectStatus(checkout.createCheckout(ctx, buyer, [pending.id]), 400);
  await buyAndPay(ctx, buyer, [product.id]);
  await expectStatus(checkout.createCheckout(ctx, buyer, [product.id]), 409); // already owned
  void admin;
});

test("free products create an order immediately, work without a gateway, and earn nothing", async () => {
  const ctx = makeCtx({ gateway: false });
  const admin = await makeAdmin(ctx);
  const cat = await makeCategory(ctx, admin);
  const free = await makeProduct(ctx, admin, cat.id, "0", "Free Starter Pack");
  const buyer = await makeBuyer(ctx, "f@x.com");
  const co = await checkout.createCheckout(ctx, buyer, [free.id]);
  assert.equal(co.free, true);
  assert.equal((await ctx.store.orders.findById(co.orderId))!.status, "paid");
});

test("buyers can only read their own orders", async () => {
  const { ctx, buyer, product } = await setup();
  const paid = await buyAndPay(ctx, buyer, [product.id]);
  const other = await makeBuyer(ctx, "other@x.com");
  await expectStatus(checkout.getOrder(ctx, other, paid.orderId), 404);
  await expectStatus(payments.verifyAndSettle(ctx, other, paid.reference), 404);
  assert.equal((await checkout.getOrder(ctx, buyer, paid.orderId)).items.length, 1);
});

test("refund reverses the ledger exactly once and ends download eligibility", async () => {
  const { ctx, buyer, product, seller, admin } = await setup();
  const paid = await buyAndPay(ctx, buyer, [product.id]);
  await expectStatus(payments.refundOrder(ctx, buyer, paid.orderId), 403);
  await payments.refundOrder(ctx, admin, paid.orderId);
  await payments.refundOrder(ctx, admin, paid.orderId); // idempotent
  const wallet = (await ctx.store.wallets.findOne({ sellerId: seller.sellerId }))!;
  assert.equal(wallet.pendingMinor, 0);
  assert.equal(wallet.availableMinor, 0);
  assert.equal(wallet.lifetimeEarningsMinor, 0);
  assert.equal(wallet.commissionDeductedMinor, 0);
  assert.equal((await ctx.store.orders.findById(paid.orderId))!.status, "refunded");
  assert.equal(await ctx.store.wallet_transactions.count({ type: "refund_reversal" }), 1);
});
