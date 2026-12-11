import { baseDoc, DuplicateKeyError } from "@/core/store";
import type * as T from "@/core/types";
import { newStorageKey, validateUpload } from "@/core/files";
import { parseGhs } from "@/core/money";
import { Actor, AppError, Ctx, audit, badRequest, forbidden, notFound, notify, notifyAdmins, requireAdmin, slugify, str } from "./context";

export interface UploadedFile { name: string; bytes: Uint8Array }

export interface ProductInput {
  title: unknown; description: unknown; categoryId: unknown; price: unknown; // price as GHS string e.g. "49.50"
  version?: unknown; instructions?: unknown; license?: unknown; compatibility?: unknown;
}
export interface ProductFiles { file?: UploadedFile; thumbnail?: UploadedFile; gallery?: UploadedFile[] }

/** Public shape: the private file key is never included. */
export type PublicProduct = Omit<T.Product, "fileKey" | "scanStatus" | "rejectionReason">;
export const toPublicProduct = (p: T.Product): PublicProduct => {
  const { fileKey: _f, scanStatus: _s, rejectionReason: _r, ...rest } = p;
  return rest;
};

async function storeImage(ctx: Ctx, ownerId: string, f: UploadedFile): Promise<string> {
  const check = validateUpload("image", f.name, f.bytes);
  if (!check.ok) throw badRequest(check.error!);
  const key = newStorageKey("image", ownerId, check.ext!);
  await ctx.storage.put(key, f.bytes);
  return key;
}

async function resolveOwner(ctx: Ctx, actor: Actor, publishing: boolean): Promise<{ sellerId: string | null }> {
  if (actor.role === "admin") return { sellerId: null }; // platform-owned
  const seller = await ctx.store.seller_profiles.findOne({ userId: actor.userId });
  if (!seller) throw forbidden("You do not have a seller account");
  if (publishing && seller.status !== "approved") throw forbidden("Only approved sellers can publish products");
  return { sellerId: seller.id };
}

export async function createProduct(ctx: Ctx, actor: Actor, input: ProductInput, files: ProductFiles) {
  const owner = await resolveOwner(ctx, actor, true);
  const title = str(input.title, "Title", 3, 120);
  const description = str(input.description, "Description", 20, 8000);
  const category = await ctx.store.categories.findById(str(input.categoryId, "Category", 1, 100));
  if (!category) throw badRequest("Unknown category");
  let priceMinor: number;
  try { priceMinor = parseGhs(String(input.price ?? "")); } catch { throw badRequest("Enter a valid price in GHS"); }
  if (priceMinor !== 0 && priceMinor < 100) throw badRequest("Minimum price is GHS 1.00 (or free)");
  if (priceMinor > 100_000_00) throw badRequest("Price is too high");
  if (!files.file) throw badRequest("A downloadable product file is required");

  const check = validateUpload("product", files.file.name, files.file.bytes);
  if (!check.ok) throw badRequest(check.error!);
  const scanStatus = await ctx.scanner.scan(files.file.bytes, files.file.name);
  if (scanStatus === "infected") throw badRequest("The uploaded file failed the malware scan");

  const ownerKey = owner.sellerId ?? "platform";
  const fileKey = newStorageKey("product", ownerKey, check.ext!);
  await ctx.storage.put(fileKey, files.file.bytes);
  const thumbnailKey = files.thumbnail ? await storeImage(ctx, ownerKey, files.thumbnail) : undefined;
  const galleryKeys: string[] = [];
  for (const g of (files.gallery ?? []).slice(0, 8)) galleryKeys.push(await storeImage(ctx, ownerKey, g));

  let slug = slugify(title);
  if (await ctx.store.products.findOne({ slug })) slug = `${slug}-${Math.random().toString(36).slice(2, 7)}`;

  // Clean platform products go live immediately; every unscanned or seller product waits for review.
  const status: T.ProductStatus = owner.sellerId === null && scanStatus === "clean" ? "approved" : "pending";
  const product = await ctx.store.products.insert({
    ...baseDoc(), sellerId: owner.sellerId, title, slug, description, categoryId: category.id, priceMinor, currency: "GHS",
    thumbnailKey, galleryKeys, fileKey, fileName: files.file.name, fileSizeBytes: files.file.bytes.byteLength, scanStatus,
    version: input.version ? str(input.version, "Version", 1, 30) : "1.0.0",
    instructions: input.instructions ? str(input.instructions, "Instructions", 1, 5000) : "",
    license: input.license ? str(input.license, "License", 1, 500) : "Standard single-user license",
    compatibility: input.compatibility ? str(input.compatibility, "Compatibility", 1, 500) : "",
    status, featured: false, salesCount: 0, ratingAvg: 0, ratingCount: 0,
  });
  if (status === "pending") await notifyAdmins(ctx, "product_submitted", "Product awaiting review", `"${title}" was submitted for approval.`, "/admin/products");
  return toPublicProduct(product);
}

