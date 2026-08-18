import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { CodeCharset, Hasher } from "../types/config.js";

const ALPHABETS: Record<CodeCharset, string> = {
  numeric: "0123456789",
  alphabetic: "ABCDEFGHIJKLMNOPQRSTUVWXYZ",
  // Excludes ambiguous chars (0/O, 1/I/L) for human-typed codes.
  alphanumeric: "23456789ABCDEFGHJKMNPQRSTUVWXYZ",
};

export function resolveAlphabet(charset: CodeCharset, explicit?: string): string {
  if (explicit && explicit.length > 0) return explicit;
  return ALPHABETS[charset];
}

/**
 * Generate a cryptographically-secure code of `length` characters drawn
 * uniformly from `alphabet`. Uses `crypto.randomInt`, which is unbiased
 * (rejection sampling under the hood).
 */
export function generateCode(length: number, alphabet: string): string {
  if (length < 1) throw new Error("code length must be >= 1");
  if (alphabet.length < 2) throw new Error("code alphabet must have >= 2 chars");
  let out = "";
  for (let i = 0; i < length; i++) {
    out += alphabet[randomInt(0, alphabet.length)];
  }
  return out;
}

/** Generate an opaque, URL-safe session token with `bytes` of entropy. */
export function generateToken(bytes: number): string {
  return randomBytes(bytes).toString("base64url");
}

/** Default hasher: SHA-256 with constant-time verification. */
export const sha256Hasher: Hasher = {
  hash(value: string): string {
    return createHash("sha256").update(value, "utf8").digest("hex");
  },
  verify(value: string, hash: string): boolean {
    const computed = createHash("sha256").update(value, "utf8").digest();
    let expected: Buffer;
    try {
      expected = Buffer.from(hash, "hex");
    } catch {
      return false;
    }
    // Length guard: timingSafeEqual throws on length mismatch.
    if (expected.length !== computed.length) return false;
    return timingSafeEqual(computed, expected);
  },
};
