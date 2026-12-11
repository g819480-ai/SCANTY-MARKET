import { randomUUID } from "node:crypto";
import type * as T from "./types";

/** Thrown when an insert violates a unique index. */
export class DuplicateKeyError extends Error {
  constructor(public readonly fields: string[]) {
    super(`Duplicate key on ${fields.join(",")}`);
    this.name = "DuplicateKeyError";
  }
}

export type Filter = Record<string, unknown>;
export interface Update {
  $set?: Record<string, unknown>;
  $inc?: Record<string, number>;
}
export interface FindOptions {
  sort?: Record<string, 1 | -1>;
  limit?: number;
  skip?: number;
}

/**
 * Minimal collection contract. Filters/updates use the MongoDB subset
 * (equality, $gte/$gt/$lte/$lt/$in/$ne, $set, $inc) so the Mongo adapter can
 * pass them straight through. `updateOne` is a single atomic conditional write
 * and returns whether a document matched — this is the primitive every
 * money-moving path relies on to avoid double spends and double credits.
 */
export interface Collection<D extends T.Doc> {
  insert(doc: D): Promise<D>;
  findById(id: string): Promise<D | null>;
  findOne(filter: Filter): Promise<D | null>;
  find(filter: Filter, opts?: FindOptions): Promise<D[]>;
  count(filter: Filter): Promise<number>;
  updateOne(filter: Filter, update: Update): Promise<boolean>;
  deleteOne(filter: Filter): Promise<boolean>;
}

export interface Store {
  users: Collection<T.User>;
  seller_profiles: Collection<T.SellerProfile>;
  categories: Collection<T.Category>;
  products: Collection<T.Product>;
  orders: Collection<T.Order>;
  order_items: Collection<T.OrderItem>;
  payments: Collection<T.Payment>;
  payment_events: Collection<T.PaymentEvent>;
  wallets: Collection<T.Wallet>;
  wallet_transactions: Collection<T.WalletTransaction>;
  withdrawal_requests: Collection<T.WithdrawalRequest>;
  reviews: Collection<T.Review>;
  review_reports: Collection<T.ReviewReport>;
  wishlists: Collection<T.Wishlist>;
  notifications: Collection<T.Notification>;
  platform_settings: Collection<T.PlatformSettings>;
  audit_logs: Collection<T.AuditLog>;
  auth_tokens: Collection<T.AuthToken>;
}

/** Unique indexes — shared by the memory store (to emulate) and the Mongo adapter (to create). */
export const UNIQUE_INDEXES: Record<keyof Store, string[][]> = {
  users: [["email"]],
  seller_profiles: [["userId"], ["slug"]],
  categories: [["slug"]],
  products: [["slug"]],
  orders: [["reference"]],
  order_items: [["orderId", "productId"]],
  payments: [["reference"]],
  payment_events: [["eventKey"]],
  wallets: [["sellerId"]],
  wallet_transactions: [["idempotencyKey"]],
  withdrawal_requests: [],
  reviews: [["orderItemId"]],
  review_reports: [["reviewId", "reporterId"]],
  wishlists: [["userId", "productId"]],
  notifications: [],
  platform_settings: [["key"]],
  audit_logs: [],
  auth_tokens: [["tokenHash"]],
};

export const newId = () => randomUUID();

// ---------------------------------------------------------------------------
// In-memory implementation (tests and local experiments)
// ---------------------------------------------------------------------------

function matchValue(actual: unknown, expected: unknown): boolean {
  if (expected && typeof expected === "object" && !(expected instanceof Date) && !Array.isArray(expected)) {
    const ops = expected as Record<string, unknown>;
    return Object.entries(ops).every(([op, v]) => {
      const a = actual as number; // Dates compare correctly via valueOf
      switch (op) {
        case "$gte": return a >= (v as number);
        case "$gt": return a > (v as number);
        case "$lte": return a <= (v as number);
        case "$lt": return a < (v as number);
        case "$ne": return actual !== v;
        case "$in": return (v as unknown[]).includes(actual);
        default: throw new Error(`Unsupported operator ${op}`);
      }
    });
  }
  if (expected instanceof Date && actual instanceof Date) return expected.getTime() === actual.getTime();
  return actual === expected;
}

function matches(doc: Record<string, unknown>, filter: Filter): boolean {
  return Object.entries(filter).every(([k, v]) => {
    if (k === "$text") {
      // Emulates a Mongo text index over title + description (every term must appear).
      const hay = `${doc.title ?? ""} ${doc.description ?? ""}`.toLowerCase();
      return String(v).toLowerCase().split(/\s+/).filter(Boolean).every((t) => hay.includes(t));
    }
    return matchValue(doc[k], v);
  });
}

class MemoryCollection<D extends T.Doc> implements Collection<D> {
  private rows: D[] = [];
  constructor(private uniques: string[][]) {}

  async insert(doc: D): Promise<D> {
    for (const fields of this.uniques) {
      if (fields.some((f) => (doc as never)[f] === undefined)) continue; // sparse
      const clash = this.rows.some((r) => fields.every((f) => (r as never)[f] === (doc as never)[f]));
      if (clash) throw new DuplicateKeyError(fields);
    }
    this.rows.push(structuredClone(doc));
    return structuredClone(doc);
  }
  async findById(id: string) {
    const r = this.rows.find((x) => x.id === id);
    return r ? structuredClone(r) : null;
  }
  async findOne(filter: Filter) {
    const r = this.rows.find((x) => matches(x as never, filter));
    return r ? structuredClone(r) : null;
  }
  async find(filter: Filter, opts: FindOptions = {}) {
    let out = this.rows.filter((x) => matches(x as never, filter));
    if (opts.sort) {
      const entries = Object.entries(opts.sort);
      out = [...out].sort((a, b) => {
        for (const [k, dir] of entries) {
          const av = (a as never)[k] as number | Date | string;
          const bv = (b as never)[k] as number | Date | string;
          if (av < bv) return -1 * dir;
          if (av > bv) return 1 * dir;
        }
        return 0;
      });
    }
    const skip = opts.skip ?? 0;
    out = out.slice(skip, opts.limit ? skip + opts.limit : undefined);
    return out.map((r) => structuredClone(r));
  }
  async count(filter: Filter) {
    return this.rows.filter((x) => matches(x as never, filter)).length;
  }
  async updateOne(filter: Filter, update: Update) {
    // Single-threaded JS: this read-check-write is atomic within the process,
    // mirroring the atomicity of a single MongoDB updateOne.
    const r = this.rows.find((x) => matches(x as never, filter));
    if (!r) return false;
    const rec = r as unknown as Record<string, unknown>;
    if (update.$set) Object.assign(rec, update.$set);
    if (update.$inc) for (const [k, v] of Object.entries(update.$inc)) rec[k] = ((rec[k] as number) ?? 0) + v;
    rec.updatedAt = new Date();
    return true;
  }
  async deleteOne(filter: Filter) {
    const i = this.rows.findIndex((x) => matches(x as never, filter));
    if (i < 0) return false;
    this.rows.splice(i, 1);
    return true;
  }
}

export function createMemoryStore(): Store {
  const names = Object.keys(UNIQUE_INDEXES) as (keyof Store)[];
  const store = {} as Record<string, unknown>;
  for (const n of names) store[n] = new MemoryCollection(UNIQUE_INDEXES[n]);
  return store as unknown as Store;
}

export function baseDoc(): T.Doc {
  const now = new Date();
  return { id: newId(), createdAt: now, updatedAt: now };
}