async function loadManageable(ctx: Ctx, actor: Actor, productId: string): Promise<T.Product> {
  const product = await ctx.store.products.findById(productId);
  if (!product) throw notFound("Product not found");
  if (actor.role === "admin") return product;
  const seller = await ctx.store.seller_profiles.findOne({ userId: actor.userId });
  // 404 rather than 403: a seller must not learn that someone else's product id exists.
  if (!seller || product.sellerId !== seller.id) throw notFound("Product not found");
  return product;
}

export async function updateProduct(ctx: Ctx, actor: Actor, productId: string, patch: Partial<ProductInput> & { file?: UploadedFile }) {
  const product = await loadManageable(ctx, actor, productId);
  if (actor.role !== "admin") await resolveOwner(ctx, actor, true); // suspended sellers cannot change listings
  const set: Record<string, unknown> = {};
  if (patch.title !== undefined) set.title = str(patch.title, "Title", 3, 120);
  if (patch.description !== undefined) set.description = str(patch.description, "Description", 20, 8000);
  if (patch.price !== undefined) {
    try { set.priceMinor = parseGhs(String(patch.price)); } catch { throw badRequest("Enter a valid price in GHS"); }
  }
  for (const k of ["version", "instructions", "license", "compatibility"] as const)
    if (patch[k] !== undefined) set[k] = str(patch[k], k, 0, 5000);
  if (patch.file) {
    const check = validateUpload("product", patch.file.name, patch.file.bytes);
    if (!check.ok) throw badRequest(check.error!);
    const scan = await ctx.scanner.scan(patch.file.bytes, patch.file.name);
    if (scan === "infected") throw badRequest("The uploaded file failed the malware scan");
    const key = newStorageKey("product", product.sellerId ?? "platform", check.ext!);
    await ctx.storage.put(key, patch.file.bytes);
    Object.assign(set, { fileKey: key, fileName: patch.file.name, fileSizeBytes: patch.file.bytes.byteLength, scanStatus: scan });
  }
  // Seller edits to an approved listing go back through review.
  if (actor.role !== "admin" && product.status === "approved") set.status = "pending";
  await ctx.store.products.updateOne({ id: productId }, { $set: set });
  return toPublicProduct((await ctx.store.products.findById(productId))!);
}

/**
 * "Delete" is a soft removal. The record (and file) stay so buyers who already paid keep their download access.
 */
export async function deleteProduct(ctx: Ctx, actor: Actor, productId: string) {
  await loadManageable(ctx, actor, productId);
  await ctx.store.products.updateOne({ id: productId }, { $set: { status: "removed", featured: false } });
  await audit(ctx, actor.userId, "product.remove", { type: "product", id: productId });
}

export async function moderateProduct(ctx: Ctx, actor: Actor, productId: string, decision: "approve" | "reject", reason?: string) {
  requireAdmin(actor);
  const product = await ctx.store.products.findById(productId);
  if (!product) throw notFound("Product not found");
  if (decision === "approve" && product.scanStatus !== "clean") throw badRequest("Only files that passed malware scanning can be approved");
  await ctx.store.products.updateOne(
    { id: productId },
    { $set: { status: decision === "approve" ? "approved" : "rejected", rejectionReason: decision === "reject" ? reason ?? "Rejected by moderator" : undefined } },
  );
  if (product.sellerId) {
    const seller = await ctx.store.seller_profiles.findById(product.sellerId);
    if (seller) await notify(ctx, seller.userId, "product_" + decision, decision === "approve" ? "Product approved" : "Product rejected", `"${product.title}" was ${decision === "approve" ? "approved and is now live" : "rejected" + (reason ? `: ${reason}` : "")}.`, "/seller/products");
  }
  await audit(ctx, actor.userId, `product.${decision}`, { type: "product", id: productId }, { reason });
}

