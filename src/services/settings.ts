import { baseDoc } from "@/core/store";
import type * as T from "@/core/types";
import { Actor, Ctx, audit, badRequest, requireAdmin } from "./context";

export const DEFAULT_COMMISSION_BPS = 1000; // 10%

export async function getSettings(ctx: Ctx): Promise<T.PlatformSettings> {
  const existing = await ctx.store.platform_settings.findOne({ key: "global" });
  if (existing) return existing;
  try {
    return await ctx.store.platform_settings.insert({
      ...baseDoc(),
      key: "global",
      commissionBps: DEFAULT_COMMISSION_BPS,
      currency: "GHS",
      earningsHoldDays: 7,
      minWithdrawalMinor: 2000, // GHS 20
      banners: [],
    });
  } catch {
    // concurrent first-request race: the other insert won
    return (await ctx.store.platform_settings.findOne({ key: "global" }))!;
  }
}

export async function updateSettings(
  ctx: Ctx,
  actor: Actor,
  patch: Partial<Pick<T.PlatformSettings, "commissionBps" | "earningsHoldDays" | "minWithdrawalMinor" | "banners">>,
) {
  requireAdmin(actor);
  const set: Record<string, unknown> = {};
  if (patch.commissionBps !== undefined) {
    if (!Number.isInteger(patch.commissionBps) || patch.commissionBps < 0 || patch.commissionBps > 5000)
      throw badRequest("Commission must be between 0% and 50%");
    set.commissionBps = patch.commissionBps;
  }
  if (patch.earningsHoldDays !== undefined) {
    if (!Number.isInteger(patch.earningsHoldDays) || patch.earningsHoldDays < 0 || patch.earningsHoldDays > 60)
      throw badRequest("Hold days must be 0-60");
    set.earningsHoldDays = patch.earningsHoldDays;
  }
  if (patch.minWithdrawalMinor !== undefined) {
    if (!Number.isInteger(patch.minWithdrawalMinor) || patch.minWithdrawalMinor < 0) throw badRequest("Invalid minimum");
    set.minWithdrawalMinor = patch.minWithdrawalMinor;
  }
  if (patch.banners !== undefined) set.banners = patch.banners;
  await getSettings(ctx);
  await ctx.store.platform_settings.updateOne({ key: "global" }, { $set: set });
  await audit(ctx, actor.userId, "settings.update", { type: "platform_settings", id: "global" }, set);
  return getSettings(ctx);
}
