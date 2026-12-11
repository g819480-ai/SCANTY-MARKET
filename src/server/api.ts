import { NextResponse, type NextRequest } from "next/server";
import { LIMITS, newStorageKey, validateUpload } from "@/core/files";
import { isSameOrigin } from "@/core/security";
import { AppError, type Actor, type Ctx } from "@/services/context";
import * as auth from "@/services/auth";
import * as checkout from "@/services/checkout";
import * as downloads from "@/services/downloads";
import * as payments from "@/services/payments";
import * as products from "@/services/products";
import * as q from "@/services/queries";
import * as reviews from "@/services/reviews";
import * as settings from "@/services/settings";
import * as wallet from "@/services/wallet";
import { getCtx, isProd, limiter, serviceStatus } from "./runtime";

export const SESSION_COOKIE = "scanty_session";

type Auth = { actor: Actor; user: Awaited<ReturnType<typeof auth.requireActor>>["user"] };
interface Call {
  ctx: Ctx; req: NextRequest; params: Record<string, string>; query: URLSearchParams; auth: Auth; ip: string;
  json(): Promise<Record<string, unknown>>; form(): Promise<FormData>;
}
type Handler = (c: Call) => Promise<unknown>;
interface Route {
  method: string; path: string; access: "public" | "user" | "admin"; limit?: [number, number]; csrf?: boolean; handler: Handler;
}

const ok = (data: unknown = { ok: true }) => data;
const file = async (f: FormDataEntryValue | null, kind: "product" | "image") => {
  if (!(f instanceof File) || f.size === 0) return undefined;
  const max = kind === "image" ? LIMITS.imageBytes : LIMITS.productBytes;
  if (f.size > max) throw new AppError(413, "too_large", `File exceeds the ${Math.round(max / 1048576)} MB limit`);
  return { name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) };
};
const fd = (form: FormData, k: string) => form.get(k) ?? undefined;
const intParam = (v: string | null) => (v !== null && v !== "" && Number.isFinite(Number(v)) ? Math.round(Number(v)) : undefined);

