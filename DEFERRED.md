# Verify-before-publish notes

Radon Storage ships **all 26 providers fully implemented** — real API calls,
signed URLs, and multipart where the provider supports it. None are stubbed;
every registered slug does real work, per the project's "no silent
`throw new Error('not implemented')`" rule.

This document is the honest record of the handful of adapters whose exact wire
details could not be validated against a **live** endpoint from the build
environment, following the same practice as `@radonsdk/payments`' `DEFERRED.md`
(e.g. its Bachs adapter, shipped with `// VERIFY vs sandbox` flags). The signing
**algorithms** below are implemented to the published specs and unit-tested for
shape; the specific spots flagged `VERIFY vs live` in the source should be
confirmed against a real account before you publish to production.

The zero-dependency, hand-rolled SigV4 signer (`src/core/sigv4.ts`) is validated
against **Amazon's own published SigV4 test vectors** (see `test/sigv4.test.ts`),
so the entire S3-compatible family — S3, R2, Backblaze, Spaces, MinIO, Wasabi,
Linode, Vultr, IBM, Oracle, Scaleway, Ceph, Storj, Filebase, Tigris, SeaweedFS,
GCS — rests on a signer proven correct byte-for-byte. Those adapters differ only
in endpoint/region and need no special verification beyond your credentials.

---

## Azure Blob Storage (`azure`)

**Implemented:** Shared Key (HMAC-SHA256) auth, block-blob upload, download,
delete, exists, `getMetadata`, container listing (XML), server-side copy,
block-based multipart (Put Block / Put Block List), and service-SAS signed URLs.

**VERIFY vs live:**
- The **Shared Key `stringToSign`** field set is version-dependent. The
  implementation uses the documented layout for `x-ms-version: 2021-08-06`
  (Content-Length blank when zero; `x-ms-*` canonicalized headers; canonicalized
  resource = `/<account><path>` + sorted query). Confirm against your account's
  `x-ms-version` — a newer default version can add fields.
- The **service-SAS `stringToSign`** field order/version specifics (marked in
  `getUrl`). Validate a generated SAS URL actually authorizes a GET/PUT on a real
  container before relying on it.

**How to verify:** create a storage account, set `RADON_AZURE_*`, run
`upload → getMetadata → getUrl({signed:true}) → download` end to end.

## Alibaba Cloud OSS (`alibaba`)

**Implemented:** OSS **Signature V1** (HMAC-SHA1) auth, upload, download, delete,
exists, `getMetadata`, listing (OSS's S3-shaped XML), server-side copy, full
multipart, and V1 query-signed URLs.

**Why V1 (not V4):** OSS is not AWS-SigV4-compatible. Its classic V1 signature is
the most stable and widely-reimplemented OSS scheme, so it's the lower-risk
choice for a hand-rolled signer.

**VERIFY vs live:**
- The **`CanonicalizedResource` sub-resource set** for multipart calls (`uploads`,
  `uploadId`, `partNumber`) — the V1 spec signs a specific list of sub-resources;
  confirm multipart completes against a live bucket.
- Region → host mapping (`oss-<region>.aliyuncs.com`) for your specific region.

**How to verify:** create an OSS bucket + RAM access key, set `RADON_ALIBABA_*`,
run a resumable (multipart) upload and confirm the assembled object.

## Vercel Blob (`vercel-blob`)

**Implemented:** token (Bearer) auth, upload, delete, list, `getMetadata`
(head-by-url), download, and public-URL resolution.

**VERIFY vs live:**
- The **`x-api-version` header** value and the `blob.vercel-storage.com`
  request/response shapes. Vercel iterates this API; the version pinned in the
  adapter should be checked against the current `@vercel/blob` release.
- Because blob URLs embed a random store id, `delete`/`getMetadata`/`download`
  resolve a `key` → full URL via a prefix `list`. Confirm the `pathname` field
  matches your keys exactly.

## UploadThing (`uploadthing`)

**Implemented:** the UTApi register→PUT upload handshake, delete, list,
`getMetadata`, and download, keyed by your `customId`/name.

**VERIFY vs live:**
- The **UTApi version + endpoints** (`/v6/uploadFiles`, `/deleteFiles`,
  `/listFiles`) and the register-response field names (`url`, `fileUrl`, `key`).
  UploadThing's ingest/handshake format changes across major versions; confirm
  against your app's current API version. This adapter is intentionally a
  "UploadThing-style wrapper" presenting the unified Radon surface.

---

## Not blocked

Everything else — the S3 family (SigV4, test-vector-verified), Supabase Storage
(documented REST API), Bunny.net, ImageKit, Cloudinary (documented token/signed
schemes), and the local filesystem adapter — is implemented against stable,
well-documented APIs and covered by the test suite. Set the relevant
`RADON_<PROVIDER>_*` env vars and go.
