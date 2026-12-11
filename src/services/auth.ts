import { baseDoc, DuplicateKeyError } from "@/core/store";
import type * as T from "@/core/types";
import {
  generateOpaqueToken, hashOpaqueToken, hashPassword, signToken, validatePasswordStrength, verifyPassword, verifyToken,
} from "@/core/security";
import { Actor, AppError, Ctx, audit, badRequest, conflict, forbidden, notify, notifyAdmins, slugify, str, unauthorized } from "./context";

const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/;
const TOKEN_TTL_MS = 60 * 60 * 1000;

export type PublicUser = Pick<T.User, "id" | "email" | "name" | "phone" | "role" | "emailVerified" | "status">;
export const toPublicUser = (u: T.User): PublicUser => ({
  id: u.id, email: u.email, name: u.name, phone: u.phone, role: u.role, emailVerified: u.emailVerified, status: u.status,
});

async function issueEmailToken(ctx: Ctx, user: T.User, purpose: T.AuthTokenPurpose) {
  const { token, hash } = generateOpaqueToken();
  await ctx.store.auth_tokens.insert({
    ...baseDoc(), userId: user.id, purpose, tokenHash: hash, expiresAt: new Date(ctx.now().getTime() + TOKEN_TTL_MS), used: false,
  });
  const path = purpose === "verify_email" ? "verify-email" : "reset-password";
  const link = `${ctx.config.appUrl}/${path}?token=${token}`;
  const subject = purpose === "verify_email" ? "Verify your SCANTY MARKET email" : "Reset your SCANTY MARKET password";
  await ctx.mailer.send(user.email, subject, `${subject}:\n\n${link}\n\nThis link expires in 1 hour. If you did not request it, ignore this email.`);
}

/** Registration always creates a buyer. Role is never read from client input. */
export async function register(ctx: Ctx, input: { email: unknown; password: unknown; name: unknown; phone?: unknown }) {
  const email = str(input.email, "Email", 3, 320).toLowerCase();
  if (!EMAIL_RE.test(email)) throw badRequest("Enter a valid email address");
  const password = str(input.password, "Password", 1, 128);
  const weak = validatePasswordStrength(password);
  if (weak) throw badRequest(weak);
  const name = str(input.name, "Name", 2, 100);
  const phone = input.phone ? str(input.phone, "Phone", 7, 20) : undefined;
  let user: T.User;
  try {
    user = await ctx.store.users.insert({
      ...baseDoc(), email, name, phone, passwordHash: await hashPassword(password),
      role: "buyer", status: "active", emailVerified: false, tokenVersion: 0,
    });
  } catch (e) {
    if (e instanceof DuplicateKeyError) throw conflict("An account with this email already exists");
    throw e;
  }
  await issueEmailToken(ctx, user, "verify_email");
  return toPublicUser(user);
}

export async function login(ctx: Ctx, input: { email: unknown; password: unknown }) {
  const email = str(input.email, "Email", 3, 320).toLowerCase();
  const password = str(input.password, "Password", 1, 128);
  const user = await ctx.store.users.findOne({ email });
  // Same error for unknown email and wrong password; always run a hash comparison to equalise timing.
  const ok = await verifyPassword(password, user?.passwordHash ?? "scrypt$16384$AAAAAAAAAAAAAAAAAAAAAA==$AAAA");
  if (!user || !ok) throw new AppError(401, "invalid_credentials", "Incorrect email or password");
  if (user.status !== "active") throw forbidden("This account has been suspended");
  const token = signToken(ctx.config.sessionSecret, { uid: user.id, tv: user.tokenVersion }, ctx.config.sessionTtlSeconds, ctx.now().getTime());
  return { token, user: toPublicUser(user) };
}

/** Resolve a session token to a live user. Role/status are always re-read from the database. */
export async function authenticate(ctx: Ctx, token: string | undefined): Promise<{ actor: Actor; user: T.User } | null> {
  if (!token) return null;
  const claims = verifyToken<{ uid: string; tv: number }>(ctx.config.sessionSecret, token, ctx.now().getTime());
  if (!claims) return null;
  const user = await ctx.store.users.findById(claims.uid);
  if (!user || user.status !== "active" || user.tokenVersion !== claims.tv) return null;
  return { actor: { userId: user.id, role: user.role }, user };
}

export async function requireActor(ctx: Ctx, token: string | undefined): Promise<{ actor: Actor; user: T.User }> {
  const a = await authenticate(ctx, token);
  if (!a) throw unauthorized();
  return a;
}

