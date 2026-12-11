import { baseDoc } from "../src/core/store";
import { hashPassword, validatePasswordStrength } from "../src/core/security";
import { getMongo, createMongoStore } from "../src/server/mongo";

// Creates the platform owner account from ADMIN_EMAIL / ADMIN_PASSWORD. This is the ONLY way an admin is created.
const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
const password = process.env.ADMIN_PASSWORD;
if (!email || !password) throw new Error("Set ADMIN_EMAIL and ADMIN_PASSWORD");
const weak = validatePasswordStrength(password);
if (weak) throw new Error(weak);

const { db, client } = await getMongo();
const store = createMongoStore(db);
const existing = await store.users.findOne({ email });
if (existing) {
  await store.users.updateOne({ id: existing.id }, { $set: { role: "admin", status: "active", emailVerified: true } });
  console.log(`Promoted existing user ${email} to admin`);
} else {
  await store.users.insert({ ...baseDoc(), email, name: "SCANTY MARKET", passwordHash: await hashPassword(password), role: "admin", status: "active", emailVerified: true, tokenVersion: 0 });
  console.log(`Created admin ${email}`);
}
await client.close();
