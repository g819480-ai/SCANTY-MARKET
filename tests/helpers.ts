Object.assign(process.env, { NODE_ENV: "test" });
import { createHmac } from "node:crypto";
import { baseDoc, createMemoryStore } from "@/core/store";
import { FakeGateway } from "@/core/gateway";
import { MemoryStorage } from "@/core/files";
import { hashPassword } from "@/core/security";
import { ConsoleMailer, type Actor, type Ctx } from "@/services/context";
import * as auth from "@/services/auth";
import * as products from "@/services/products";
import * as checkout from "@/services/checkout";
import * as payments from "@/services/payments";
import { settleOrder } from "@/services/payments";

export const PASSWORD = "correct-horse-42";
export const WEBHOOK_SECRET = "sk_test_unit_secret";

export interface TestEnv extends Ctx {
  gateway: FakeGateway;
  storage: MemoryStorage;
  mailer: ConsoleMailer;
  clock: { t: number };
}

export function makeCtx(opts: { gateway?: boolean } = {}): TestEnv {
  const clock = { t: Date.parse("2026-06-01T10:00:00Z") };
  const gateway = new FakeGateway();
  return {
    store: createMemoryStore(),
    gateway: opts.gateway === false ? (null as never) : gateway,
    storage: new MemoryStorage(),
    scanner: { scan: async () => "clean" as const },
    mailer: new ConsoleMailer(),
    config: {
      appUrl: "https://scanty.test",
      sessionSecret: "s".repeat(40),
      downloadSecret: "d".repeat(40),
      sessionTtlSeconds: 3600,
      downloadTtlSeconds: 300,
    },
    now: () => new Date(clock.t),
    clock,
  } as TestEnv;
}

export async function makeAdmin(ctx: Ctx, email = "owner@scanty.test"): Promise<Actor> {
  const u = await ctx.store.users.insert({
    ...baseDoc(), email, name: "Owner", passwordHash: await hashPassword(PASSWORD),
    role: "admin", status: "active", emailVerified: true, tokenVersion: 0,
  });
  return { userId: u.id, role: "admin" };
}

export async function makeBuyer(ctx: Ctx, email: string): Promise<Actor> {
  const u = await auth.register(ctx, { email, password: PASSWORD, name: "Test Buyer" });
  return { userId: u.id, role: "buyer" };
}

export async function makeSeller(ctx: Ctx, admin: Actor, email: string, store = "Kofi Codes") {
  const b = await makeBuyer(ctx, email);
  const profile = await auth.applyAsSeller(ctx, b, {
    storeName: store, description: "We sell high quality source code templates.", phone: "0244000000", idType: "Ghana Card", idNumber: "GHA-123456789-0",
  });
  await auth.reviewSeller(ctx, admin, profile.id, "approve");
  const actor: Actor = { userId: b.userId, role: "seller" };
  return { actor, sellerId: profile.id };
}

export const zipBytes = (n = 64) => new Uint8Array([0x50, 0x4b, 0x03, 0x04, ...new Array(n).fill(7)]);
export const pngBytes = () => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);

export async function makeCategory(ctx: Ctx, admin: Actor, name = "Source Codes") {
  const c = await products.upsertCategory(ctx, admin, { name });
  return c!;
}

export async function makeProduct(
  ctx: Ctx, owner: Actor, categoryId: string, price = "100.00", title = "Ultimate Bot Script", approveWith?: Actor,
) {
  const p = await products.createProduct(ctx, owner, { title, description: "A complete working product with docs.", categoryId, price }, {
    file: { name: "bot.zip", bytes: zipBytes() }, thumbnail: { name: "t.png", bytes: pngBytes() },
  });
  if (approveWith) await products.moderateProduct(ctx, approveWith, p.id, "approve");
  return p;
}

/** Buyer checks out, gateway reports success, order is settled. Returns ids. */
export async function buyAndPay(ctx: TestEnv, buyer: Actor, productIds: string[]) {
  const co = await checkout.createCheckout(ctx, buyer, productIds);
  const order = (await ctx.store.orders.findById(co.orderId))!;
  ctx.gateway.results.set(co.reference, {
    status: "success", amountMinor: order.totalMinor, currency: "GHS", reference: co.reference, channel: "mobile_money", gatewayTransactionId: "9001",
  });
  const result = await payments.verifyAndSettle(ctx, buyer, co.reference);
  return { ...co, order, outcome: result.outcome };
}

export function signedWebhook(body: object, secret = WEBHOOK_SECRET) {
  const raw = JSON.stringify(body);
  return { raw, sig: createHmac("sha512", secret).update(raw).digest("hex") };
}

export { settleOrder };
export async function expectStatus(p: Promise<unknown>, status: number) {
  const { rejects } = await import("node:assert/strict");
  await rejects(p, (e: { status?: number }) => e.status === status);
}