async function consumeToken(ctx: Ctx, raw: string, purpose: T.AuthTokenPurpose): Promise<T.AuthToken> {
  const rec = await ctx.store.auth_tokens.findOne({ tokenHash: hashOpaqueToken(raw), purpose });
  if (!rec || rec.used || rec.expiresAt.getTime() < ctx.now().getTime()) throw badRequest("This link is invalid or has expired");
  // atomic single-use claim
  const claimed = await ctx.store.auth_tokens.updateOne({ id: rec.id, used: false }, { $set: { used: true, usedAt: ctx.now() } });
  if (!claimed) throw badRequest("This link is invalid or has expired");
  return rec;
}

export async function verifyEmail(ctx: Ctx, token: unknown) {
  const rec = await consumeToken(ctx, str(token, "Token", 10, 200), "verify_email");
  await ctx.store.users.updateOne({ id: rec.userId }, { $set: { emailVerified: true } });
}

export async function resendVerification(ctx: Ctx, userId: string) {
  const user = await ctx.store.users.findById(userId);
  if (user && !user.emailVerified) await issueEmailToken(ctx, user, "verify_email");
}

/** Always succeeds from the caller's view so emails cannot be enumerated. */
export async function requestPasswordReset(ctx: Ctx, email: unknown) {
  const e = str(email, "Email", 3, 320).toLowerCase();
  const user = await ctx.store.users.findOne({ email: e });
  if (user && user.status === "active") await issueEmailToken(ctx, user, "reset_password");
}

export async function resetPassword(ctx: Ctx, token: unknown, newPassword: unknown) {
  const pw = str(newPassword, "Password", 1, 128);
  const weak = validatePasswordStrength(pw);
  if (weak) throw badRequest(weak);
  const rec = await consumeToken(ctx, str(token, "Token", 10, 200), "reset_password");
  const user = await ctx.store.users.findById(rec.userId);
  if (!user) throw badRequest("This link is invalid or has expired");
  // bumping tokenVersion signs the user out everywhere
  await ctx.store.users.updateOne({ id: user.id }, { $set: { passwordHash: await hashPassword(pw) }, $inc: { tokenVersion: 1 } });
  await audit(ctx, user.id, "auth.password_reset", { type: "user", id: user.id });
}

export async function changePassword(ctx: Ctx, actor: Actor, current: unknown, next: unknown) {
  const user = await ctx.store.users.findById(actor.userId);
  if (!user || !(await verifyPassword(str(current, "Current password", 1, 128), user.passwordHash)))
    throw new AppError(400, "invalid_credentials", "Current password is incorrect");
  const pw = str(next, "New password", 1, 128);
  const weak = validatePasswordStrength(pw);
  if (weak) throw badRequest(weak);
  await ctx.store.users.updateOne({ id: user.id }, { $set: { passwordHash: await hashPassword(pw) }, $inc: { tokenVersion: 1 } });
}

export async function updateProfile(ctx: Ctx, actor: Actor, input: { name?: unknown; phone?: unknown }) {
  const set: Record<string, unknown> = {};
  if (input.name !== undefined) set.name = str(input.name, "Name", 2, 100);
  if (input.phone !== undefined) set.phone = str(input.phone, "Phone", 7, 20);
  await ctx.store.users.updateOne({ id: actor.userId }, { $set: set });
  return toPublicUser((await ctx.store.users.findById(actor.userId))!);
}

// ---------------------------------------------------------------- seller apply

export async function applyAsSeller(
  ctx: Ctx,
  actor: Actor,
  input: { storeName: unknown; description: unknown; phone: unknown; idType: unknown; idNumber: unknown; profileImageKey?: string },
) {
  if (actor.role === "admin") throw badRequest("Admin accounts cannot apply as sellers");
  const storeName = str(input.storeName, "Store name", 3, 60);
  const description = str(input.description, "Store description", 20, 1000);
  const phone = str(input.phone, "Phone number", 7, 20);
  const idType = str(input.idType, "ID type", 2, 40);
  const idNumber = str(input.idNumber, "ID number", 5, 40);
  let slug = slugify(storeName);
  if (await ctx.store.seller_profiles.findOne({ slug })) slug = `${slug}-${Math.random().toString(36).slice(2, 6)}`;
  let profile: T.SellerProfile;
  try {
    profile = await ctx.store.seller_profiles.insert({
      ...baseDoc(), userId: actor.userId, storeName, slug, description,
      profileImageKey: input.profileImageKey,
      // Only the last 4 characters are kept; the full ID number is never stored.
      verification: { idType, idNumberLast4: idNumber.slice(-4) },
      status: "pending", ratingAvg: 0, ratingCount: 0, payoutAccounts: [],
    });
  } catch (e) {
    if (e instanceof DuplicateKeyError) throw conflict("You have already applied as a seller");
    throw e;
  }
  await ctx.store.users.updateOne({ id: actor.userId }, { $set: { phone } });
  await notifyAdmins(ctx, "seller_application", "New seller application", `${storeName} has applied to sell on SCANTY MARKET.`, "/admin/sellers");
  return profile;
}

