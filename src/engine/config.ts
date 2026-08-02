import { InvalidConfigError } from "../errors.js";
import type { RadonConfig, ResolvedConfig } from "../types/config.js";
import { resolveAlphabet, sha256Hasher } from "./crypto.js";

const DEFAULTS = {
  code: {
    length: 6,
    charset: "numeric" as const,
    ttlMs: 10 * 60 * 1000, // 10 minutes
    maxAttempts: 5,
  },
  rateLimit: {
    maxPerWindow: 3,
    windowMs: 10 * 60 * 1000, // 10 minutes
  },
  session: {
    ttlMs: 30 * 24 * 60 * 60 * 1000, // 30 days
    tokenBytes: 32,
  },
};

/** Apply defaults and validate a user-supplied config into a resolved form. */
export function resolveConfig(config: RadonConfig): ResolvedConfig {
  if (!config || !config.adapter) {
    throw new InvalidConfigError("A `adapter` is required.");
  }

  const code = { ...DEFAULTS.code, ...config.code };
  const rateLimit = { ...DEFAULTS.rateLimit, ...config.rateLimit };
  const session = { ...DEFAULTS.session, ...config.session };
  const alphabet = resolveAlphabet(code.charset, config.code?.alphabet);

  if (code.length < 1) {
    throw new InvalidConfigError("code.length must be >= 1.");
  }
  if (alphabet.length < 2) {
    throw new InvalidConfigError("code alphabet must have at least 2 characters.");
  }
  if (code.ttlMs <= 0) {
    throw new InvalidConfigError("code.ttlMs must be > 0.");
  }
  if (code.maxAttempts < 1) {
    throw new InvalidConfigError("code.maxAttempts must be >= 1.");
  }
  if (rateLimit.maxPerWindow < 1) {
    throw new InvalidConfigError("rateLimit.maxPerWindow must be >= 1.");
  }
  if (rateLimit.windowMs <= 0) {
    throw new InvalidConfigError("rateLimit.windowMs must be > 0.");
  }
  if (session.ttlMs <= 0) {
    throw new InvalidConfigError("session.ttlMs must be > 0.");
  }
  if (session.tokenBytes < 16) {
    throw new InvalidConfigError("session.tokenBytes must be >= 16 for adequate entropy.");
  }

  return {
    adapter: config.adapter,
    code: { ...code, alphabet },
    rateLimit,
    session,
    hasher: config.hasher ?? sha256Hasher,
    now: config.now ?? (() => new Date()),
    onEvent: config.onEvent,
  };
}
