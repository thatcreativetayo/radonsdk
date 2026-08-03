/**
 * END-TO-END proof (prompt step 6): the real license service + the real built
 * Radon SDK, over HTTP. Not mocked.
 *
 *   1. Boot the license service (in-memory store) on an ephemeral port.
 *   2. POST /generate (with the internal secret) to mint a real key.
 *   3. Construct the built Radon SDK with a PRO provider + that key, pointed at
 *      the live /verify. Confirm auth.init() succeeds and pro unlocks.
 *   4. Repeat with a bogus key. Confirm auth.init() throws LicenseInvalidError
 *      and pro access throws LicenseRequiredError.
 *
 * Run from repo root: node license-service/e2e.mjs
 */
import { createServer } from "node:http";
import { createApp } from "./server.js";
import { memoryStore } from "./store.js";
// Import the BUILT SDK exactly as a consumer would (dist), not the source.
import { Radon, LicenseInvalidError, LicenseRequiredError } from "../dist/index.js";
import { MemoryAdapter } from "../dist/adapters/memory.js";

const INTERNAL_SECRET = "e2e-internal-secret-long-and-random";
let pass = 0, fail = 0;
const check = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${extra}`); }
};

function listen(app) {
  return new Promise((resolve) => {
    const server = createServer(app);
    server.listen(0, "127.0.0.1", () =>
      resolve({ server, base: `http://127.0.0.1:${server.address().port}` }),
    );
  });
}

async function main() {
  const store = await memoryStore();
  const { server, base } = await listen(createApp({ store, internalSecret: INTERNAL_SECRET }));
  const verifyUrl = `${base}/verify`;

  try {
    // 1) Mint a real key through the real /generate route.
    const gen = await fetch(`${base}/generate`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-secret": INTERNAL_SECRET },
      body: JSON.stringify({ email: "e2e-buyer@example.com" }),
    }).then((r) => r.json());
    check("minted a real key via /generate", typeof gen.key === "string" && gen.key.startsWith("radon_"), JSON.stringify(gen));

    // 2) Real SDK + VALID key → init succeeds, pro unlocks, watermark prints.
    console.log("\nA) Valid key unlocks pro (real SDK → live /verify)");
    const authOk = new Radon({
      adapter: new MemoryAdapter(),
      session: { secret: "e2e-session-secret" },
      licenseKey: gen.key,
      license: { verifyUrl }, // real network call to the live service
      providers: { totp: {} },
    });
    // Pro getter must be blocked before init...
    let blockedBeforeInit = false;
    try { authOk.totp; } catch (e) { blockedBeforeInit = e instanceof LicenseRequiredError; }
    check("pro blocked before init()", blockedBeforeInit);

    await authOk.init(); // hits the live service over HTTP
    check("auth.init() succeeded with valid key", authOk.licensed === true);
    check("pro provider (totp) accessible after init", !!authOk.totp);

    // 3) Real SDK + INVALID key → init throws, pro stays locked.
    console.log("\nB) Invalid key is rejected (real SDK → live /verify)");
    const authBad = new Radon({
      adapter: new MemoryAdapter(),
      session: { secret: "e2e-session-secret" },
      licenseKey: "radon_totally-bogus-key",
      license: { verifyUrl, watermark: false },
      providers: { totp: {} },
    });
    let threw = null;
    try { await authBad.init(); } catch (e) { threw = e; }
    check("auth.init() threw LicenseInvalidError", threw instanceof LicenseInvalidError, threw?.constructor?.name);
    check("not licensed after failed init", authBad.licensed === false);
    let stillBlocked = false;
    try { authBad.totp; } catch (e) { stillBlocked = e instanceof LicenseRequiredError; }
    check("pro still blocked after invalid init", stillBlocked);

    // 4) Revoke the good key → a fresh SDK with it is now rejected.
    console.log("\nC) Revocation takes effect end-to-end");
    await fetch(`${base}/revoke`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-secret": INTERNAL_SECRET },
      body: JSON.stringify({ key: gen.key }),
    });
    const authRevoked = new Radon({
      adapter: new MemoryAdapter(),
      session: { secret: "e2e-session-secret" },
      licenseKey: gen.key,
      license: { verifyUrl, watermark: false },
      providers: { totp: {} },
    });
    let revokedThrew = null;
    try { await authRevoked.init(); } catch (e) { revokedThrew = e; }
    check("revoked key rejected by init()", revokedThrew instanceof LicenseInvalidError, revokedThrew?.constructor?.name);
  } finally {
    server.close();
    await store.close?.();
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  await new Promise((r) => setTimeout(r, 50));
  process.exitCode = fail === 0 ? 0 : 1;
}

main();