export async function setFeatured(ctx: Ctx, actor: Actor, productId: string, featured: boolean) {
  requireAdmin(actor);
  const product = await ctx.store.products.findById(productId);
  if (!product || product.status !== "approved") throw badRequest("Only approved products can be featured");
  await ctx.store.products.updateOne({ id: productId }, { $set: { featured } });
  await audit(ctx, actor.userId, featured ? "product.feature" : "product.unfeature", { type: "product", id: productId });
}

// --------------------------------------------------------------- discovery
export interface SearchParams {
  q?: string; categoryId?: string; sellerId?: string; minPrice?: number; maxPrice?: number;
  sort?: "newest" | "popular" | "price_asc" | "price_desc" | "rating"; featured?: boolean; page?: number; pageSize?: number;
}

/**
 * Only approved products whose seller is not suspended are ever listed.
 * Text search is handled by the store (Mongo text index); the in-memory store does a simple substring match.
 */
export async function searchProducts(ctx: Ctx, p: SearchParams) {
  const pageSize = Math.min(Math.max(p.pageSize ?? 12, 1), 48);
  const page = Math.max(p.page ?? 1, 1);
  const filter: Record<string, unknown> = { status: "approved" };
  if (p.categoryId) filter.categoryId = p.categoryId;
  if (p.sellerId) filter.sellerId = p.sellerId;
  if (p.featured) filter.featured = true;
  const price: Record<string, number> = {};
  if (p.minPrice !== undefined) price.$gte = p.minPrice;
  if (p.maxPrice !== undefined) price.$lte = p.maxPrice;
  if (Object.keys(price).length) filter.priceMinor = price;
  const sort: Record<string, 1 | -1> =
    p.sort === "popular" ? { salesCount: -1, createdAt: -1 } :
    p.sort === "price_asc" ? { priceMinor: 1 } :
    p.sort === "price_desc" ? { priceMinor: -1 } :
    p.sort === "rating" ? { ratingAvg: -1, ratingCount: -1 } : { createdAt: -1 };
  if (p.q && p.q.trim()) filter.$text = p.q.trim().slice(0, 100);
  const [total, rows] = await Promise.all([
    ctx.store.products.count(filter),
    ctx.store.products.find(filter, { sort, limit: pageSize, skip: (page - 1) * pageSize }),
  ]);
  const visible = await hideSuspendedSellers(ctx, rows);
  return { items: visible.map(toPublicProduct), total, page, pageSize, pages: Math.max(Math.ceil(total / pageSize), 1) };
}

async function hideSuspendedSellers(ctx: Ctx, rows: T.Product[]) {
  const ids = [...new Set(rows.map((r) => r.sellerId).filter((x): x is string => !!x))];
  const bad = new Set<string>();
  for (const id of ids) {
    const s = await ctx.store.seller_profiles.findById(id);
    if (!s || s.status !== "approved") bad.add(id);
  }
  return rows.filter((r) => !r.sellerId || !bad.has(r.sellerId));
}

export async function getProductBySlug(ctx: Ctx, slug: string) {
  const p = await ctx.store.products.findOne({ slug, status: "approved" });
  if (!p) throw notFound("Product not found");
  const [visible] = await hideSuspendedSellers(ctx, [p]);
  if (!visible) throw notFound("Product not found");
  const seller = p.sellerId ? await ctx.store.seller_profiles.findById(p.sellerId) : null;
  return {
    product: toPublicProduct(p),
    seller: seller ? { id: seller.id, storeName: seller.storeName, slug: seller.slug, ratingAvg: seller.ratingAvg, ratingCount: seller.ratingCount } : null,
  };
}

export async function relatedProducts(ctx: Ctx, productId: string, limit = 4) {
  const p = await ctx.store.products.findById(productId);
  if (!p) return [];
  const rows = await ctx.store.products.find({ status: "approved", categoryId: p.categoryId, id: { $ne: productId } }, { sort: { salesCount: -1 }, limit });
  return (await hideSuspendedSellers(ctx, rows)).map(toPublicProduct);
}

