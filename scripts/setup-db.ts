import { getMongo, createMongoStore, setupDatabase } from "../src/server/mongo";
import { seedDefaultCategories } from "../src/services/products";
import { getSettings } from "../src/services/settings";
import type { Ctx } from "../src/services/context";

// Creates collections, validators and indexes, default categories and platform settings. Safe to re-run.
const { db, client } = await getMongo();
const log = await setupDatabase(db);
log.forEach((l) => console.log("  ✓", l));
const partial = { store: createMongoStore(db), now: () => new Date() } as unknown as Ctx;
await seedDefaultCategories(partial);
await getSettings(partial);
console.log(`Done: ${log.length} indexes ensured, categories and settings seeded.`);
await client.close();
