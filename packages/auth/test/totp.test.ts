import { describe, expect, it } from "vitest";
import { base32Encode, generateTotp, verifyTotp } from "../src/pro/totp/index.js";

/**
 * RFC 6238 Appendix B test vectors (SHA-1, 8 digits, seed = ASCII
 * "12345678901234567890"). Passing these proves Google-Authenticator
 * compatibility.
 */
const seed = Buffer.from("12345678901234567890", "ascii");
const secret = base32Encode(seed);

const vectors: Array<[number, string]> = [
  [59, "94287082"],
  [1111111109, "07081804"],
  [1111111111, "14050471"],
  [1234567890, "89005924"],
  [2000000000, "69279037"],
];

describe("TOTP (RFC 6238 vectors)", () => {
  for (const [unixSec, expected] of vectors) {
    it(`matches at t=${unixSec}`, () => {
      const code = generateTotp(secret, unixSec * 1000, { digits: 8, algorithm: "sha1" });
      expect(code).toBe(expected);
    });
  }

  it("verifies within the drift window and rejects outside it", () => {
    const now = 1111111109 * 1000;
    // Correct code at `now`.
    const code = generateTotp(secret, now, { digits: 8 });
    expect(verifyTotp(secret, code, { digits: 8, atMs: now })).toBe(true);
    // One step earlier still accepted with window 1.
    expect(verifyTotp(secret, code, { digits: 8, atMs: now + 30_000, window: 1 })).toBe(true);
    // Far outside the window rejected.
    expect(verifyTotp(secret, code, { digits: 8, atMs: now + 300_000, window: 1 })).toBe(false);
  });

  it("rejects wrong-length and garbage tokens", () => {
    expect(verifyTotp(secret, "123", {})).toBe(false);
    expect(verifyTotp(secret, "abcdef", {})).toBe(false);
  });
});
