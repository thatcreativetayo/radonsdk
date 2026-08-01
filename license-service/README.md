# Radon License Service

The single always-on service behind Radon Pro. One meaningful route,
SQLite-backed, cheap to run anywhere.

## Run

```bash
cd license-service
npm install
node keygen.js 3      # mint 3 license keys (prints them)
npm start             # starts the verify service on :8787
```

## API

### `POST /verify`

```jsonc
// request
{ "licenseKey": "RDN-XXXX-XXXX-XXXX", "instanceId": "sha256-of-your-domain" }

// response
{ "valid": true, "plan": "pro" }
// or
{ "valid": false, "reason": "instance_mismatch" }
```

`reason` is one of: `missing_key`, `unknown_key`, `revoked`,
`missing_instance_id`, `instance_mismatch`.

### `GET /health` → `{ "ok": true }`

## Domain lock (anti-sharing)

A key is **bound to the first deployment that activates it**. On the first
`/verify`, the caller's `instanceId` (Radon derives it from your app's domain)
is recorded. Any later verify from a different instance returns
`instance_mismatch`. So a leaked key is worthless on someone else's domain,
while the key itself stays short and easy to paste.

To move a key to a new domain, clear its lock:

```sql
UPDATE licenses SET instance_id = NULL, activated_at = NULL WHERE key = 'RDN-...';
```

## Revoking

```sql
UPDATE licenses SET status = 'revoked' WHERE key = 'RDN-...';
```

## Schema

Single `licenses` table: `key`, `plan`, `status`, `instance_id`,
`activated_at`, `created_at`, `max_instances`, `notes`. See `store.js`.

## Deploy

It's one Node process + a SQLite file. Any host with a persistent disk works
(Fly.io volume, Render disk, a small VM). Set `PORT` and optionally
`RADON_LICENSE_DB` (path to the SQLite file).
