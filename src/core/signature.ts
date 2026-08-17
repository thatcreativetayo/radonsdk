import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Signature-verification framework.
 *
 * Most providers sign their delivery webhooks with an HMAC of the raw request
 * body under a shared secret; they differ only in the hash (SHA-256/512), the
 * encoding (hex/base64), and where the signature and any timestamp live in the
 * headers. These helpers factor out the security-critical, easy-to-get-wrong
 * parts — constant-time comparison above all — so each adapter's `parseWebhook`
 * is a few lines of "compute expected, compare, map fields".
 */

export type HmacAlgorithm = "sha256" | "sha512" | "sha1";
export type SignatureEncoding = "hex" | "base64";

/** Compute `HMAC(secret, payload)` and return it hex- or base64-encoded. */
export function hmac(
  algorithm: HmacAlgorithm,
  secret: string | Buffer,
  payload: string | Buffer,
  encoding: SignatureEncoding = "hex",
): string {
  return createHmac(algorithm, secret).update(payload).digest(encoding);
}

/**
 * Constant-time string comparison. Returns false (never throws) for length
 * mismatches, so it's safe to feed attacker-controlled input directly. Always
 * use this — never `a === b` — when comparing signatures.
 */
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/**
 * Verify a raw body against an expected HMAC signature.
 *
 * Some providers send the signature in a different case or with a scheme prefix
 * (e.g. `sha256=…`); strip those before calling, or pass the bare hex/base64.
 */
export function verifyHmac(options: {
  algorithm: HmacAlgorithm;
  secret: string | Buffer;
  payload: string | Buffer;
  signature: string;
  encoding?: SignatureEncoding;
}): boolean {
  const expected = hmac(
    options.algorithm,
    options.secret,
    options.payload,
    options.encoding ?? "hex",
  );
  return safeEqual(expected, options.signature.trim());
}

/**
 * Read a single header value case-insensitively, collapsing the string/array/
 * undefined union that Node/Fetch header maps produce into a plain string.
 */
export function header(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      return Array.isArray(v) ? v[0] : v ?? undefined;
    }
  }
  return undefined;
}

/** Normalize a raw webhook body (string | Buffer) to a string for parsing. */
export function bodyToString(body: string | Buffer): string {
  return typeof body === "string" ? body : body.toString("utf8");
}
