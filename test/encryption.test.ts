import { describe, expect, it } from "vitest";
import {
  createEncryptor,
  getEncryptor,
  resolveEncryptionKey,
  timingSafeEqualStr,
  timingSafeEqualHex,
  sha256Hex,
} from "../src/engine/encryption.js";

describe("AES-256-GCM encryption at rest", () => {
  const key = resolveEncryptionKey("a".repeat(64)); // 32 bytes hex
  const enc = createEncryptor(key);

  it("round-trips a value", () => {
    const ct = enc.encrypt("JBSWY3DPEHPK3PXP");
    expect(ct).toMatch(/^v1\./);
    expect(ct).not.toContain("JBSWY3DPEHPK3PXP");
    expect(enc.decrypt(ct)).toBe("JBSWY3DPEHPK3PXP");
  });

  it("produces a fresh IV each time (ciphertexts differ)", () => {
    expect(enc.encrypt("same")).not.toBe(enc.encrypt("same"));
  });

  it("detects tampering (GCM auth tag)", () => {
    const ct = enc.encrypt("secret");
    const parts = ct.split(".");
    // Flip a char in the ciphertext segment.
    parts[3] = parts[3]!.slice(0, -1) + (parts[3]!.endsWith("A") ? "B" : "A");
    expect(() => enc.decrypt(parts.join("."))).toThrow();
  });

  it("fails to decrypt with a different key", () => {
    const other = createEncryptor(resolveEncryptionKey("b".repeat(64)));
    const ct = enc.encrypt("secret");
    expect(() => other.decrypt(ct)).toThrow();
  });

  it("resolves keys from hex, base64, and passphrase", () => {
    expect(resolveEncryptionKey("a".repeat(64)).length).toBe(32);
    expect(resolveEncryptionKey(Buffer.alloc(32, 7).toString("base64")).length).toBe(32);
    // Arbitrary passphrase is hashed to 32 bytes.
    expect(resolveEncryptionKey("my weak passphrase").length).toBe(32);
  });

  it("getEncryptor is disabled with no key", () => {
    const e = getEncryptor(undefined);
    // Only disabled if the env var is also unset.
    if (!process.env.RADON_ENCRYPTION_KEY) {
      expect(e.enabled).toBe(false);
    }
  });
});

describe("timing-safe comparison", () => {
  it("matches equal strings and rejects unequal", () => {
    expect(timingSafeEqualStr("abc123", "abc123")).toBe(true);
    expect(timingSafeEqualStr("abc123", "abc124")).toBe(false);
    expect(timingSafeEqualStr("abc", "abcd")).toBe(false); // length mismatch
  });

  it("compares hex digests safely", () => {
    const h = sha256Hex("hello");
    expect(timingSafeEqualHex(h, sha256Hex("hello"))).toBe(true);
    expect(timingSafeEqualHex(h, sha256Hex("world"))).toBe(false);
    expect(timingSafeEqualHex("zz", "zz")).toBe(false); // invalid hex
  });
});
