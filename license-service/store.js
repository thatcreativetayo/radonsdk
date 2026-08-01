/**
 * Pluggable license store.
 *
 * Defaults to SQLite (better-sqlite3) for a single-file, concurrent-safe store.
 * Falls back to a flat-JSON store if better-sqlite3 isn't available (e.g. no
 * native build toolchain) or when `RADON_LICENSE_STORE=json` is set — handy for
 * tiny deployments and local development.
 *
 * Both stores expose the same tiny surface: `get(key)`, `activate(key, iid, now)`,
 * `insert(record)`, `has(key)`.
 *
 * Domain lock: a key binds to the first `instanceId` that verifies it; later
 * verifies from a different instance are rejected. A short, human-readable key
 * stays useless on someone else's deployment.
 */

import { readFileSync, writeFileSync, existsSync } from "node:fs";

// ─── SQLite store ───────────────────────────────────────────────────────────
async function sqliteStore(path) {
  const { default: Database } = await import("better-sqlite3");
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS licenses (
      key            TEXT PRIMARY KEY,
      plan           TEXT NOT NULL DEFAULT 'pro',
      status         TEXT NOT NULL DEFAULT 'active',
      instance_id    TEXT,
      activated_at   INTEGER,
      created_at     INTEGER NOT NULL,
      max_instances  INTEGER NOT NULL DEFAULT 1,
      notes          TEXT
    );
  `);
  return {
    kind: "sqlite",
    get: (key) => db.prepare("SELECT * FROM licenses WHERE key = ?").get(key),
    has: (key) => !!db.prepare("SELECT 1 FROM licenses WHERE key = ?").get(key),
    insert: (r) =>
      db
        .prepare(
          "INSERT INTO licenses (key, plan, status, created_at) VALUES (?, ?, 'active', ?)",
        )
        .run(r.key, r.plan, r.created_at),
    activate: (key, iid, now) =>
      db
        .prepare("UPDATE licenses SET instance_id = ?, activated_at = ? WHERE key = ?")
        .run(iid, now, key),
  };
}

// ─── Flat-JSON store (no native deps) ───────────────────────────────────────
function jsonStore(path) {
  const load = () => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {});
  const save = (data) => writeFileSync(path, JSON.stringify(data, null, 2));
  let data = load();
  return {
    kind: "json",
    get: (key) => data[key] ?? undefined,
    has: (key) => key in data,
    insert: (r) => {
      data[r.key] = {
        key: r.key,
        plan: r.plan,
        status: "active",
        instance_id: null,
        activated_at: null,
        created_at: r.created_at,
      };
      save(data);
    },
    activate: (key, iid, now) => {
      if (data[key]) {
        data[key].instance_id = iid;
        data[key].activated_at = now;
        save(data);
      }
    },
  };
}

/** In-memory store, for tests. */
export function memoryStore() {
  const data = {};
  return {
    kind: "memory",
    get: (key) => data[key],
    has: (key) => key in data,
    insert: (r) => {
      data[r.key] = {
        key: r.key,
        plan: r.plan,
        status: "active",
        instance_id: null,
        activated_at: null,
        created_at: r.created_at,
      };
    },
    activate: (key, iid, now) => {
      if (data[key]) {
        data[key].instance_id = iid;
        data[key].activated_at = now;
      }
    },
  };
}

/** Open the configured store. Prefers SQLite; falls back to JSON. */
export async function openStore(
  path = process.env.RADON_LICENSE_DB || "licenses.db",
) {
  const mode = process.env.RADON_LICENSE_STORE;
  if (mode === "json") return jsonStore(jsonPath(path));
  if (mode === "sqlite") return sqliteStore(path);
  try {
    return await sqliteStore(path);
  } catch {
    // Native module unavailable — degrade gracefully to JSON.
    // eslint-disable-next-line no-console
    console.warn(
      "better-sqlite3 unavailable; using JSON store. Set RADON_LICENSE_STORE=sqlite to require SQLite.",
    );
    return jsonStore(jsonPath(path));
  }
}

function jsonPath(path) {
  return path.endsWith(".json") ? path : path.replace(/\.db$/, "") + ".json";
}

/**
 * Verify a key against a store, applying the domain lock. Pure function of the
 * store — never throws for a "not valid" outcome.
 */
export function verifyKey(store, key, instanceId, now = Date.now()) {
  if (!key || typeof key !== "string") return { valid: false, reason: "missing_key" };
  const row = store.get(key.trim());
  if (!row) return { valid: false, reason: "unknown_key" };
  if (row.status !== "active") return { valid: false, reason: "revoked" };

  const iid = (instanceId || "").trim();
  if (!row.instance_id) {
    if (!iid) return { valid: false, reason: "missing_instance_id" };
    store.activate(row.key, iid, now);
    return { valid: true, plan: row.plan, firstActivation: true };
  }
  if (row.instance_id !== iid) return { valid: false, reason: "instance_mismatch" };
  return { valid: true, plan: row.plan };
}
