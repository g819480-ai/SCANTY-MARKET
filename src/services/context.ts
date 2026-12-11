import type { Store } from "@/core/store";
import { baseDoc } from "@/core/store";
import type { PaymentGateway } from "@/core/gateway";
import type { MalwareScanner, PrivateStorage } from "@/core/files";
import type * as T from "@/core/types";

export class AppError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
    this.name = "AppError";
  }
}
export const badRequest = (m: string) => new AppError(400, "bad_request", m);
export const unauthorized = (m = "Please sign in") => new AppError(401, "unauthorized", m);
export const forbidden = (m = "You do not have permission to do that") => new AppError(403, "forbidden", m);
// 404 (not 403) for resources the caller must not know exist — avoids ID enumeration.
export const notFound = (m = "Not found") => new AppError(404, "not_found", m);
export const conflict = (m: string) => new AppError(409, "conflict", m);

export interface Mailer {
  send(to: string, subject: string, text: string): Promise<void>;
}
export class ConsoleMailer implements Mailer {
  sent: { to: string; subject: string; text: string }[] = [];
  async send(to: string, subject: string, text: string) {
    this.sent.push({ to, subject, text });
    if (process.env.NODE_ENV !== "test") console.log(`[mail:dev] to=${to} subject=${subject}\n${text}`);
  }
}
export class ResendMailer implements Mailer {
  constructor(private apiKey: string, private from: string) {}
  async send(to: string, subject: string, text: string) {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { authorization: `Bearer ${this.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ from: this.from, to, subject, text }),
    });
    if (!res.ok) throw new Error(`Email send failed (${res.status})`);
  }
}

export interface Ctx {
  store: Store;
  gateway: PaymentGateway | null; // null => payments not configured
  storage: PrivateStorage;
  scanner: MalwareScanner;
  mailer: Mailer;
  config: { appUrl: string; sessionSecret: string; downloadSecret: string; sessionTtlSeconds: number; downloadTtlSeconds: number };
  now: () => Date;
}

export interface Actor {
  userId: string;
  role: T.Role;
}

export async function audit(
  ctx: Ctx,
  actorId: string | null,
  action: string,
  target?: { type: string; id: string },
  meta?: Record<string, unknown>,
) {
  await ctx.store.audit_logs.insert({
    ...baseDoc(),
    actorId,
    action,
    targetType: target?.type,
    targetId: target?.id,
    meta,
  });
}

export async function notify(
  ctx: Ctx,
  userId: string,
  type: string,
  title: string,
  body: string,
  link?: string,
) {
  await ctx.store.notifications.insert({ ...baseDoc(), userId, type, title, body, link, read: false });
}

export async function notifyAdmins(ctx: Ctx, type: string, title: string, body: string, link?: string) {
  const admins = await ctx.store.users.find({ role: "admin", status: "active" });
  for (const a of admins) await notify(ctx, a.id, type, title, body, link);
}

export function requireAdmin(actor: Actor): void {
  if (actor.role !== "admin") throw forbidden();
}

/** Resolve the caller's own seller profile. The profile id is never taken from client input. */
export async function requireOwnSeller(ctx: Ctx, actor: Actor, opts: { approved?: boolean } = {}) {
  const profile = await ctx.store.seller_profiles.findOne({ userId: actor.userId });
  if (!profile) throw forbidden("You do not have a seller account");
  if (opts.approved && profile.status !== "approved") throw forbidden("Your seller account is not approved");
  return profile;
}

export function str(v: unknown, label: string, min = 1, max = 5000): string {
  if (typeof v !== "string") throw badRequest(`${label} is required`);
  const s = v.trim();
  if (s.length < min || s.length > max) throw badRequest(`${label} must be ${min}-${max} characters`);
  return s;
}

export function slugify(s: string): string {
  return s.toLowerCase().normalize("NFKD").replace(/[^\w\s-]/g, "").trim().replace(/[\s_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "item";
}
