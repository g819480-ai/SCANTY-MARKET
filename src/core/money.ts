/** Money helpers. All amounts are integer minor units (pesewas). Never use floats for money. */

export const BPS_DENOMINATOR = 10_000;

export function assertMinor(n: number, label = "amount"): void {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`${label} must be a non-negative integer of minor units`);
}

/** Convert a user-entered GHS string ("12.50") to pesewas without float error. */
export function parseGhs(input: string): number {
  const m = /^\s*(\d{1,9})(?:\.(\d{1,2}))?\s*$/.exec(input);
  if (!m) throw new Error("Invalid amount");
  return Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0") || "0");
}

export function formatGhs(minor: number): string {
  const sign = minor < 0 ? "-" : "";
  const abs = Math.abs(minor);
  const whole = Math.floor(abs / 100).toLocaleString("en-GH");
  return `${sign}GHS ${whole}.${String(abs % 100).padStart(2, "0")}`;
}

export interface CommissionSplit {
  commissionBps: number;
  commissionMinor: number;
  sellerEarningsMinor: number;
}

/**
 * Split a sale into platform commission and seller earnings.
 * Commission is rounded to the nearest pesewa (half up) and the seller gets the exact remainder,
 * so commission + earnings always equals the price. Platform-owned sales (sellerId null) pay no commission.
 */
export function splitSale(priceMinor: number, bps: number, platformOwned: boolean): CommissionSplit {
  assertMinor(priceMinor, "price");
  if (platformOwned) return { commissionBps: 0, commissionMinor: 0, sellerEarningsMinor: 0 };
  if (!Number.isInteger(bps) || bps < 0 || bps > BPS_DENOMINATOR) throw new Error("Invalid commission rate");
  const commissionMinor = Math.floor((priceMinor * bps + BPS_DENOMINATOR / 2) / BPS_DENOMINATOR);
  return { commissionBps: bps, commissionMinor, sellerEarningsMinor: priceMinor - commissionMinor };
}

/** Rate precedence: seller override > category override > global default. */
export function resolveCommissionBps(opts: {
  sellerBps?: number;
  categoryBps?: number;
  globalBps: number;
}): number {
  return opts.sellerBps ?? opts.categoryBps ?? opts.globalBps;
}
