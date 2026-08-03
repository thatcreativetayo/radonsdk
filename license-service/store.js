/**
 * Pluggable license store.
 *
 * Production: MongoDB (the datastore this service is deployed against). The
 * driver is the `mongodb` package, and there is no heavy ORM — just a
 * `license_keys` collection:
 *
 *   { key: string (unique), email: string, createdAt: Date, revoked: boolean }
 *
 * For local dev / tests without a live cluster, an in-memory store with the
 * same surface is provided. `openStore()` picks based on env:
 *   MONGODB_URI            → MongoDB (e.g. an Atlas free tier)
 *   RADON_LICENSE_STORE=memory → in-memory
 */

import { randomUUID } from "node:crypto";
import { MongoClient } from "mongodb";

const COLLECTION = "license_keys";

export async function mongoStore(uri) {
  const client = new MongoClient(uri, {
    serverSelectionTimeoutMS: 5000,
  });
  await client.connect();
  const db = client.db(); // database from the connection string
  const col = db.collection(COLLECTION);
  await col.createIndex({ key: 1 }, { unique: true });

  return {
    kind: "mongo",
    client, // keep a reference so server.js can close it
    async get(key) {
      const doc = await col.findOne({ key });
      return doc
        ? {
            key: doc.key,
            email: doc.email,
            createdAt: doc.createdAt,
            revoked: doc.revoked,
          }
        : undefined;
    },
    async insert(record) {
      await col.insertOne({
        key: record.key,
        email: record.email,
        createdAt: record.createdAt ?? new Date(),
        revoked: false,
      });
    },
    async revoke(key) {
      await col.updateOne({ key }, { $set: { revoked: true } });
    },
    async close() {
      await client.close();
    },
  };
}

/** In-memory store with the same surface — for tests and local dev without Mongo. */
export async function memoryStore() {
  const data = new Map();
  return {
    kind: "memory",
    async get(key) {
      const row = data.get(key);
      return row ? { ...row } : undefined;
    },
    async insert(record) {
      data.set(record.key, {
        key: record.key,
        email: record.email,
        createdAt: record.createdAt ?? new Date(),
        revoked: false,
      });
    },
    async revoke(key) {
      const row = data.get(key);
      if (row) row.revoked = true;
    },
    async close() {},
  };
}

/** Open the store based on env. Defaults to memory when no MONGODB_URI is set. */
export async function openStore() {
  const uri = process.env.MONGODB_URI;
  if (uri) {
    try {
      return await mongoStore(uri);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(
        "Failed to connect to MongoDB. Set a valid MONGODB_URI, or set RADON_LICENSE_STORE=memory for local dev.",
        err,
      );
      throw err;
    }
  }
  if (process.env.RADON_LICENSE_STORE === "mongo") {
    throw new Error("RADON_LICENSE_STORE=mongo requires MONGODB_URI.");
  }
  // eslint-disable-next-line no-console
  console.warn("MONGODB_URI not set — using in-memory store (data lost on restart).");
  return memoryStore();
}

/**
 * Verify a key. Pure function of the store — never throws for a "not valid"
 * outcome. Returns `{ valid, email? }` matching the SDK's expectation.
 */
export async function verifyKey(store, key) {
  if (!key || typeof key !== "string") return { valid: false };
  const row = await store.get(key.trim());
  if (!row) return { valid: false };
  if (row.revoked) return { valid: false };
  return { valid: true, email: row.email };
}

/** Generate a fresh key (human-scannable prefix, unique per spec). */
export function generateKey() {
  // radon_ + uuid — the prefix is for support/debugging; the uuid is the entropy.
  return `radon_${randomUUID()}`;
}
