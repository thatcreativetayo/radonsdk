import { randomBytes } from "node:crypto";
import { openStore } from "./store.js";

/**
 * Generate and store a new Radon Pro license key.
 *
 * Keys are human-readable: `RDN-XXXX-XXXX-XXXX` using an unambiguous alphabet.
 * They carry no secret material themselves — validity lives in the database —
 * which is what lets the service revoke or domain-lock them centrally.
 *
 * Usage:
 *   node keygen.js                 # one key, plan "pro"
 *   node keygen.js 5               # five keys
 *   node keygen.js 1 team          # one key, plan "team"
 */

const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"; // no 0/O/1/I/L

function group() {
  let out = "";
  const bytes = randomBytes(4);
  for (let i = 0; i < 4; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
  return out;
}

function newKey() {
  return `RDN-${group()}-${group()}-${group()}`;
}

const count = Number(process.argv[2] || 1);
const plan = process.argv[3] || "pro";

const db = await openStore();
const now = Date.now();
const created = [];
for (let i = 0; i < count; i++) {
  let key = newKey();
  // Extremely unlikely collision guard.
  while (db.has(key)) key = newKey();
  db.insert({ key, plan, created_at: now });
  created.push(key);
}

// eslint-disable-next-line no-console
console.log(created.join("\n"));
