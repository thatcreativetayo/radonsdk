import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/**
 * Low-level signing/hashing helpers shared by the adapters.
 *
 * Object stores authenticate a few different ways — AWS Signature V4 (the S3
 * family, see `sigv4.ts`), plain HMAC tokens (Bunny, ImageKit), and signed
 * request strings (Cloudinary). These helpers factor out the security-critical,
 * easy-to-get-wrong parts — constant-time comparison above all — so each
 * adapter is a few lines of "hash this, HMAC that, compare".
 */

export type HashAlgorithm = "sha256" | "sha1" | "md5";
export type HmacAlgorithm = "sha256" | "sha512" | "sha1";
export type SignatureEncoding = "hex" | "base64";

/** `HASH(payload)`, hex- or base64-encoded. SHA-256 hex by default. */
export function hash(
  payload: string | Buffer,
  algorithm: HashAlgorithm = "sha256",
  encoding: SignatureEncoding = "hex",
): string {
  return createHash(algorithm).update(payload).digest(encoding);
}

/** Hex SHA-256 of a payload — the form SigV4 and most content hashes want. */
export function sha256Hex(payload: string | Buffer): string {
  return createHash("sha256").update(payload).digest("hex");
}

/** Compute `HMAC(secret, payload)` and return it hex- or base64-encoded. */
export function hmac(
  algorithm: HmacAlgorithm,
  secret: string | Buffer,
  payload: string | Buffer,
  encoding: SignatureEncoding = "hex",
): string {
  return createHmac(algorithm, secret).update(payload).digest(encoding);
}

/** Compute `HMAC(secret, payload)` and return the raw bytes (for SigV4 key chaining). */
export function hmacBytes(
  algorithm: HmacAlgorithm,
  secret: string | Buffer,
  payload: string | Buffer,
): Buffer {
  return createHmac(algorithm, secret).update(payload).digest();
}

/**
 * Constant-time string comparison. Returns false (never throws) for length
 * mismatches, so it's safe to feed attacker-controlled input directly. Always
 * use this — never `a === b` — when comparing signatures/tokens.
 */
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}