export async function reviewSeller(ctx: Ctx, actor: Actor, sellerId: string, decision: "approve" | "reject" | "suspend" | "reactivate") {
  if (actor.role !== "admin") throw forbidden();
  const profile = await ctx.store.seller_profiles.findById(sellerId);
  if (!profile) throw new AppError(404, "not_found", "Seller not found");
  const map = { approve: "approved", reject: "rejected", suspend: "suspended", reactivate: "approved" } as const;
  const status = map[decision];
  await ctx.store.seller_profiles.updateOne({ id: sellerId }, { $set: { status } });
  if (status === "approved") {
    await ctx.store.users.updateOne({ id: profile.userId }, { $set: { role: "seller" } });
    // wallet is created on approval; the unique index makes this safe to repeat
    try {
      await ctx.store.wallets.insert({
        ...baseDoc(), sellerId, availableMinor: 0, pendingMinor: 0, lifetimeEarningsMinor: 0, withdrawnMinor: 0, commissionDeductedMinor: 0,
      });
    } catch { /* already exists */ }
    await notify(ctx, profile.userId, "seller_approved", "Your store is approved", "You can now publish products.", "/seller");
  } else if (status === "rejected") {
    await notify(ctx, profile.userId, "seller_rejected", "Seller application not approved", "Your application was not approved. Contact support for details.");
  } else if (status === "suspended") {
    await notify(ctx, profile.userId, "account_update", "Your store was suspended", "You cannot publish new products while suspended.");
  }
  await audit(ctx, actor.userId, `seller.${decision}`, { type: "seller_profile", id: sellerId });
}

export async function setUserStatus(ctx: Ctx, actor: Actor, userId: string, status: T.AccountStatus) {
  if (actor.role !== "admin") throw forbidden();
  if (userId === actor.userId) throw badRequest("You cannot change your own status");
  const ok = await ctx.store.users.updateOne({ id: userId }, { $set: { status }, $inc: { tokenVersion: 1 } });
  if (!ok) throw new AppError(404, "not_found", "User not found");
  await audit(ctx, actor.userId, `user.${status === "active" ? "reactivate" : "suspend"}`, { type: "user", id: userId });
}

export async function addPayoutAccount(
  ctx: Ctx, actor: Actor,
  input: { kind: unknown; provider: unknown; accountName: unknown; accountNumber: unknown },
) {
  const seller = await ctx.store.seller_profiles.findOne({ userId: actor.userId });
  if (!seller) throw forbidden("You do not have a seller account");
  const kind = input.kind === "bank" ? "bank" : input.kind === "mobile_money" ? "mobile_money" : null;
  if (!kind) throw badRequest("Invalid account type");
  const acct: T.PayoutAccount = {
    id: crypto.randomUUID(), kind,
    provider: str(input.provider, "Provider", 2, 60),
    accountName: str(input.accountName, "Account name", 2, 100),
    accountNumber: str(input.accountNumber, "Account number", 5, 30),
    approved: false, // an admin must approve before any payout is sent to it
  };
  await ctx.store.seller_profiles.updateOne({ id: seller.id }, { $set: { payoutAccounts: [...seller.payoutAccounts, acct] } });
  await notifyAdmins(ctx, "payout_account", "Payout account to review", `${seller.storeName} added a payout account.`, "/admin/sellers");
  return acct;
}

export async function approvePayoutAccount(ctx: Ctx, actor: Actor, sellerId: string, accountId: string) {
  if (actor.role !== "admin") throw forbidden();
  const seller = await ctx.store.seller_profiles.findById(sellerId);
  if (!seller) throw new AppError(404, "not_found", "Seller not found");
  const accounts = seller.payoutAccounts.map((a) => (a.id === accountId ? { ...a, approved: true } : a));
  await ctx.store.seller_profiles.updateOne({ id: sellerId }, { $set: { payoutAccounts: accounts } });
  await audit(ctx, actor.userId, "payout_account.approve", { type: "seller_profile", id: sellerId }, { accountId });
}
