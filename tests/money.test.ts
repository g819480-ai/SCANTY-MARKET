import test from "node:test";
import assert from "node:assert/strict";
import { formatGhs, parseGhs, resolveCommissionBps, splitSale } from "@/core/money";
import { MemoryRateLimiter, isSameOrigin, signToken, verifyToken, verifyPaystackSignature } from "@/core/security";
import { validateUpload } from "@/core/files";
import { createHmac } from "node:crypto";

test("commission: GHS 100 at 10% = GHS 10 platform / GHS 90 seller", () => {
  const s = splitSale(10000, 1000, false);
  assert.deepEqual(s, { commissionBps: 1000, commissionMinor: 1000, sellerEarningsMinor: 9000 });
});

test("commission always sums to price (no pesewa lost or created) across many prices and rates", () => {
  for (const bps of [0, 1, 250, 1000, 1234, 3333, 5000]) {
    for (let price = 0; price < 3000; price += 7) {
      const s = splitSale(price, bps, false);
      assert.equal(s.commissionMinor + s.sellerEarningsMinor, price);
      assert.ok(s.commissionMinor >= 0 && s.sellerEarningsMinor >= 0);
    }
  }
});

test("platform-owned products produce no commission and no seller earnings", () => {
  assert.deepEqual(splitSale(5000, 1000, true), { commissionBps: 0, commissionMinor: 0, sellerEarningsMinor: 0 });
});

test("commission precedence: seller > category > global", () => {
  assert.equal(resolveCommissionBps({ globalBps: 1000 }), 1000);
  assert.equal(resolveCommissionBps({ globalBps: 1000, categoryBps: 500 }), 500);
  assert.equal(resolveCommissionBps({ globalBps: 1000, categoryBps: 500, sellerBps: 0 }), 0);
});

test("money parsing/formatting avoids float error", () => {
  assert.equal(parseGhs("19.99"), 1999);
  assert.equal(parseGhs("0.1"), 10);
  assert.equal(parseGhs("5"), 500);
  assert.throws(() => parseGhs("-1"));
  assert.throws(() => parseGhs("1.234"));
  assert.equal(formatGhs(123456), "GHS 1,234.56");
});

test("signed tokens reject tampering and expiry", () => {
  const t = signToken("k".repeat(40), { a: 1 }, 60, 1_000_000);
  assert.ok(verifyToken("k".repeat(40), t, 1_000_000 + 30_000));
  assert.equal(verifyToken("k".repeat(40), t, 1_000_000 + 61_000), null);
  assert.equal(verifyToken("z".repeat(40), t, 1_000_000), null);
});

test("paystack signature verification", () => {
  const body = '{"event":"charge.success"}';
  const sig = createHmac("sha512", "sk").update(body).digest("hex");
  assert.equal(verifyPaystackSignature(body, sig, "sk"), true);
  assert.equal(verifyPaystackSignature(body + " ", sig, "sk"), false);
  assert.equal(verifyPaystackSignature(body, null, "sk"), false);
  assert.equal(verifyPaystackSignature(body, "abc", "sk"), false);
});

test("rate limiter blocks after the limit and recovers after the window", () => {
  const rl = new MemoryRateLimiter();
  for (let i = 0; i < 3; i++) assert.equal(rl.allow("ip", 3, 1000, 0), true);
  assert.equal(rl.allow("ip", 3, 1000, 10), false);
  assert.equal(rl.allow("ip", 3, 1000, 2000), true);
});

test("same-origin check (CSRF)", () => {
  assert.equal(isSameOrigin("https://scanty.test", "https://scanty.test", null), true);
  assert.equal(isSameOrigin("https://scanty.test", "https://evil.test", null), false);
  assert.equal(isSameOrigin("https://scanty.test", null, "https://scanty.test/page"), true);
  assert.equal(isSameOrigin("https://scanty.test", null, null), false);
});

test("file validation: allowlist, magic bytes, size, blocked types", () => {
  const zip = new Uint8Array([0x50, 0x4b, 3, 4, 0]);
  assert.equal(validateUpload("product", "a.zip", zip).ok, true);
  assert.equal(validateUpload("product", "a.exe", zip).ok, false);
  assert.equal(validateUpload("product", "a.zip", new Uint8Array([1, 2, 3])).ok, false); // wrong magic
  assert.equal(validateUpload("product", "a.pdf", zip).ok, false);
  assert.equal(validateUpload("image", "a.svg", zip).ok, false);
  assert.equal(validateUpload("image", "a.png", new Uint8Array(6 * 1024 * 1024)).ok, false); // too big
  assert.equal(validateUpload("product", "a.zip", new Uint8Array(0)).ok, false);
});
