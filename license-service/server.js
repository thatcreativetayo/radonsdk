import { timingSafeEqual } from "node:crypto";
import express from "express";
import { openStore, verifyKey, generateKey } from "./store.js";
import { createRateLimiter } from "./rate-limit.js";

/**
 * Radon Pro license verification service.
 *
 * The ONLY always-on piece of infrastructure in the product. Three routes:
 *   POST /verify   — public (rate-limited): { key } → { valid, email? }
 *   POST /generate — internal: { email } + x-internal-secret → { key }
 *   POST /revoke   — internal: { key }   + x-internal-secret → { ok }
 *
 * Env:
 *   PORT             (default 8787)
 *   MONGODB_URI      MongoDB connection string (Atlas free tier is fine)
 *   INTERNAL_SECRET  long random secret guarding /generate and /revoke
 *   RADON_LICENSE_STORE=memory  (optional, for local dev without Mongo)
 */

/**
 * Build the Express app around an already-opened store. Exported as a factory
 * so tests can mount it with an in-memory store on an ephemeral port without a
 * separate process.
 */
export function createApp({ store, internalSecret, rateLimiter } = {}) {
  const app = express();
  app.set("trust proxy", true); // Render/hosting sits behind a proxy → real client IP in X-Forwarded-For
  app.use(express.json({ limit: "16kb" }));

  const limiter = rateLimiter ?? createRateLimiter();

  app.get("/health", (_req, res) => {
    res.json({ ok: true });
  });

  // ─── Public: verify a key ───────────────────────────────────────────────
  app.post("/verify", async (req, res) => {
    const ip = req.ip || req.socket?.remoteAddress || "unknown";
    if (!limiter.allow(ip)) {
      return res.status(429).json({ valid: false, error: "rate_limited" });
    }
    try {
      const { key } = req.body ?? {};
      const result = await verifyKey(store, key);
      return res.json(result); // { valid } or { valid, email }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("verify error:", err);
      return res.status(500).json({ valid: false, error: "server_error" });
    }
  });

  // ─── Internal: generate a key (called by the payment webhook) ────────────
  app.post("/generate", requireInternalSecret(internalSecret), async (req, res) => {
    try {
      const { email } = req.body ?? {};
      if (!email || typeof email !== "string" || !email.includes("@")) {
        return res.status(400).json({ error: "invalid_email" });
      }
      let key = generateKey();
      // Astronomically unlikely collision guard.
      while (await store.get(key)) key = generateKey();
      await store.insert({ key, email: email.trim().toLowerCase(), createdAt: new Date() });
      return res.status(201).json({ key });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("generate error:", err);
      return res.status(500).json({ error: "server_error" });
    }
  });

  // ─── Internal: revoke a key (refunds/abuse) ──────────────────────────────
  app.post("/revoke", requireInternalSecret(internalSecret), async (req, res) => {
    try {
      const { key } = req.body ?? {};
      if (!key || typeof key !== "string") {
        return res.status(400).json({ error: "invalid_key" });
      }
      const existing = await store.get(key.trim());
      if (!existing) return res.status(404).json({ error: "unknown_key" });
      await store.revoke(key.trim());
      return res.json({ ok: true });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("revoke error:", err);
      return res.status(500).json({ error: "server_error" });
    }
  });

  return app;
}

/**
 * Middleware guarding internal routes. Compares the `x-internal-secret` header
 * to INTERNAL_SECRET in constant time. A leaked/guessable secret would let
 * anyone mint free keys, so this must never short-circuit on length or use `===`.
 */
export function requireInternalSecret(secret) {
  return (req, res, next) => {
    if (!secret) {
      // Fail closed: if the server has no secret configured, deny internal routes.
      return res.status(503).json({ error: "internal_secret_not_configured" });
    }
    const provided = req.get("x-internal-secret") || "";
    if (!timingSafeEqualStr(provided, secret)) {
      return res.status(401).json({ error: "unauthorized" });
    }
    next();
  };
}

/** Constant-time string comparison (length-independent). */
function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a), "utf8");
  const bb = Buffer.from(String(b), "utf8");
  if (ba.length !== bb.length) {
    // Compare bb to itself so both branches do equal work (no length timing leak).
    timingSafeEqual(bb, bb);
    return false;
  }
  return timingSafeEqual(ba, bb);
}

// ─── Entry point (skipped when imported by tests) ─────────────────────────
const isMain = import.meta.url === `file://${process.argv[1]}` ||
  process.argv[1]?.endsWith("server.js");

if (isMain) {
  const store = await openStore();
  const internalSecret = process.env.INTERNAL_SECRET;
  if (!internalSecret) {
    // eslint-disable-next-line no-console
    console.warn(
      "⚠  INTERNAL_SECRET is not set — /generate and /revoke will reject all requests. Set it before going live.",
    );
  }
  const app = createApp({ store, internalSecret });
  const port = Number(process.env.PORT || 8787);
  const server = app.listen(port, () => {
    // eslint-disable-next-line no-console
    console.log(`Radon license service listening on :${port} (store: ${store.kind})`);
  });

  const shutdown = async () => {
    server.close();
    await store.close?.();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
