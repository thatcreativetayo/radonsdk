import type { RadonAdapter } from "./adapter.js";

/** Alphabet used when generating codes. */
export type CodeCharset = "numeric" | "alphanumeric" | "alphabetic";

export interface CodeConfig {
  /** Number of characters in a generated code. Default 6. */
  length?: number;
  /** Character set to draw from. Default "numeric". */
  charset?: CodeCharset;
  /** Explicit alphabet, overrides `charset` if provided. */
  alphabet?: string;
  /** Milliseconds a code stays valid. Default 600_000 (10 minutes). */
  ttlMs?: number;
  /** Max failed verification attempts before a code is locked. Default 5. */
  maxAttempts?: number;
}

export interface RateLimitConfig {
  /** Max code issuances per identifier per window. Default 3. */
  maxPerWindow?: number;
  /** Rate-limit window in milliseconds. Default 600_000 (10 minutes). */
  windowMs?: number;
}

export interface SessionConfig {
  /** Milliseconds a session stays valid. Default 2_592_000_000 (30 days). */
  ttlMs?: number;
  /** Number of random bytes in a session token. Default 32. */
  tokenBytes?: number;
}

/**
 * A pluggable hasher for codes and session tokens. Defaults to SHA-256.
 * Codes and tokens are high-entropy single-use secrets, so a fast hash with
 * constant-time comparison is appropriate (not a password KDF).
 */
export interface Hasher {
  hash(value: string): string;
  /** Constant-time comparison of a plaintext value against a stored hash. */
  verify(value: string, hash: string): boolean;
}

export interface RadonConfig {
  /** The storage backend. Required. */
  adapter: RadonAdapter;
  code?: CodeConfig;
  rateLimit?: RateLimitConfig;
  session?: SessionConfig;
  /** Override the hasher used for codes/tokens. Defaults to SHA-256. */
  hasher?: Hasher;
  /** Injectable clock, primarily for testing. Defaults to `() => new Date()`. */
  now?: () => Date;
  /**
   * Optional low-level lifecycle hook. The SDK wires this to its event bus so
   * `user.created` / `session.created` fire uniformly across all providers.
   * Fire-and-forget; failures here must not break auth.
   */
  onEvent?: (event: EngineEvent) => void;
}

/** Low-level engine lifecycle events (a subset of the SDK's event map). */
export type EngineEvent =
  | { type: "user.created"; userId: string }
  | { type: "session.created"; userId: string; sessionId: string };

/** Fully-resolved config with all defaults applied. */
export interface ResolvedConfig {
  adapter: RadonAdapter;
  code: Required<Omit<CodeConfig, "alphabet">> & { alphabet: string };
  rateLimit: Required<RateLimitConfig>;
  session: Required<SessionConfig>;
  hasher: Hasher;
  now: () => Date;
  onEvent?: (event: EngineEvent) => void;
}
