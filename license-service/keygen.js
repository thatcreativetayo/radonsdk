import { openStore, generateKey } from "./store.js";

/**
 * Mint a license key from the CLI (support/manual issuance). Normally keys are
 * created by the website's payment webhook calling POST /generate — this is the
 * manual equivalent, writing straight to the store.
 *
 * Usage:
 *   node keygen.js buyer@example.com
 *
 * Requires MONGODB_URI (or RADON_LICENSE_STORE=memory for a throwaway run).
 */

const email = process.argv[2];
if (!email || !email.includes("@")) {
  // eslint-disable-next-line no-console
  console.error("Usage: node keygen.js <email>");
  process.exit(1);
}

const store = await openStore();
let key = generateKey();
while (await store.get(key)) key = generateKey();
await store.insert({ key, email: email.trim().toLowerCase(), createdAt: new Date() });
await store.close?.();

// eslint-disable-next-line no-console
console.log(key);
