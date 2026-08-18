import { createHmac, timingSafeEqual } from "node:crypto";
import { TokenInvalidError } from "../errors.js";

/**
 * Minimal, dependency-free JWT (HS256) implementation.
 *
 * Radon issues stateless session tokens as JWTs so a consuming app can verify a
 * session in its own middleware without a database round-trip. We implement the
 * small slice of the spec we need (HS256 sign/verify with exp/iat/nbf checks)
 * rather than pulling in a JWT library.
 */

export interface JwtClaims {
  /** Subject — the Radon user id. */
  sub: string;
  /** Issued-at (seconds since epoch). */
  iat?: number;
  /** Expiry (seconds since epoch). */
  exp?: number;
  /** Not-before (seconds since epoch). */
  nbf?: number;
  /** Issuer. */
  iss?: string;
  /** Audience. */
  aud?: string;
  /** Any additional custom claims. */
  [key: string]: unknown;
}

const HEADER = { alg: "HS256", typ: "JWT" } as const;

function base64urlEncode(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

function base64urlDecodeToString(input: string): string {
  return Buffer.from(input, "base64url").toString("utf8");
}

function sign(data: string, secret: string): string {
  return createHmac("sha256", secret).update(data).digest("base64url");
}

/** Sign a set of claims into an HS256 JWT string. */
export function signJwt(claims: JwtClaims, secret: string): string {
  if (!secret) throw new Error("A session secret is required to sign tokens.");
  const header = base64urlEncode(JSON.stringify(HEADER));
  const payload = base64urlEncode(JSON.stringify(claims));
  const signingInput = `${header}.${payload}`;
  const signature = sign(signingInput, secret);
  return `${signingInput}.${signature}`;
}

export interface VerifyJwtOptions {
  /** Seconds of clock skew tolerated for exp/nbf checks. Default 0. */
  clockToleranceSec?: number;
  /** Current time in seconds since epoch (injectable for tests). */
  nowSec?: number;
}

/**
 * Verify an HS256 JWT and return its claims. Throws `TokenInvalidError` on any
 * structural, signature, or expiry failure.
 */
export function verifyJwt(
  token: string,
  secret: string,
  options: VerifyJwtOptions = {},
): JwtClaims {
  if (!secret) throw new Error("A session secret is required to verify tokens.");
  const parts = token.split(".");
  if (parts.length !== 3) throw new TokenInvalidError("Malformed token.");
  const [header, payload, signature] = parts as [string, string, string];

  // Verify the header uses the algorithm we expect (guards against alg-swap).
  let parsedHeader: { alg?: string };
  try {
    parsedHeader = JSON.parse(base64urlDecodeToString(header));
  } catch {
    throw new TokenInvalidError("Unreadable token header.");
  }
  if (parsedHeader.alg !== "HS256") {
    throw new TokenInvalidError("Unsupported token algorithm.");
  }

  // Constant-time signature comparison.
  const expected = sign(`${header}.${payload}`, secret);
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new TokenInvalidError("Bad token signature.");
  }

  let claims: JwtClaims;
  try {
    claims = JSON.parse(base64urlDecodeToString(payload));
  } catch {
    throw new TokenInvalidError("Unreadable token payload.");
  }

  const now = options.nowSec ?? Math.floor(Date.now() / 1000);
  const skew = options.clockToleranceSec ?? 0;
  if (typeof claims.exp === "number" && now > claims.exp + skew) {
    throw new TokenInvalidError("Token has expired.");
  }
  if (typeof claims.nbf === "number" && now + skew < claims.nbf) {
    throw new TokenInvalidError("Token is not yet valid.");
  }

  return claims;
}
