import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { base32Decode, base32Encode } from "./base32.js";

/**
 * TOTP core (RFC 6238 / HOTP RFC 4226), compatible with Google Authenticator,
 * Authy, 1Password, etc. Built on `node:crypto` only.
 */

export interface TotpOptions {
  /** Number of digits in the code. Default 6. */
  digits?: number;
  /** Time step in seconds. Default 30. */
  period?: number;
  /** HMAC algorithm. Default "sha1" (what authenticator apps expect). */
  algorithm?: "sha1" | "sha256" | "sha512";
}

const DEFAULTS = { digits: 6, period: 30, algorithm: "sha1" as const };

/** Generate a new random base32 TOTP secret (default 20 bytes / 160 bits). */
export function generateSecret(bytes = 20): string {
  return base32Encode(randomBytes(bytes));
}

/** Merge options over defaults, ignoring explicit `undefined` fields. */
function resolve(options: TotpOptions): Required<TotpOptions> {
  return {
    digits: options.digits ?? DEFAULTS.digits,
    period: options.period ?? DEFAULTS.period,
    algorithm: options.algorithm ?? DEFAULTS.algorithm,
  };
}

/** Compute the TOTP code for a given time (ms since epoch). */
export function generateTotp(
  secret: string,
  atMs: number = Date.now(),
  options: TotpOptions = {},
): string {
  const { digits, period, algorithm } = resolve(options);
  const counter = Math.floor(atMs / 1000 / period);
  return hotp(secret, counter, digits, algorithm);
}

/**
 * Verify a submitted TOTP code, allowing +/- `window` steps of clock drift.
 * Comparison is constant-time. Returns true if any step in the window matches.
 */
export function verifyTotp(
  secret: string,
  token: string,
  options: TotpOptions & { window?: number; atMs?: number } = {},
): boolean {
  const { digits, period, algorithm } = resolve(options);
  const window = options.window ?? 1;
  const atMs = options.atMs ?? Date.now();
  const counter = Math.floor(atMs / 1000 / period);

  const cleaned = token.replace(/\s+/g, "");
  if (cleaned.length !== digits) return false;

  for (let offset = -window; offset <= window; offset++) {
    const candidate = hotp(secret, counter + offset, digits, algorithm);
    if (constantTimeEqual(candidate, cleaned)) return true;
  }
  return false;
}

/** Build an otpauth:// URI for QR-code provisioning in authenticator apps. */
export function otpauthUri(input: {
  secret: string;
  accountName: string;
  issuer: string;
  digits?: number;
  period?: number;
  algorithm?: "sha1" | "sha256" | "sha512";
}): string {
  // Coalesce each field so an explicit `undefined` doesn't clobber the default.
  const digits = input.digits ?? DEFAULTS.digits;
  const period = input.period ?? DEFAULTS.period;
  const algorithm = input.algorithm ?? DEFAULTS.algorithm;
  const label = `${encodeURIComponent(input.issuer)}:${encodeURIComponent(input.accountName)}`;
  const params = new URLSearchParams({
    secret: input.secret,
    issuer: input.issuer,
    algorithm: algorithm.toUpperCase(),
    digits: String(digits),
    period: String(period),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

// ─── HOTP (RFC 4226) ────────────────────────────────────────────────────────
function hotp(
  secret: string,
  counter: number,
  digits: number,
  algorithm: "sha1" | "sha256" | "sha512",
): string {
  const key = base32Decode(secret);
  const buf = Buffer.alloc(8);
  // 64-bit big-endian counter.
  buf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  buf.writeUInt32BE(counter >>> 0, 4);

  const digest = createHmac(algorithm, key).update(buf).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary =
    ((digest[offset]! & 0x7f) << 24) |
    ((digest[offset + 1]! & 0xff) << 16) |
    ((digest[offset + 2]! & 0xff) << 8) |
    (digest[offset + 3]! & 0xff);

  const otp = (binary % 10 ** digits).toString().padStart(digits, "0");
  return otp;
}

function constantTimeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}