const routes: Route[] = [
  // ----------------------------------------------------------------- health
  { method: "GET", path: "health", access: "public", handler: async () => {
      const s = serviceStatus();
      return { status: s.readyForSales ? "ready" : "not_ready", services: { database: s.database, payments: s.payments, storage: s.storage, email: s.email, malwareScanning: s.malwareScanning, secrets: s.secrets } };
  } },

  // ------------------------------------------------------------------- auth
  { method: "POST", path: "auth/register", access: "public", limit: [5, 3_600_000], handler: async (c) => ({ user: await auth.register(c.ctx, await c.json() as Parameters<typeof auth.register>[1]) }) },
  { method: "POST", path: "auth/login", access: "public", limit: [10, 600_000], handler: async (c) => {
      const { token, user } = await auth.login(c.ctx, await c.json() as Parameters<typeof auth.login>[1]);
      const res = NextResponse.json({ user });
      res.cookies.set(SESSION_COOKIE, token, { httpOnly: true, secure: isProd(), sameSite: "lax", path: "/", maxAge: c.ctx.config.sessionTtlSeconds });
      return res;
  } },
  { method: "POST", path: "auth/logout", access: "public", handler: async () => {
      const res = NextResponse.json({ ok: true });
      res.cookies.set(SESSION_COOKIE, "", { httpOnly: true, secure: isProd(), sameSite: "lax", path: "/", maxAge: 0 });
      return res;
  } },
  { method: "GET", path: "auth/me", access: "user", handler: async (c) => ({ user: auth.toPublicUser(c.auth.user) }) },
  { method: "POST", path: "auth/verify-email", access: "public", limit: [10, 600_000], handler: async (c) => { await auth.verifyEmail(c.ctx, (await c.json()).token); return ok(); } },
  { method: "POST", path: "auth/resend-verification", access: "user", limit: [3, 3_600_000], handler: async (c) => { await auth.resendVerification(c.ctx, c.auth.actor.userId); return ok(); } },
  { method: "POST", path: "auth/forgot-password", access: "public", limit: [5, 900_000], handler: async (c) => { await auth.requestPasswordReset(c.ctx, (await c.json()).email); return ok(); } },
  { method: "POST", path: "auth/reset-password", access: "public", limit: [10, 900_000], handler: async (c) => { const b = await c.json(); await auth.resetPassword(c.ctx, b.token, b.password); return ok(); } },
  { method: "PATCH", path: "account/profile", access: "user", handler: async (c) => ({ user: await auth.updateProfile(c.ctx, c.auth.actor, await c.json()) }) },
  { method: "POST", path: "account/password", access: "user", limit: [5, 900_000], handler: async (c) => { const b = await c.json(); await auth.changePassword(c.ctx, c.auth.actor, b.current, b.next); return ok(); } },

  // -------------------------------------------------------------- catalogue
  { method: "GET", path: "categories", access: "public", handler: async (c) => ({ categories: await c.ctx.store.categories.find({}, { sort: { sortOrder: 1 } }) }) },
  { method: "GET", path: "products", access: "public", handler: async (c) => products.searchProducts(c.ctx, {
      q: c.query.get("q") ?? undefined, categoryId: c.query.get("category") ?? undefined,
      minPrice: intParam(c.query.get("min")), maxPrice: intParam(c.query.get("max")),
      sort: (c.query.get("sort") as products.SearchParams["sort"]) ?? undefined, page: intParam(c.query.get("page")),
  }) },
  { method: "GET", path: "products/:slug", access: "public", handler: async (c) => {
      const d = await products.getProductBySlug(c.ctx, c.params.slug);
      return { ...d, reviews: await reviews.productReviews(c.ctx, d.product.id), related: await products.relatedProducts(c.ctx, d.product.id) };
  } },
  { method: "GET", path: "sellers/:slug", access: "public", handler: async (c) => products.sellerStorefront(c.ctx, c.params.slug, intParam(c.query.get("page")) ?? 1) },

  // ------------------------------------------------------------ checkout
  { method: "POST", path: "checkout", access: "user", limit: [20, 60_000], handler: async (c) => checkout.createCheckout(c.ctx, c.auth.actor, (await c.json()).productIds) },
  { method: "POST", path: "checkout/verify", access: "user", limit: [30, 60_000], handler: async (c) => payments.verifyAndSettle(c.ctx, c.auth.actor, String((await c.json()).reference ?? "")) },
  { method: "GET", path: "orders", access: "user", handler: async (c) => ({ orders: await checkout.listOrders(c.ctx, c.auth.actor) }) },
  { method: "GET", path: "orders/:id", access: "user", handler: async (c) => checkout.getOrder(c.ctx, c.auth.actor, c.params.id) },
  { method: "POST", path: "downloads/link", access: "user", limit: [30, 60_000], handler: async (c) => downloads.createDownloadLink(c.ctx, c.auth.actor, String((await c.json()).orderItemId ?? "")) },
  { method: "GET", path: "downloads/:token", access: "user", limit: [30, 60_000], handler: async (c) => {
      const r = await downloads.redeemDownload(c.ctx, c.auth.actor, c.params.token);
      if (r.kind === "redirect") return NextResponse.redirect(r.url, 302);
      return new Response(r.bytes as unknown as BodyInit, { headers: {
        "content-type": "application/octet-stream", "content-disposition": `attachment; filename="${r.fileName}"`,
        "cache-control": "private, no-store", "x-content-type-options": "nosniff",
      } });
  } },

  // -------------------------------------------------------- buyer extras
  { method: "POST", path: "reviews", access: "user", limit: [10, 60_000], handler: async (c) => { const b = await c.json(); return { review: await reviews.createReview(c.ctx, c.auth.actor, String(b.orderItemId), b.rating, b.body) }; } },
  { method: "POST", path: "reviews/:id/report", access: "user", limit: [10, 60_000], handler: async (c) => { await reviews.reportReview(c.ctx, c.auth.actor, c.params.id, (await c.json()).reason); return ok(); } },
  { method: "POST", path: "reviews/:id/respond", access: "user", handler: async (c) => { await reviews.respondToReview(c.ctx, c.auth.actor, c.params.id, (await c.json()).response); return ok(); } },
  { method: "GET", path: "wishlist", access: "user", handler: async (c) => ({ products: await q.listWishlist(c.ctx, c.auth.actor) }) },
  { method: "POST", path: "wishlist", access: "user", handler: async (c) => q.toggleWishlist(c.ctx, c.auth.actor, String((await c.json()).productId)) },
  { method: "GET", path: "notifications", access: "user", handler: async (c) => ({ notifications: await q.listNotifications(c.ctx, c.auth.actor), unread: await q.unreadCount(c.ctx, c.auth.actor) }) },
  { method: "POST", path: "notifications/read", access: "user", handler: async (c) => { await q.markNotificationRead(c.ctx, c.auth.actor, String((await c.json()).id)); return ok(); } },

  // --------------------------------------------------------------- seller
  { method: "POST", path: "seller/apply", access: "user", limit: [3, 3_600_000], handler: async (c) => {
      const f = await c.form();
      const img = await file(f.get("profileImage"), "image");
      let profileImageKey: string | undefined;
      if (img) {
        const chk = validateUpload("image", img.name, img.bytes);
        if (!chk.ok) throw new AppError(400, "bad_request", chk.error!);
        profileImageKey = newStorageKey("image", c.auth.actor.userId, chk.ext!);
        await c.ctx.storage.put(profileImageKey, img.bytes);
      }
      return { seller: await auth.applyAsSeller(c.ctx, c.auth.actor, { storeName: fd(f, "storeName"), description: fd(f, "description"), phone: fd(f, "phone"), idType: fd(f, "idType"), idNumber: fd(f, "idNumber"), profileImageKey }) };
  } },
  { method: "GET", path: "seller/dashboard", access: "user", handler: async (c) => q.sellerDashboard(c.ctx, c.auth.actor) },
  { method: "GET", path: "seller/products", access: "user", handler: async (c) => ({ products: await products.sellerProducts(c.ctx, c.auth.actor) }) },
  { method: "POST", path: "seller/products", access: "user", limit: [20, 3_600_000], handler: async (c) => {
      const f = await c.form();
      const gallery = (await Promise.all(f.getAll("gallery").map((g) => file(g, "image")))).filter((x): x is NonNullable<typeof x> => !!x);
      return { product: await products.createProduct(c.ctx, c.auth.actor,
        { title: fd(f, "title"), description: fd(f, "description"), categoryId: fd(f, "categoryId"), price: fd(f, "price"), version: fd(f, "version"), instructions: fd(f, "instructions"), license: fd(f, "license"), compatibility: fd(f, "compatibility") },
        { file: await file(f.get("file"), "product"), thumbnail: await file(f.get("thumbnail"), "image"), gallery }) };
  } },
  { method: "PATCH", path: "seller/products/:id", access: "user", handler: async (c) => ({ product: await products.updateProduct(c.ctx, c.auth.actor, c.params.id, await c.json()) }) },
  { method: "DELETE", path: "seller/products/:id", access: "user", handler: async (c) => { await products.deleteProduct(c.ctx, c.auth.actor, c.params.id); return ok(); } },
  { method: "GET", path: "seller/wallet", access: "user", handler: async (c) => wallet.sellerWallet(c.ctx, c.auth.actor) },
  { method: "POST", path: "seller/payout-accounts", access: "user", limit: [10, 3_600_000], handler: async (c) => ({ account: await auth.addPayoutAccount(c.ctx, c.auth.actor, await c.json() as Parameters<typeof auth.addPayoutAccount>[2]) }) },
  { method: "POST", path: "seller/withdrawals", access: "user", limit: [10, 3_600_000], handler: async (c) => { const b = await c.json(); return { withdrawal: await wallet.requestWithdrawal(c.ctx, c.auth.actor, b.amountMinor, b.payoutAccountId) }; } },
  { method: "GET", path: "seller/reviews", access: "user", handler: async (c) => ({ reviews: await q.sellerReviews(c.ctx, c.auth.actor) }) },

  // ---------------------------------------------------------------- admin
  { method: "GET", path: "admin/stats", access: "admin", handler: async (c) => q.adminStats(c.ctx, c.auth.actor) },
  { method: "GET", path: "admin/users", access: "admin", handler: async (c) => ({ users: await q.adminList(c.ctx, c.auth.actor, "users") }) },
  { method: "POST", path: "admin/users/:id/status", access: "admin", handler: async (c) => { await auth.setUserStatus(c.ctx, c.auth.actor, c.params.id, (await c.json()).status === "suspended" ? "suspended" : "active"); return ok(); } },
  { method: "GET", path: "admin/sellers", access: "admin", handler: async (c) => ({ sellers: await q.adminList(c.ctx, c.auth.actor, "seller_profiles") }) },
  { method: "POST", path: "admin/sellers/:id/review", access: "admin", handler: async (c) => { await auth.reviewSeller(c.ctx, c.auth.actor, c.params.id, (await c.json()).decision as never); return ok(); } },
  { method: "POST", path: "admin/sellers/:id/payout-accounts/:aid/approve", access: "admin", handler: async (c) => { await auth.approvePayoutAccount(c.ctx, c.auth.actor, c.params.id, c.params.aid); return ok(); } },
  { method: "GET", path: "admin/products", access: "admin", handler: async (c) => ({ products: await q.adminList(c.ctx, c.auth.actor, "products", c.query.get("status") ? { status: c.query.get("status") } : {}) }) },
  { method: "POST", path: "admin/products/:id/moderate", access: "admin", handler: async (c) => { const b = await c.json(); await products.moderateProduct(c.ctx, c.auth.actor, c.params.id, b.decision === "approve" ? "approve" : "reject", b.reason as string | undefined); return ok(); } },
  { method: "POST", path: "admin/products/:id/feature", access: "admin", handler: async (c) => { await products.setFeatured(c.ctx, c.auth.actor, c.params.id, (await c.json()).featured === true); return ok(); } },
  { method: "POST", path: "admin/products/:id/remove", access: "admin", handler: async (c) => { await products.deleteProduct(c.ctx, c.auth.actor, c.params.id); return ok(); } },
  { method: "POST", path: "admin/categories", access: "admin", handler: async (c) => ({ category: await products.upsertCategory(c.ctx, c.auth.actor, await c.json() as never) }) },
  { method: "DELETE", path: "admin/categories/:id", access: "admin", handler: async (c) => { await products.deleteCategory(c.ctx, c.auth.actor, c.params.id); return ok(); } },
  { method: "GET", path: "admin/orders", access: "admin", handler: async (c) => ({ orders: await q.adminList(c.ctx, c.auth.actor, "orders") }) },
  { method: "POST", path: "admin/orders/:id/refund", access: "admin", handler: async (c) => { await payments.refundOrder(c.ctx, c.auth.actor, c.params.id); return ok(); } },
  { method: "GET", path: "admin/payments", access: "admin", handler: async (c) => ({ payments: await q.adminList(c.ctx, c.auth.actor, "payments") }) },
  { method: "GET", path: "admin/commissions", access: "admin", handler: async (c) => ({ commissions: await q.adminCommissionHistory(c.ctx, c.auth.actor) }) },
  { method: "GET", path: "admin/withdrawals", access: "admin", handler: async (c) => ({ withdrawals: await q.adminList(c.ctx, c.auth.actor, "withdrawal_requests") }) },
  { method: "POST", path: "admin/withdrawals/:id/review", access: "admin", handler: async (c) => { const b = await c.json(); await wallet.reviewWithdrawal(c.ctx, c.auth.actor, c.params.id, b.decision === "approve" ? "approve" : "reject", b.note as string | undefined); return ok(); } },
  { method: "POST", path: "admin/withdrawals/:id/paid", access: "admin", handler: async (c) => { await wallet.markWithdrawalPaid(c.ctx, c.auth.actor, c.params.id, String((await c.json()).payoutReference ?? "")); return ok(); } },
  { method: "GET", path: "admin/reviews", access: "admin", handler: async (c) => ({ reviews: await q.adminList(c.ctx, c.auth.actor, "reviews") }) },
  { method: "POST", path: "admin/reviews/:id/moderate", access: "admin", handler: async (c) => { await reviews.moderateReview(c.ctx, c.auth.actor, c.params.id, (await c.json()).status === "hidden" ? "hidden" : "visible"); return ok(); } },
  { method: "GET", path: "admin/settings", access: "admin", handler: async (c) => ({ settings: await settings.getSettings(c.ctx), services: serviceStatus() }) },
  { method: "PATCH", path: "admin/settings", access: "admin", handler: async (c) => ({ settings: await settings.updateSettings(c.ctx, c.auth.actor, await c.json() as never) }) },
  { method: "GET", path: "admin/audit", access: "admin", handler: async (c) => ({ logs: await q.adminList(c.ctx, c.auth.actor, "audit_logs") }) },
  { method: "POST", path: "admin/release-earnings", access: "admin", handler: async (c) => ({ released: await wallet.releaseMaturedEarnings(c.ctx) }) },
];

