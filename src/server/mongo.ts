import { MongoClient, type Db, type Collection as MongoCol } from "mongodb";
import { DuplicateKeyError, UNIQUE_INDEXES, type Collection, type Filter, type FindOptions, type Store, type Update } from "@/core/store";
import type * as T from "@/core/types";

type Raw = Record<string, unknown>;

/** Map our `id` to Mongo `_id` and refuse undefined filter values (which could silently widen a query). */
function mapFilter(filter: Filter): Raw {
  const out: Raw = {};
  for (const [k, v] of Object.entries(filter)) {
    if (v === undefined) throw new Error(`Filter value for "${k}" is undefined`);
    out[k === "id" ? "_id" : k] = v;
  }
  return out;
}
const fromDoc = <D>(raw: Raw | null): D | null => {
  if (!raw) return null;
  const { _id, ...rest } = raw;
  return { id: _id, ...rest } as D;
};

class MongoCollection<D extends T.Doc> implements Collection<D> {
  constructor(private col: MongoCol<Raw>) {}

  async insert(doc: D): Promise<D> {
    const { id, ...rest } = doc as unknown as Raw;
    try {
      await this.col.insertOne({ _id: id as never, ...rest });
    } catch (e) {
      if ((e as { code?: number }).code === 11000) {
        const keys = Object.keys((e as { keyPattern?: Raw }).keyPattern ?? {});
        throw new DuplicateKeyError(keys);
      }
      throw e;
    }
    return doc;
  }
  async findById(id: string) {
    return fromDoc<D>(await this.col.findOne({ _id: id as never }));
  }
  async findOne(filter: Filter) {
    return fromDoc<D>(await this.col.findOne(mapFilter(filter)));
  }
  async find(filter: Filter, opts: FindOptions = {}) {
    let cur = this.col.find(mapFilter(filter));
    if (opts.sort) cur = cur.sort(opts.sort);
    if (opts.skip) cur = cur.skip(opts.skip);
    if (opts.limit) cur = cur.limit(opts.limit);
    return (await cur.toArray()).map((r) => fromDoc<D>(r)!);
  }
  async count(filter: Filter) {
    return this.col.countDocuments(mapFilter(filter));
  }
  async updateOne(filter: Filter, update: Update) {
    // A single updateOne with a filter is atomic in MongoDB; matchedCount tells us whether the condition held.
    const res = await this.col.updateOne(mapFilter(filter), {
      ...(update.$inc ? { $inc: update.$inc } : {}),
      $set: { ...(update.$set ?? {}), updatedAt: new Date() },
    });
    return res.matchedCount > 0;
  }
  async deleteOne(filter: Filter) {
    return (await this.col.deleteOne(mapFilter(filter))).deletedCount > 0;
  }
}

declare global {
  // eslint-disable-next-line no-var
  var __scantyMongo: Promise<{ client: MongoClient; db: Db }> | undefined;
}

export function getMongo() {
  if (!globalThis.__scantyMongo) {
    const uri = process.env.MONGODB_URI;
    if (!uri) throw new Error("MONGODB_URI is not set");
    const client = new MongoClient(uri, { maxPoolSize: 10, serverSelectionTimeoutMS: 8000 });
    globalThis.__scantyMongo = client.connect().then(() => ({ client, db: client.db(process.env.MONGODB_DB || "scanty_market") }));
  }
  return globalThis.__scantyMongo;
}

export function createMongoStore(db: Db): Store {
  const names = Object.keys(UNIQUE_INDEXES) as (keyof Store)[];
  const store: Record<string, unknown> = {};
  for (const n of names) store[n] = new MongoCollection(db.collection(n));
  return store as unknown as Store;
}

// ------------------------------------------------------------------ setup
const nonNegInt = { bsonType: ["int", "long", "double"], minimum: 0 };

