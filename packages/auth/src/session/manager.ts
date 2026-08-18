import { InvalidConfigError } from "../errors.js";
import { type JwtClaims, signJwt, verifyJwt } from "./jwt.js";

export interface SessionManagerOptions {
  /** Secret used to sign/verify JWTs. Keep this out of source control. */
  secret: string;
  /** Session lifetime in seconds. Default 604800 (7 days). */
  expiresInSec?: number;
  /** Optional issuer claim. */
  issuer?: string;
  /** Optional audience claim. */
  audience?: string;
  /** Clock skew tolerance in seconds for verification. Default 0. */
  clockToleranceSec?: number;
  /** Injectable clock (seconds since epoch) for tests. */
  nowSec?: () => number;
}

export interface IssueOptions {
  /** Extra custom claims to embed (e.g. roles, email). */
  claims?: Record<string, unknown>;
  /** Override the default lifetime for this token, in seconds. */
  expiresInSec?: number;
}

export interface SessionToken {
  token: string;
  expiresAt: Date;
}

const DEFAULT_EXPIRES_SEC = 7 * 24 * 60 * 60; // 7 days

/**
 * Issues and verifies stateless JWT session tokens.
 *
 * The token's `sub` is the Radon user id; consuming apps verify it in their own
 * middleware via {@link verifyToken} (also re-exported from the top-level SDK).
 */
export class SessionManager {
  private readonly secret: string;
  private readonly expiresInSec: number;
  private readonly issuer?: string;
  private readonly audience?: string;
  private readonly clockToleranceSec: number;
  private readonly nowSec: () => number;

  constructor(options: SessionManagerOptions) {
    if (!options.secret) {
      throw new InvalidConfigError(
        "session.secret is required. Set it from an environment variable, e.g. process.env.RADON_SECRET.",
      );
    }
    this.secret = options.secret;
    this.expiresInSec = options.expiresInSec ?? DEFAULT_EXPIRES_SEC;
    this.issuer = options.issuer;
    this.audience = options.audience;
    this.clockToleranceSec = options.clockToleranceSec ?? 0;
    this.nowSec = options.nowSec ?? (() => Math.floor(Date.now() / 1000));
  }

  /** Issue a session token for a user. */
  issue(userId: string, options: IssueOptions = {}): SessionToken {
    const iat = this.nowSec();
    const exp = iat + (options.expiresInSec ?? this.expiresInSec);
    const claims: JwtClaims = {
      sub: userId,
      iat,
      exp,
      ...(this.issuer ? { iss: this.issuer } : {}),
      ...(this.audience ? { aud: this.audience } : {}),
      ...(options.claims ?? {}),
    };
    return { token: signJwt(claims, this.secret), expiresAt: new Date(exp * 1000) };
  }

  /** Verify a session token and return its claims. Throws `TokenInvalidError` on failure. */
  verify(token: string): JwtClaims {
    return verifyJwt(token, this.secret, {
      clockToleranceSec: this.clockToleranceSec,
      nowSec: this.nowSec(),
    });
  }
}

/**
 * Standalone token verifier for consuming-app middleware — no SDK instance
 * required, just the same secret. Returns claims or throws `TokenInvalidError`.
 */
export function verifyToken(
  token: string,
  secret: string,
  options?: { clockToleranceSec?: number },
): JwtClaims {
  return verifyJwt(token, secret, options);
}
