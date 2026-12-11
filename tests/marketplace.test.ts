import test from "node:test";
import assert from "node:assert/strict";
import { expectStatus, makeAdmin, makeBuyer, makeCategory, makeCtx, makeProduct, makeSeller, pngBytes, zipBytes } from "./helpers";
import * as auth from "@/services/auth";
import * as products from "@/services/products";
import * as q from "@/services/queries";

test("seller application starts pending; pending sellers cannot publish; approval creates wallet and enables publishing", async () => {
  const ctx = makeCtx();
  const admin = await makeAdmin(ctx);
  const cat = await makeCategory(ctx, admin);
  const b = await makeBuyer(ctx, "seller@x.com");
  const profile = await auth.applyAsSeller(ctx, b, { storeName: "Ama Designs", description: "Premium graphic design templates.", phone: "0201112222", idType: "Ghana Card", idNumber: "GHA-99887766-1" });
  assert.equal(profile.status, "pending");
  assert.equal(profile.verification.idNumberLast4, "66-1"); // full ID number is never stored
  assert.ok(!JSON.stringify(profile).includes("99887766"));
  await expectStatus(makeProduct(ctx, { userId: b.userId, role: "buyer" }, cat.id), 403);
  assert.equal((await ctx.store.notifications.find({ userId: admin.userId, type: "seller_application" })).length, 1);

  await auth.reviewSeller(ctx, admin, profile.id, "approve");
  assert.equal((await ctx.store.users.findById(b.userId))!.role, "seller");
  assert.ok(await ctx.store.wallets.findOne({ sellerId: profile.id }));
  const p = await makeProduct(ctx, { userId: b.userId, role: "seller" }, cat.id);
  assert.equal(p.status, "pending");
});

test("only admins can approve sellers; a buyer cannot self-approve", async () => {
  const ctx = makeCtx();
  const admin = await makeAdmin(ctx);
  const b = await makeBuyer(ctx, "s@x.com");
  const profile = await auth.applyAsSeller(ctx, b, { storeName: "Shop One", description: "Lots of digital goods for you.", phone: "0201112222", idType: "Passport", idNumber: "G1234567" });
  await expectStatus(auth.reviewSeller(ctx, b, profile.id, "approve"), 403);
  await expectStatus(auth.reviewSeller(ctx, { userId: b.userId, role: "seller" }, profile.id, "approve"), 403);
  await auth.reviewSeller(ctx, admin, profile.id, "approve");
});

test("products from sellers need admin approval before appearing; platform products go live immediately", async () => {
  const ctx = makeCtx();
  const admin = await makeAdmin(ctx);
  const cat = await makeCategory(ctx, admin);
  const { actor } = await makeSeller(ctx, admin, "s@x.com");
  const sp = await makeProduct(ctx, actor, cat.id, "20.00", "Seller Thing");
  const op = await makeProduct(ctx, admin, cat.id, "30.00", "Owner Thing");
  assert.equal(op.status, "approved");
  let list = await products.searchProducts(ctx, {});
  assert.deepEqual(list.items.map((i) => i.title), ["Owner Thing"]);
  await products.moderateProduct(ctx, admin, sp.id, "approve");
  list = await products.searchProducts(ctx, {});
  assert.equal(list.total, 2);
  await expectStatus(products.moderateProduct(ctx, actor, sp.id, "approve"), 403);
});

test("public product payloads never contain the private file key", async () => {
  const ctx = makeCtx();
  const admin = await makeAdmin(ctx);
  const cat = await makeCategory(ctx, admin);
  const p = await makeProduct(ctx, admin, cat.id, "10.00", "Public Item");
  const json = JSON.stringify([p, await products.searchProducts(ctx, {}), await products.getProductBySlug(ctx, p.slug)]);
  assert.ok(!json.includes("fileKey"));
  assert.ok(!json.includes("private-products"));
});

test("upload validation: bad types, fake extensions and missing files are rejected", async () => {
  const ctx = makeCtx();
  const admin = await makeAdmin(ctx);
  const cat = await makeCategory(ctx, admin);
  const base = { title: "Bad Upload", description: "A description long enough to pass.", categoryId: cat.id, price: "10" };
  await expectStatus(products.createProduct(ctx, admin, base, { file: { name: "run.exe", bytes: zipBytes() } }), 400);
  await expectStatus(products.createProduct(ctx, admin, base, { file: { name: "fake.zip", bytes: new Uint8Array([1, 2, 3, 4]) } }), 400);
  await expectStatus(products.createProduct(ctx, admin, base, {}), 400);
  await expectStatus(products.createProduct(ctx, admin, base, { file: { name: "ok.zip", bytes: zipBytes() }, thumbnail: { name: "x.svg", bytes: pngBytes() } }), 400);
  await expectStatus(products.createProduct(ctx, admin, { ...base, price: "abc" }, { file: { name: "ok.zip", bytes: zipBytes() } }), 400);
});

test("infected uploads are rejected when a scanner reports malware", async () => {
  const ctx = makeCtx();
  ctx.scanner = { scan: async () => "infected" };
  const admin = await makeAdmin(ctx);
  const cat = await makeCategory(ctx, admin);
  await expectStatus(makeProduct(ctx, admin, cat.id), 400);
});