function match(route: Route, method: string, segs: string[]): Record<string, string> | null {
  if (route.method !== method) return null;
  const parts = route.path.split("/");
  if (parts.length !== segs.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].startsWith(":")) params[parts[i].slice(1)] = decodeURIComponent(segs[i]);
    else if (parts[i] !== segs[i]) return null;
  }
  return params;
}

const clientIp = (req: NextRequest) => req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || req.headers.get("x-real-ip") || "unknown";
const errorResponse = (status: number, code: string, message: string) => NextResponse.json({ error: { code, message } }, { status });

export async function dispatch(req: NextRequest, pathSegments: string[]): Promise<Response> {
  const method = req.method.toUpperCase();
  try {
    // Payment webhook: signature-authenticated, no cookies/CSRF, raw body required for HMAC.
    if (method === "POST" && pathSegments.join("/") === "payments/webhook") {
      const secret = process.env.PAYSTACK_SECRET_KEY;
      if (!secret) return errorResponse(503, "payments_not_configured", "Payments are not configured");
      const ctx = await getCtx();
      const raw = await req.text();
      if (raw.length > 200_000) return errorResponse(413, "too_large", "Payload too large");
      const r = await payments.handleWebhook(ctx, raw, req.headers.get("x-paystack-signature"), secret);
      return NextResponse.json({ received: true, duplicate: r.duplicate });
    }

    let params: Record<string, string> | null = null;
    let route: Route | undefined;
    for (const r of routes) { const p = match(r, method, pathSegments); if (p) { route = r; params = p; break; } }
    if (!route || !params) return errorResponse(404, "not_found", "Not found");

    const ip = clientIp(req);
    if (!limiter.allow(`${ip}:${route.method}:${route.path}`, route.limit?.[0] ?? 300, route.limit?.[1] ?? 60_000))
      return errorResponse(429, "rate_limited", "Too many requests. Please slow down.");

    const ctx = await getCtx();
    if (route.csrf !== false && method !== "GET" && method !== "HEAD" && !isSameOrigin(ctx.config.appUrl, req.headers.get("origin"), req.headers.get("referer")))
      return errorResponse(403, "bad_origin", "Cross-site request blocked");

    let authInfo = null as unknown as Auth;
    if (route.access !== "public") {
      authInfo = await auth.requireActor(ctx, req.cookies.get(SESSION_COOKIE)?.value);
      if (route.access === "admin" && authInfo.actor.role !== "admin") throw new AppError(403, "forbidden", "You do not have permission to do that");
    }

    const call: Call = {
      ctx, req, params, ip, query: req.nextUrl.searchParams, auth: authInfo,
      json: async () => {
        if (Number(req.headers.get("content-length") ?? 0) > 100_000) throw new AppError(413, "too_large", "Request too large");
        try { const b = await req.json(); return (b && typeof b === "object" ? b : {}) as Record<string, unknown>; } catch { throw new AppError(400, "bad_request", "Invalid JSON body"); }
      },
      form: async () => { try { return await req.formData(); } catch { throw new AppError(400, "bad_request", "Invalid form data"); } },
    };
    const out = await route.handler(call);
    if (out instanceof Response) return out;
    return NextResponse.json(out, { headers: { "cache-control": "private, no-store" } });
  } catch (e) {
    if (e instanceof AppError) return errorResponse(e.status, e.code, e.message);
    console.error("[api] unhandled error", e); // details stay in server logs, never in the response
    return errorResponse(500, "internal_error", "Something went wrong. Please try again.");
  }
}
