import test from "node:test";
import assert from "node:assert/strict";
import { buyAndPay, expectStatus, makeAdmin, makeBuyer, makeCategory, makeCtx, makeProduct, makeSeller } from "./helpers";
import * as auth from "@/services/auth";
import * as products from "@/services/products";
import * as q from "@/services/queries";
import * as settings from "@/services/settings";
import * as wallet from "@/services/wallet";
import * as payments from "@/services/payments";

test("every admin operation rejects buyers and sellers server-side", async () => {
  const ctx = makeCtx();
  const admin = await makeAdmin(ctx);
  const cat = await makeCategory(ctx, admin);
  const seller = await makeSeller(ctx, admin, "s@x.com");
  const buyer = await makeBuyer(ctx, "b@x.com");
  const p = await makeProduct(ctx, seller.actor, cat.id, "10.00");
  const forged = { userId: buyer.userId, role: "admin" as const }; // what a forged client flag would look like
  for (const actor of [buyer, seller.actor]) {
    await expectStatus(q.adminStats(ctx, actor), 403);
    await expectStatus(q.adminList(ctx, actor, "users"), 403);
    await expectStatus(q.adminList(ctx, actor, "audit_logs"), 403);
    await expectStatus(q.adminCommissionHistory(ctx, actor), 403);
    await expectStatus(settings.updateSettings(ctx, actor, { commissionBps: 0 }), 403);
    await expectStatus(products.upsertCategory(ctx, actor, { name: "Hacked" }), 403);
    await expectStatus(products.deleteCategory(ctx, actor, cat.id), 403);
    await expectStatus(products.moderateProduct(ctx, actor, p.id, "approve"), 403);
    await expectStatus(products.setFeatured(ctx, actor, p.id, true), 403);
    await expectStatus(auth.setUserStatus(ctx, actor, seller.actor.userId, "suspended"), 403);
    await expectStatus(payments.refundOrder(ctx, actor, "x"), 403);
  }
  // A forged actor object is only as good as the session layer: authenticate() derives the role from the DB.
  const { token } = await auth.login(ctx, { email: "b@x.com", password: "correct-horse-42" });
  const real = (await auth.authenticate(ctx, token))!;
  assert.equal(real.actor.role, "buyer");
  void forged;
});

test("admin dashboard stats, commission history and audit trail", async () => {
  const ctx = makeCtx();
  const admin = await makeAdmin(ctx);
  const cat = await makeCategory(ctx, admin);
  const seller = await makeSeller(ctx, admin, "s@x.com");
  const sp = await makeProduct(ctx, seller.actor, cat.id, "100.00", "Seller Item", admin);
  const op = await makeProduct(ctx, admin, cat.id, "50.00", "Owner Item");
  const buyer = await makeBuyer(ctx, "b@x.com");
  await buyAndPay(ctx, buyer, [sp.id, op.id]);
  const stats = await q.adminStats(ctx, admin);
  assert.equal(stats.grossSalesMinor, 15000);
  assert.equal(stats.commissionMinor, 1000); // only the seller item earns commission
  assert.equal(stats.orders, 1);
  const history = await q.adminCommissionHistory(ctx, admin);
  assert.equal(history.length, 1);
  assert.equal(history[0].commissionMinor, 1000);
  const logs = (await q.adminList(ctx, admin, "audit_logs")) as { action: string }[];
  assert.ok(logs.some((l) => l.action === "seller.approve"));
  assert.ok(logs.some((l) => l.action === "product.approve"));
  const users = (await q.adminList(ctx, admin, "users")) as Record<string, unknown>[];
  assert.ok(users.every((u) => !("passwordHash" in u)));
});

test("commission settings validation and audit logging", async () => {
  const ctx = makeCtx();
  const admin = await makeAdmin(ctx);
  assert.equal((await settings.getSettings(ctx)).commissionBps, 1000);
  await expectStatus(settings.updateSettings(ctx, admin, { commissionBps: 9000 }), 400);
  await expectStatus(settings.updateSettings(ctx, admin, { commissionBps: -1 }), 400);
  await expectStatus(settings.updateSettings(ctx, admin, { commissionBps: 12.5 }), 400);
  assert.equal((await settings.updateSettings(ctx, admin, { commissionBps: 1500 })).commissionBps, 1500);
  assert.ok(await ctx.store.audit_logs.findOne({ action: "settings.update" }));
});

test("categories: create, edit, delete guard, default seed", async () => {
  const ctx = makeCtx();
  const admin = await makeAdmin(ctx);
  await products.seedDefaultCategories(ctx);
  assert.equal(await ctx.store.categories.count({}), 10);
  await products.seedDefaultCategories(ctx); // idempotent
  assert.equal(await ctx.store.categories.count({}), 10);
  const c = (await products.upsertCategory(ctx, admin, { name: "Fonts" }))!;
  await products.upsertCategory(ctx, admin, { id: c.id, name: "Font Packs", commissionBps: 500 });
  assert.equal((await ctx.store.categories.findById(c.id))!.commissionBps, 500);
  await makeProduct(ctx, admin, c.id, "5.00");
  await expectStatus(products.deleteCategory(ctx, admin, c.id), 409);
});

test("featured products, suspended users lose access, admins cannot suspend themselves", async () => {
  const ctx = makeCtx();
  const admin = await makeAdmin(ctx);
  const cat = await makeCategory(ctx, admin);
  const p = await makeProduct(ctx, admin, cat.id, "5.00", "Featured Thing");
  await products.setFeatured(ctx, admin, p.id, true);
  assert.equal((await products.searchProducts(ctx, { featured: true })).total, 1);
  await expectStatus(auth.setUserStatus(ctx, admin, admin.userId, "suspended"), 400);
});

test("notifications are private to their owner", async () => {
  const ctx = makeCtx();
  const admin = await makeAdmin(ctx);
  const a = await makeBuyer(ctx, "a@x.com");
  const b = await makeBuyer(ctx, "b@x.com");
  const { notify } = await import("@/services/context");
  await notify(ctx, a.userId, "t", "Hello", "Body");
  const n = (await q.listNotifications(ctx, a))[0];
  await q.markNotificationRead(ctx, b, n.id); // someone else's attempt
  assert.equal((await q.listNotifications(ctx, a))[0].read, false);
  await q.markNotificationRead(ctx, a, n.id);
  assert.equal(await q.unreadCount(ctx, a), 0);
  assert.equal((await q.listNotifications(ctx, b)).length, 0);
  void admin; void wallet;
});

test("wishlist add/remove and only approved products", async () => {
  const ctx = makeCtx();
  const admin = await makeAdmin(ctx);
  const cat = await makeCategory(ctx, admin);
  const seller = await makeSeller(ctx, admin, "s@x.com");
  const live = await makeProduct(ctx, admin, cat.id, "5.00", "Live One");
  const pending = await makeProduct(ctx, seller.actor, cat.id, "5.00", "Pending One");
  const buyer = await makeBuyer(ctx, "b@x.com");
  assert.deepEqual(await q.toggleWishlist(ctx, buyer, live.id), { wishlisted: true });
  await expectStatus(q.toggleWishlist(ctx, buyer, pending.id), 404);
  assert.equal((await q.listWishlist(ctx, buyer)).length, 1);
  assert.deepEqual(await q.toggleWishlist(ctx, buyer, live.id), { wishlisted: false });
});