test("unscanned files cannot be approved for publication", async () => {
  const ctx = makeCtx();
  ctx.scanner = { scan: async () => "unscanned" };
  const admin = await makeAdmin(ctx);
  const cat = await makeCategory(ctx, admin);
  const product = await products.createProduct(ctx, admin, { title: "Pending File", description: "A product awaiting a malware scan.", categoryId: cat.id, price: "10.00" }, { file: { name: "pending.zip", bytes: zipBytes() } });
  assert.equal(product.status, "pending");
  await expectStatus(products.moderateProduct(ctx, admin, product.id, "approve"), 400);
});

test("ownership: a seller cannot read, edit or delete another seller's product (404, no existence leak)", async () => {
  const ctx = makeCtx();
  const admin = await makeAdmin(ctx);
  const cat = await makeCategory(ctx, admin);
  const a = await makeSeller(ctx, admin, "a@x.com", "Seller A");
  const b = await makeSeller(ctx, admin, "b@x.com", "Seller B");
  const pa = await makeProduct(ctx, a.actor, cat.id, "15.00", "A Product", admin);
  await expectStatus(products.updateProduct(ctx, b.actor, pa.id, { title: "Hacked title" }), 404);
  await expectStatus(products.deleteProduct(ctx, b.actor, pa.id), 404);
  assert.equal((await products.sellerProducts(ctx, b.actor)).length, 0);
  // owner can edit; approved listing returns to review
  const edited = await products.updateProduct(ctx, a.actor, pa.id, { title: "A Product v2" });
  assert.equal(edited.status, "pending");
  // admin can manage anything
  await products.deleteProduct(ctx, admin, pa.id);
  assert.equal((await ctx.store.products.findById(pa.id))!.status, "removed");
});

test("suspended sellers cannot publish or edit, and their products disappear from the marketplace", async () => {
  const ctx = makeCtx();
  const admin = await makeAdmin(ctx);
  const cat = await makeCategory(ctx, admin);
  const s = await makeSeller(ctx, admin, "s@x.com");
  const p = await makeProduct(ctx, s.actor, cat.id, "15.00", "Live Item", admin);
  assert.equal((await products.searchProducts(ctx, {})).total, 1);
  await auth.reviewSeller(ctx, admin, s.sellerId, "suspend");
  await expectStatus(makeProduct(ctx, s.actor, cat.id, "5.00", "New Item"), 403);
  await expectStatus(products.updateProduct(ctx, s.actor, p.id, { title: "Sneaky edit" }), 403);
  assert.equal((await products.searchProducts(ctx, {})).items.length, 0);
  await auth.reviewSeller(ctx, admin, s.sellerId, "reactivate");
  assert.equal((await products.searchProducts(ctx, {})).items.length, 1);
});

test("search, filters, sorting and pagination are database-backed", async () => {
  const ctx = makeCtx();
  const admin = await makeAdmin(ctx);
  const c1 = await makeCategory(ctx, admin, "Templates");
  const c2 = await makeCategory(ctx, admin, "Ebooks");
  await makeProduct(ctx, admin, c1.id, "10.00", "React Dashboard Template");
  await makeProduct(ctx, admin, c1.id, "50.00", "Landing Page Template");
  await makeProduct(ctx, admin, c2.id, "5.00", "Learn Python Ebook");
  assert.deepEqual((await products.searchProducts(ctx, { q: "template" })).items.length, 2);
  assert.equal((await products.searchProducts(ctx, { categoryId: c2.id })).total, 1);
  assert.equal((await products.searchProducts(ctx, { minPrice: 600, maxPrice: 6000 })).total, 2);
  const byPrice = await products.searchProducts(ctx, { sort: "price_desc" });
  assert.deepEqual(byPrice.items.map((i) => i.priceMinor), [5000, 1000, 500]);
  const page2 = await products.searchProducts(ctx, { pageSize: 2, page: 2 });
  assert.equal(page2.items.length, 1);
  assert.equal(page2.pages, 2);
});

test("seller storefront exposes no private seller data", async () => {
  const ctx = makeCtx();
  const admin = await makeAdmin(ctx);
  const cat = await makeCategory(ctx, admin);
  const s = await makeSeller(ctx, admin, "private@x.com", "Open Store");
  await makeProduct(ctx, s.actor, cat.id, "15.00", "Store Item", admin);
  const store = await products.sellerStorefront(ctx, "open-store");
  const json = JSON.stringify(store);
  assert.ok(!json.includes("private@x.com"));
  assert.ok(!json.includes("userId"));
  assert.ok(!json.includes("verification"));
  assert.equal(store.store.productCount, 1);
});

test("seller dashboard/wallet endpoints are scoped to the caller's own seller profile", async () => {
  const ctx = makeCtx();
  const admin = await makeAdmin(ctx);
  const buyer = await makeBuyer(ctx, "plain@x.com");
  await expectStatus(q.sellerDashboard(ctx, buyer), 403);
});
