import test from "node:test";
import assert from "node:assert/strict";
import { PASSWORD, expectStatus, makeCtx, makeAdmin } from "./helpers";
import * as auth from "@/services/auth";
import { verifyPassword } from "@/core/security";

test("registration creates a buyer, hashes the password, and emails a verification link", async () => {
  const ctx = makeCtx();
  const u = await auth.register(ctx, { email: "Ama@Example.com", password: PASSWORD, name: "Ama Mensah" });
  assert.equal(u.role, "buyer");
  assert.equal(u.email, "ama@example.com");
  const row = (await ctx.store.users.findById(u.id))!;
  assert.notEqual(row.passwordHash, PASSWORD);
  assert.ok(await verifyPassword(PASSWORD, row.passwordHash));
  assert.equal(ctx.mailer.sent.length, 1);
  assert.match(ctx.mailer.sent[0].text, /verify-email\?token=/);
});

test("registration ignores any client-supplied role and rejects weak passwords and duplicates", async () => {
  const ctx = makeCtx();
  const u = await auth.register(ctx, { email: "a@b.com", password: PASSWORD, name: "Abena", role: "admin", isAdmin: true } as never);
  assert.equal(u.role, "buyer");
  await expectStatus(auth.register(ctx, { email: "x@y.com", password: "short", name: "Xx" }), 400);
  await expectStatus(auth.register(ctx, { email: "a@b.com", password: PASSWORD, name: "Abena" }), 409);
});

test("login succeeds with the right password and fails identically for wrong password / unknown email", async () => {
  const ctx = makeCtx();
  await auth.register(ctx, { email: "k@k.com", password: PASSWORD, name: "Kojo" });
  const { token, user } = await auth.login(ctx, { email: "k@k.com", password: PASSWORD });
  assert.equal((await auth.authenticate(ctx, token))?.actor.userId, user.id);
  const wrong = await auth.login(ctx, { email: "k@k.com", password: "nope-nope-123" }).catch((e) => e);
  const unknown = await auth.login(ctx, { email: "nobody@k.com", password: PASSWORD }).catch((e) => e);
  assert.equal(wrong.status, 401);
  assert.equal(wrong.message, unknown.message);
});

test("session role comes from the database, not the token; suspension and expiry revoke access", async () => {
  const ctx = makeCtx();
  const admin = await makeAdmin(ctx);
  const u = await auth.register(ctx, { email: "s@s.com", password: PASSWORD, name: "Sam" });
  const { token } = await auth.login(ctx, { email: "s@s.com", password: PASSWORD });
  assert.equal((await auth.authenticate(ctx, token))!.actor.role, "buyer");
  assert.equal(await auth.authenticate(ctx, token + "x"), null); // tampered
  await auth.setUserStatus(ctx, admin, u.id, "suspended");
  assert.equal(await auth.authenticate(ctx, token), null);
  await expectStatus(auth.login(ctx, { email: "s@s.com", password: PASSWORD }), 403);
  await auth.setUserStatus(ctx, admin, u.id, "active");
  const fresh = await auth.login(ctx, { email: "s@s.com", password: PASSWORD });
  ctx.clock.t += 2 * 3600 * 1000;
  assert.equal(await auth.authenticate(ctx, fresh.token), null); // expired
});

test("email verification token works once", async () => {
  const ctx = makeCtx();
  const u = await auth.register(ctx, { email: "v@v.com", password: PASSWORD, name: "Vee" });
  const token = /token=(\S+)/.exec(ctx.mailer.sent[0].text)![1];
  await auth.verifyEmail(ctx, token);
  assert.equal((await ctx.store.users.findById(u.id))!.emailVerified, true);
  await expectStatus(auth.verifyEmail(ctx, token), 400);
});

test("password reset: no account enumeration, single-use, expires, and signs out existing sessions", async () => {
  const ctx = makeCtx();
  await auth.register(ctx, { email: "r@r.com", password: PASSWORD, name: "Rita" });
  const { token: session } = await auth.login(ctx, { email: "r@r.com", password: PASSWORD });
  const before = ctx.mailer.sent.length;
  await auth.requestPasswordReset(ctx, "ghost@r.com"); // unknown: succeeds silently, sends nothing
  assert.equal(ctx.mailer.sent.length, before);
  await auth.requestPasswordReset(ctx, "r@r.com");
  const reset = /token=(\S+)/.exec(ctx.mailer.sent.at(-1)!.text)![1];
  await auth.resetPassword(ctx, reset, "brand-new-pass-9");
  await expectStatus(auth.resetPassword(ctx, reset, "another-pass-99"), 400);
  assert.equal(await auth.authenticate(ctx, session), null);
  await auth.login(ctx, { email: "r@r.com", password: "brand-new-pass-9" });

  await auth.requestPasswordReset(ctx, "r@r.com");
  const late = /token=(\S+)/.exec(ctx.mailer.sent.at(-1)!.text)![1];
  ctx.clock.t += 2 * 3600 * 1000;
  await expectStatus(auth.resetPassword(ctx, late, "yet-another-pass-1"), 400);
});
