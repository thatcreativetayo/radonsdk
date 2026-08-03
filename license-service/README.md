# Radon License Service

The single always-on service behind Radon Pro. A minimal Express + MongoDB app
with three routes. Small enough to run on Render's free tier.

## What it does

- Stores license keys (`license_keys` collection) and whether each is valid.
- `POST /verify` — the Radon SDK calls this once per process on `init()` to check
  a key.
- `POST /generate` — the official website's payment webhook calls this after a
  successful Paystack checkout to mint a key.
- `POST /revoke` — you call this manually for refunds/chargebacks/abuse.

Keys are **for life** — there is no expiry logic, only a manual `revoked` flag.

## Data model

`license_keys` (MongoDB collection):

| field       | type     | notes                                        |
| ----------- | -------- | -------------------------------------------- |
| `key`       | string   | unique, `radon_<uuid>`                        |
| `email`     | string   | buyer's email (used for the SDK watermark)   |
| `createdAt` | Date     | defaults to now                              |
| `revoked`   | boolean  | defaults false; manual revocation path       |

## Routes

### `POST /verify`  (public, rate-limited)

```jsonc
// request
{ "key": "radon_..." }

// response — valid key
{ "valid": true, "email": "buyer@example.com" }
// response — unknown or revoked key
{ "valid": false }
```

The SDK sends `{ key }` and, on `{ valid: true }`, prints a masked watermark:
`[radon] licensed to: b***@example.com` (the SDK does the masking; the service
returns the raw email).

Rate-limited **per IP** (default 30 requests / minute) to prevent brute-force
key enumeration. Over the limit → `429 { "valid": false, "error": "rate_limited" }`.

### `POST /generate`  (internal — payment webhook)

```jsonc
// headers: { "x-internal-secret": "<INTERNAL_SECRET>" }
// request
{ "email": "buyer@example.com" }
// response
{ "key": "radon_..." }   // 201
```

Guarded by the `x-internal-secret` header, compared to `INTERNAL_SECRET` in
**constant time**. Missing/wrong secret → `401`.

### `POST /revoke`  (internal — refunds/abuse)

```jsonc
// headers: { "x-internal-secret": "<INTERNAL_SECRET>" }
// request
{ "key": "radon_..." }
// response
{ "ok": true }
```

### `GET /health` → `{ "ok": true }`

## Security

- `/generate` and `/revoke` require `INTERNAL_SECRET` (a long random string),
  compared with `crypto.timingSafeEqual` — never a naive `===`. A leaked or
  guessable secret would let anyone mint free keys, so **make it long and random**
  (`openssl rand -hex 32`) and keep it out of source control.
- If `INTERNAL_SECRET` is unset the server **fails closed** — internal routes
  reject every request (503).
- `/verify` is public (the SDK calls it from anywhere) but per-IP rate-limited.
- `trust proxy` is on so the real client IP is read from `X-Forwarded-For` behind
  Render's proxy.

## Environment variables

| var                   | required | purpose                                              |
| --------------------- | -------- | ---------------------------------------------------- |
| `MONGODB_URI`         | yes (prod) | MongoDB connection string (Atlas free tier is fine). Include the DB name in the path. |
| `INTERNAL_SECRET`     | yes      | Guards `/generate` and `/revoke`. `openssl rand -hex 32`. |
| `PORT`                | no       | Listen port. Render sets this automatically; 8787 locally. |
| `RADON_LICENSE_STORE` | no       | Set to `memory` for local dev without Mongo (data lost on restart). |

Nothing is hardcoded — see `.env.example`. Copy it to `.env` for local dev.

## Run locally

```bash
cd license-service
npm install

# Option A: no database (throwaway, in-memory)
RADON_LICENSE_STORE=memory INTERNAL_SECRET=$(openssl rand -hex 32) npm start

# Option B: against a real MongoDB
cp .env.example .env   # then edit MONGODB_URI + INTERNAL_SECRET
# (a tiny loader isn't bundled; export the vars or use `node --env-file=.env server.js` on Node 20+)
node --env-file=.env server.js
```

Mint a key from the CLI (support/manual issuance):

```bash
MONGODB_URI=... node keygen.js buyer@example.com
```

Run the test suite (uses an in-memory store, no Mongo needed):

```bash
npm test
```

## Deploy to Render

This service needs **no persistent disk** — state lives in MongoDB (external),
so it fits the Render free tier cleanly. (Note: Render free web services sleep
after ~15 min idle and cold-start on the next request; the SDK's 8s verify
timeout comfortably absorbs a cold start, and the check only runs once per
process.)

1. **Create a MongoDB.** Sign up at MongoDB Atlas → create a free (M0) cluster →
   Database Access: add a user → Network Access: allow `0.0.0.0/0` (Render's IPs
   are dynamic) → Connect → "Drivers" → copy the connection string. Add a DB name
   to the path, e.g. `.../radon_licenses?retryWrites=true&w=majority`.

2. **Push this repo to GitHub** (the `license-service/` folder must be included).

3. **Create the Render service:**
   - Render dashboard → **New → Web Service** → connect your repo.
   - **Root Directory:** `license-service`
   - **Runtime:** Node
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Health Check Path:** `/health`
   - **Instance Type:** Free
   - (Or use the included `render.yaml` via **New → Blueprint**.)

4. **Set environment variables** (Render dashboard → Environment):
   - `MONGODB_URI` = your Atlas connection string
   - `INTERNAL_SECRET` = `openssl rand -hex 32`
   - (Do **not** set `PORT` — Render provides it.)

5. **Deploy.** When it's live you'll get a URL like
   `https://radon-license-service.onrender.com`. Verify:
   ```bash
   curl https://radon-license-service.onrender.com/health   # → {"ok":true}
   ```

## Point the SDK at it

Once deployed, the SDK needs the **`/verify` URL**. Two ways:

- **Env var (recommended)** — consumers of Radon set:
  ```bash
  RADON_LICENSE_URL=https://radon-license-service.onrender.com/verify
  ```
- **Per-app config:**
  ```ts
  new Radon({
    license: { verifyUrl: "https://radon-license-service.onrender.com/verify" },
    ...
  });
  ```

The built-in default in `src/pro/license.ts` (`DEFAULT_VERIFY_URL`) is a
placeholder (`https://licenses.radonauth.dev/verify`). **Update that constant to
your real Render URL** before publishing the SDK, so consumers don't have to set
`RADON_LICENSE_URL` themselves.

## Wiring the payment webhook (later)

When the official website's Paystack checkout succeeds, its backend calls:

```
POST https://<your-service>/generate
Headers: { "x-internal-secret": "<INTERNAL_SECRET>" }
Body:    { "email": "<buyer's email>" }
→ { "key": "radon_..." }
```

The website then emails that key to the buyer. This service is ready to receive
that call today.