export async function sellerStorefront(ctx: Ctx, slug: string, page = 1) {
  const seller = await ctx.store.seller_profiles.findOne({ slug, status: "approved" });
  if (!seller) throw notFound("Store not found");
  const products = await searchProducts(ctx, { sellerId: seller.id, page });
  const reviews = await ctx.store.reviews.find({ status: "visible" }, { sort: { createdAt: -1 }, limit: 200 });
  const mine = new Set(products.items.map((x) => x.id));
  // Public view: no userId, no verification, no payout accounts.
  return {
    store: { id: seller.id, storeName: seller.storeName, slug: seller.slug, description: seller.description, ratingAvg: seller.ratingAvg, ratingCount: seller.ratingCount, productCount: products.total },
    products,
    reviews: reviews.filter((r) => mine.has(r.productId)).slice(0, 20).map((r) => ({ id: r.id, rating: r.rating, body: r.body, sellerResponse: r.sellerResponse, createdAt: r.createdAt })),
  };
}

export async function popularSellers(ctx: Ctx, limit = 6) {
  const sellers = await ctx.store.seller_profiles.find({ status: "approved" }, { sort: { ratingCount: -1, ratingAvg: -1 }, limit });
  return sellers.map((s) => ({ id: s.id, storeName: s.storeName, slug: s.slug, ratingAvg: s.ratingAvg, ratingCount: s.ratingCount }));
}

export async function sellerProducts(ctx: Ctx, actor: Actor) {
  const seller = await ctx.store.seller_profiles.findOne({ userId: actor.userId });
  if (!seller) throw forbidden("You do not have a seller account");
  return (await ctx.store.products.find({ sellerId: seller.id, status: { $ne: "removed" } }, { sort: { createdAt: -1 } })).map(toPublicProduct);
}

// -------------------------------------------------------------- categories
export async function upsertCategory(ctx: Ctx, actor: Actor, input: { id?: string; name: unknown; commissionBps?: number | null; sortOrder?: number }) {
  requireAdmin(actor);
  const name = str(input.name, "Name", 2, 60);
  const bps = input.commissionBps ?? undefined;
  if (bps !== undefined && (!Number.isInteger(bps) || bps < 0 || bps > 5000)) throw badRequest("Invalid commission");
  if (input.id) {
    const ok = await ctx.store.categories.updateOne({ id: input.id }, { $set: { name, slug: slugify(name), commissionBps: bps, sortOrder: input.sortOrder ?? 0 } });
    if (!ok) throw notFound("Category not found");
    await audit(ctx, actor.userId, "category.update", { type: "category", id: input.id });
    return ctx.store.categories.findById(input.id);
  }
  try {
    const c = await ctx.store.categories.insert({ ...baseDoc(), name, slug: slugify(name), commissionBps: bps, sortOrder: input.sortOrder ?? 0 });
    await audit(ctx, actor.userId, "category.create", { type: "category", id: c.id });
    return c;
  } catch (e) {
    if (e instanceof DuplicateKeyError) throw new AppError(409, "conflict", "A category with that name exists");
    throw e;
  }
}

export async function deleteCategory(ctx: Ctx, actor: Actor, id: string) {
  requireAdmin(actor);
  if ((await ctx.store.products.count({ categoryId: id, status: { $ne: "removed" } })) > 0)
    throw new AppError(409, "conflict", "Move or remove the products in this category first");
  await ctx.store.categories.deleteOne({ id });
  await audit(ctx, actor.userId, "category.delete", { type: "category", id });
}

export const DEFAULT_CATEGORIES = [
  "Website Templates", "Source Codes & Scripts", "WhatsApp Bot Scripts", "E-books & PDFs", "Graphic Designs",
  "Social Media Templates", "Software & Digital Tools", "Online Courses", "Programming Resources", "Other Digital Downloads",
];

export async function seedDefaultCategories(ctx: Ctx) {
  let i = 0;
  for (const name of DEFAULT_CATEGORIES) {
    try { await ctx.store.categories.insert({ ...baseDoc(), name, slug: slugify(name), sortOrder: i++ }); } catch { /* exists */ }
  }
}
