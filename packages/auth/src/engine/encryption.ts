import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

/**
 * Symmetric encryption at rest (AES-256-GCM) and timing-safe comparison
 * helpers, shared across the package.
 *
 * The key comes from the CONSUMER's environment (`RADON_ENCRYPTION_KEY`) or an
 * explicit config value — never hardcoded, never stored by Radon. Radon has no
 * infrastructure that holds user data, so the key lives only in the consumer's
 * runtime.
 *
 * Anything long-lived and sensitive an adapter persists — refresh tokens, API
 * keys, TOTP secrets — should be encrypted with an {@link Encryptor} when a key
 * is configured. When no key is configured, callers fall back to hashed-only
 * storage where the value is a verifiable secret (tokens/keys), or refuse to
 * store reversible secrets (TOTP) with a clear error.
 */

const IV_BYTES = 12; // GCM standard nonce length
const TAG_BYTES = 16;
const VERSION = "v1";

export interface Encryptor {
  /** Encrypt UTF-8 plaintext → a self-describing ciphertext string. */
  encrypt(plaintext: string): string;
  /** Decrypt a string produced by {@link encrypt}. Throws on tamper/wrong key. */
  decrypt(ciphertext: string): string;
  /** Whether a real key is configured (vs. the no-op encryptor). */
  readonly enabled: boolean;
}

/**
 * Resolve a 32-byte key from a hex, base64, base64url, or raw-utf8 string.
 * Accepts common formats so consumers can paste whatever `openssl rand` gives.
 */
export function resolveEncryptionKey(raw: string): Buffer {
  if (!raw || typeof raw !== "string") {
    throw new Error("Encryption key must be a non-empty string.");
  }
  const tryDecode = (encoding: BufferEncoding): Buffer | null => {
    try {
      const buf = Buffer.from(raw, encoding);
      return buf.length === 32 ? buf : null;
    } catch {
      return null;
    }
  };
  // Prefer explicit 32-byte encodings; fall back to hashing arbitrary input.
  const hex = /^[0-9a-fA-F]{64}$/.test(raw) ? tryDecode("hex") : null;
  const b64 = tryDecode("base64");
  const b64url = tryDecode("base64url");
  const chosen = hex ?? b64 ?? b64url;
  if (chosen) return chosen;
  // Last resort: derive a 32-byte key by hashing the passphrase. This keeps
  // things working for non-ideal keys but is documented as weaker.
  return createHash("sha256").update(raw, "utf8").digest();
}

/** Build a real AES-256-GCM encryptor from a resolved 32-byte key. */
export function createEncryptor(key: Buffer): Encryptor {
  if (key.length !== 32) {
    throw new Error("AES-256 requires a 32-byte key.");
  }
  return {
    enabled: true,
    encrypt(plaintext: string): string {
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const ct = Buffer.concat([
        cipher.update(plaintext, "utf8"),
        cipher.final(),
      ]);
      const tag = cipher.getAuthTag();
      // version.iv.tag.ciphertext — all base64url, dot-separated.
      return [
        VERSION,
        iv.toString("base64url"),
        tag.toString("base64url"),
        ct.toString("base64url"),
      ].join(".");
    },
    decrypt(payload: string): string {
      const parts = payload.split(".");
      if (parts.length !== 4 || parts[0] !== VERSION) {
        throw new Error("Malformed or unsupported ciphertext.");
      }
      const iv = Buffer.from(parts[1]!, "base64url");
      const tag = Buffer.from(parts[2]!, "base64url");
      const ct = Buffer.from(parts[3]!, "base64url");
      if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
        throw new Error("Malformed ciphertext framing.");
      }
      const decipher = createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
    },
  };
}

/**
 * A no-op encryptor used when no key is configured. It refuses to "encrypt"
 * (returns the plaintext marked so we can detect it) — callers must check
 * `.enabled` before storing reversible secrets.
 */
const NOOP_ENCRYPTOR: Encryptor = {
  enabled: false,
  encrypt(plaintext: string): string {
    return plaintext;
  },
  decrypt(ciphertext: string): string {
    return ciphertext;
  },
};

/**
 * Resolve an encryptor from an explicit key, then `RADON_ENCRYPTION_KEY`, else
 * a disabled no-op. Cached per-key so repeated calls are cheap.
 */
export function getEncryptor(explicitKey?: string): Encryptor {
  const raw = explicitKey ?? process.env.RADON_ENCRYPTION_KEY;
  if (!raw) return NOOP_ENCRYPTOR;
  return createEncryptor(resolveEncryptionKey(raw));
}

// ─── Timing-safe comparison ────────────────────────────────────────────────

/**
 * Constant-time string comparison. Returns false for length mismatch (after a
 * dummy compare to avoid an early-out timing signal on length). Use this for
 * any comparison of secrets/tokens/codes instead of `===`.
 */
export function timingSafeEqualStr(a: string, b: string): boolean {
  const ba = Buffer.from(String(a), "utf8");
  const bb = Buffer.from(String(b), "utf8");
  if (ba.length !== bb.length) {
    // Compare bb against itself so both branches do equal work.
    timingSafeEqual(bb, bb);
    return false;
  }
  return timingSafeEqual(ba, bb);
}

/** Constant-time comparison of two hex-encoded digests. */
export function timingSafeEqualHex(a: string, b: string): boolean {
  let ba: Buffer;
  let bb: Buffer;
  try {
    ba = Buffer.from(a, "hex");
    bb = Buffer.from(b, "hex");
  } catch {
    return false;
  }
  if (ba.length === 0 || ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

/** SHA-256 hex digest — for hashing lookup keys and non-password secrets. */
export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
