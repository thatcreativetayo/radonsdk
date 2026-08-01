import express from "express";
import { openStore, verifyKey } from "./store.js";

/**
 * Radon Pro license verification service.
 *
 * The ONLY always-on piece of infrastructure in the product. One meaningful
 * route — `POST /verify` — plus a health check. Deliberately tiny: a single
 * process backed by SQLite (or a flat-JSON fallback), cheap to run anywhere.
 *
 * Env:
 *   PORT                 (default 8787)
 *   RADON_LICENSE_DB     (default ./licenses.db)
 *   RADON_LICENSE_STORE  "sqlite" | "json" (default: sqlite, falls back to json)
 */

const store = await openStore();
const app = express();
app.use(express.json({ limit: "16kb" }));

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

/**
 * POST /verify
 * body: { licenseKey: string, instanceId: string }
 * → { valid: boolean, plan?: string, reason?: string }
 *
 * `instanceId` is a stable, opaque identifier for the consumer's deployment
 * (Radon derives it from the app's domain/hostname). The first instance to
 * verify a key locks it; other instances are rejected.
 */
app.post("/verify", (req, res) => {
  const { licenseKey, instanceId } = req.body ?? {};
  try {
    const result = verifyKey(store, licenseKey, instanceId);
    res.json(result);
  } catch (err) {
    res.status(500).json({ valid: false, reason: "server_error" });
    // eslint-disable-next-line no-console
    console.error("verify error:", err);
  }
});

const port = Number(process.env.PORT || 8787);
app.listen(port, () => {
  // eslint-disable-next-line no-console
  console.log(`Radon license service listening on :${port}`);
});