/** Server-side schema validation: a last line of defence (e.g. a wallet balance can never be stored negative). */
const VALIDATORS: Partial<Record<keyof Store, Raw>> = {
  users: { bsonType: "object", required: ["email", "passwordHash", "role", "status"], properties: { role: { enum: ["buyer", "seller", "admin"] }, status: { enum: ["active", "suspended"] } } },
  products: { bsonType: "object", required: ["title", "priceMinor", "status", "fileKey"], properties: { priceMinor: nonNegInt, status: { enum: ["draft", "pending", "approved", "rejected", "removed"] } } },
  orders: { bsonType: "object", required: ["reference", "buyerId", "totalMinor", "status"], properties: { totalMinor: nonNegInt, status: { enum: ["pending", "paid", "failed", "refunded"] } } },
  wallets: { bsonType: "object", required: ["sellerId"], properties: { availableMinor: nonNegInt, pendingMinor: nonNegInt, withdrawnMinor: nonNegInt } },
  wallet_transactions: { bsonType: "object", required: ["sellerId", "type", "amountMinor", "idempotencyKey"], properties: { amountMinor: nonNegInt } },
  withdrawal_requests: { bsonType: "object", required: ["sellerId", "amountMinor", "status"], properties: { amountMinor: { bsonType: ["int", "long", "double"], minimum: 1 }, status: { enum: ["pending", "approved", "rejected", "paid"] } } },
  reviews: { bsonType: "object", required: ["productId", "buyerId", "orderItemId", "rating"], properties: { rating: { bsonType: ["int", "long", "double"], minimum: 1, maximum: 5 } } },
};

const SECONDARY_INDEXES: Partial<Record<keyof Store, { key: Raw; options?: Raw }[]>> = {
  users: [{ key: { role: 1 } }],
  seller_profiles: [{ key: { status: 1, ratingCount: -1 } }],
  categories: [{ key: { sortOrder: 1 } }],
  products: [
    { key: { title: "text", description: "text" }, options: { name: "products_text", weights: { title: 5, description: 1 } } },
    { key: { status: 1, categoryId: 1, createdAt: -1 } },
    { key: { status: 1, salesCount: -1 } },
    { key: { status: 1, priceMinor: 1 } },
    { key: { sellerId: 1, status: 1, createdAt: -1 } },
    { key: { featured: 1, status: 1 } },
  ],
  orders: [{ key: { buyerId: 1, createdAt: -1 } }, { key: { status: 1, createdAt: -1 } }],
  order_items: [{ key: { orderId: 1 } }, { key: { sellerId: 1, createdAt: -1 } }, { key: { buyerId: 1, productId: 1 } }],
  payments: [{ key: { orderId: 1 } }, { key: { status: 1, createdAt: -1 } }],
  wallet_transactions: [{ key: { sellerId: 1, createdAt: -1 } }, { key: { type: 1, status: 1, availableAt: 1 } }],
  withdrawal_requests: [{ key: { status: 1, createdAt: -1 } }, { key: { sellerId: 1, createdAt: -1 } }],
  reviews: [{ key: { productId: 1, status: 1, createdAt: -1 } }],
  wishlists: [{ key: { userId: 1, createdAt: -1 } }],
  notifications: [{ key: { userId: 1, read: 1, createdAt: -1 } }],
  audit_logs: [{ key: { createdAt: -1 } }, { key: { actorId: 1, createdAt: -1 } }],
  auth_tokens: [{ key: { expiresAt: 1 }, options: { expireAfterSeconds: 86_400 } }], // expired tokens are purged automatically
};

/** Idempotent: safe to run on every deploy. */
export async function setupDatabase(db: Db): Promise<string[]> {
  const log: string[] = [];
  const existing = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
  for (const name of Object.keys(UNIQUE_INDEXES) as (keyof Store)[]) {
    const validator = VALIDATORS[name];
    if (!existing.has(name)) await db.createCollection(name, validator ? { validator: { $jsonSchema: validator }, validationLevel: "moderate", validationAction: "error" } : {});
    else if (validator) await db.command({ collMod: name, validator: { $jsonSchema: validator }, validationLevel: "moderate", validationAction: "error" });
    const col = db.collection(name);
    for (const fields of UNIQUE_INDEXES[name]) {
      const key = Object.fromEntries(fields.map((f) => [f, 1]));
      await col.createIndex(key, { unique: true, name: `uniq_${fields.join("_")}` });
      log.push(`${name}: unique(${fields.join(", ")})`);
    }
    for (const idx of SECONDARY_INDEXES[name] ?? []) {
      await col.createIndex(idx.key as never, idx.options as never);
      log.push(`${name}: index ${JSON.stringify(idx.key)}`);
    }
  }
  return log;
}
