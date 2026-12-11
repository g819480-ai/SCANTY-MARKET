import { createHash, createHmac, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number, opts: object) => Promise<Buffer>;

// ---------------------------------------------------------------- passwords
const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export function validatePasswordStrength(pw: string): string | null {
  if (pw.length < 10) return "Password must be at least 10 characters";
  if (pw.length > 128) return "Password is too long";
  if (!/[a-z]/i.test(pw) || !/\d/.test(pw)) return "Password must contain letters and numbers";
  return null;
}

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(pw, salt, 64, SCRYPT);
  return `scrypt$${SCRYPT.N}$${salt.toString("base64")}$${key.toString("base64")}`;
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [alg, n, saltB64, keyB64] = stored.split("$");
  if (alg !== "scrypt" || !n || !saltB64 || !keyB64) return false;
  const expected = Buffer.from(keyB64, "base64");
  const actual = await scrypt(pw, Buffer.from(saltB64, "base64"), expected.length, { ...SCRYPT, N: Number(n) });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// ------------------------------------------------------------ signed tokens
const b64u = (b: Buffer | string) => Buffer.from(b).toString("base64url");

function sign(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(payload).digest("base64url");
}

export function requireSecret(value: string | undefined, name: string): string {
  if (!value || value.length < 32) throw new Error(`${name} must be set to a random string of at least 32 characters`);
  return value;
}

/** Create a compact signed token: base64url(json).signature */
export function signToken(secret: string, claims: Record<string, unknown>, ttlSeconds: number, now = Date.now()): string {
  const body = b64u(JSON.stringify({ ...claims, exp: Math.floor(now / 1000) + ttlSeconds }));
  return `${body}.${sign(secret, body)}`;
}

export function verifyToken<T extends Record<string, unknown>>(
  secret: string,
  token: string,
  now = Date.now(),
): (T & { exp: number }) | null {
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  const expected = Buffer.from(sign(secret, body));
  const got = Buffer.from(sig);
  if (expected.length !== got.length || !timingSafeEqual(expected, got)) return null;
  try {
    const claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as T & { exp: number };
    if (typeof claims.exp !== "number" || claims.exp * 1000 < now) return null;
    return claims;
  } catch {
    return null;
  }
}

// -------------------------------------------------- single-use email tokens
export function generateOpaqueToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: hashOpaqueToken(token) };
}
export const hashOpaqueToken = (token: string) => createHash("sha256").update(token).digest("hex");

// ---------------------------------------------------------- webhook signing
/** Paystack signs the raw request body with HMAC-SHA512 using the secret key (header x-paystack-signature). */
export function verifyPaystackSignature(rawBody: string, signatureHeader: string | null, secretKey: string): boolean {
  if (!signatureHeader || !secretKey) return false;
  const expected = createHmac("sha512", secretKey).update(rawBody).digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(signatureHeader.trim().toLowerCase());
  return a.length === b.length && timingSafeEqual(a, b);
}

// ------------------------------------------------------------ rate limiting
export interface RateLimiter {
  /** Returns true if the action is allowed. */
  allow(key: string, limit: number, windowMs: number): boolean;
}

/**
 * Sliding-window limiter held in process memory. On serverless platforms each instance has its own
 * counters, so treat this as a best-effort brake and back it with a shared store (e.g. Upstash Redis)
 * for strict guarantees — implement the RateLimiter interface and swap it in.
 */
export class MemoryRateLimiter implements RateLimiter {
  private hits = new Map<string, number[]>();
  allow(key: string, limit: number, windowMs: number, now = Date.now()): boolean {
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < windowMs);
    if (recent.length >= limit) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(key, recent);
    if (this.hits.size > 50_000) this.hits.clear(); // crude memory cap
    return true;
  }
}

// -------------------------------------------------------------- CSRF / origin
/** For cookie-authenticated mutating requests: require Origin (or Referer) to match the app origin. */
export function isSameOrigin(appUrl: string, origin: string | null, referer: string | null): boolean {
  const expected = new URL(appUrl).origin;
  const candidate = origin ?? (referer ? safeOrigin(referer) : null);
  return candidate === expected;
}
function safeOrigin(u: string): string | null {
  try {
    return new URL(u).origin;
  } catch {
    return null;
  }
}

/** Escape user text for use inside a RegExp (search queries). */
export const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
