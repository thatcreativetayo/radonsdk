import { createApp } from "./server.js";
import { memoryStore, verifyKey } from "./store.js";
import { createRateLimiter } from "./rate-limit.js";

/**
 * Service tests — exercise every route against an in-memory store on an
 * ephemeral port. Run with `node test.js`.
 */
import { createServer } from "node:http";

const INTERNAL_SECRET = "test-internal-secret-that-is-long-and-random";

function listen(app) {
  return new Promise((resolve) => {
    const server = createServer(app);
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, base: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

async function post(base, path, body, headers = {}) {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

let pass = 0;
let fail = 0;
function check(name, cond, extra = "") {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ ${name} ${extra}`);
  }
}

async function main() {
  const store = await memoryStore();
  const { server, base } = await listen(
    createApp({ store, internalSecret: INTERNAL_SECRET }),
  );

  try {
    console.log("\n1) Manually insert a test key → /verify returns valid:true + email");
    await store.insert({ key: "radon_manual-test", email: "tester@example.com" });
    let r = await post(base, "/verify", { key: "radon_manual-test" });
    check("verify valid", r.status === 200 && r.json.valid === true && r.json.email === "tester@example.com", JSON.stringify(r.json));

    console.log("\n2) /verify with a garbage key → valid:false");
    r = await post(base, "/verify", { key: "radon_does-not-exist" });
    check("verify garbage → false", r.status === 200 && r.json.valid === false, JSON.stringify(r.json));

    console.log("\n3) /generate without the internal secret header → rejected");
    r = await post(base, "/generate", { email: "buyer@example.com" });
    check("generate rejected (401)", r.status === 401, `status=${r.status}`);

    console.log("\n4) /generate with the correct secret → key created + stored");
    r = await post(base, "/generate", { email: "buyer@example.com" }, { "x-internal-secret": INTERNAL_SECRET });
    check("generate 201 + key", r.status === 201 && typeof r.json.key === "string" && r.json.key.startsWith("radon_"), JSON.stringify(r.json));
    const minted = r.json.key;
    const row = await store.get(minted);
    check("key persisted with email", !!row && row.email === "buyer@example.com");
    check("key valid on verify", (await verifyKey(store, minted)).valid === true);

    console.log("\n5) /revoke that key → /verify now returns valid:false");
    r = await post(base, "/revoke", { key: minted }, { "x-internal-secret": INTERNAL_SECRET });
    check("revoke ok", r.status === 200 && r.json.ok === true, JSON.stringify(r.json));
    r = await post(base, "/verify", { key: minted });
    check("verify revoked → false", r.status === 200 && r.json.valid === false, JSON.stringify(r.json));

    console.log("\n6) Rate limiting: hammer /verify from one IP → 429 after the cap");
    // Default limiter is 30/min, too high for a quick test — but the factory
    // accepts a custom limiter; verify the 429 path with a tiny cap.
    const { server: s2, base: b2 } = await listen(
      createApp({
        store,
        internalSecret: INTERNAL_SECRET,
        rateLimiter: createRateLimiter({ max: 2, windowMs: 60_000 }),
      }),
    );
    await post(b2, "/verify", { key: "radon_x" });
    await post(b2, "/verify", { key: "radon_x" });
    r = await post(b2, "/verify", { key: "radon_x" });
    check("third verify → 429", r.status === 429, `status=${r.status}`);
    s2.close();

    console.log("\n7) Wrong secret on /generate → 401 (timing-safe path)");
    r = await post(base, "/generate", { email: "x@example.com" }, { "x-internal-secret": "wrong-secret" });
    check("wrong secret rejected", r.status === 401, `status=${r.status}`);
  } finally {
    server.close();
    await store.close?.();
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  // Let sockets finish closing before exiting (avoids a libuv assert on Windows).
  await new Promise((r) => setTimeout(r, 50));
  process.exitCode = fail === 0 ? 0 : 1;
}

main();
