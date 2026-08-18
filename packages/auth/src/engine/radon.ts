import {
  CodeExpiredError,
  CodeInvalidError,
  CodeNotFoundError,
  MaxAttemptsError,
  RateLimitError,
  SessionExpiredError,
  SessionNotFoundError,
  UserNotFoundError,
} from "../errors.js";
import type { RadonAdapter } from "../types/adapter.js";
import type { RadonConfig, ResolvedConfig } from "../types/config.js";
import type { RadonSession, RadonUser } from "../types/entities.js";
import type {
  CleanupResult,
  CreateSessionInput,
  CreateSessionResult,
  IssueCodeInput,
  IssueCodeResult,
  ResolveUserInput,
  ResolveUserResult,
  VerifyCodeInput,
  VerifyCodeResult,
  VerifySessionResult,
} from "../types/results.js";
import { resolveConfig } from "./config.js";
import { generateCode, generateToken } from "./crypto.js";

const DEFAULT_PURPOSE = "default";

/**
 * The provider-agnostic auth engine.
 *
 * Holds all security logic (code generation, hashing, rate limiting, single-use
 * invalidation, session lifecycle) and delegates persistence to a `RadonAdapter`.
 * Auth *providers* (email code, OAuth, etc.) are built on top of these
 * primitives.
 *
 * Most consumers use the higher-level {@link Radon} SDK, which wraps this engine
 * with concrete providers, email senders, and JWT sessions. Use `RadonEngine`
 * directly for lower-level control.
 */
export class RadonEngine {
  private readonly cfg: ResolvedConfig;

  constructor(config: RadonConfig) {
    this.cfg = resolveConfig(config);
  }

  /** The resolved configuration (all defaults applied). Read-only. */
  get config(): ResolvedConfig {
    return this.cfg;
  }

  /** The underlying adapter, exposed for advanced/direct use. */
  get adapter(): RadonAdapter {
    return this.cfg.adapter;
  }

  /** Run optional adapter setup (e.g. create tables, open pools). */
  async init(): Promise<void> {
    await this.cfg.adapter.init?.();
  }

  /** Run optional adapter teardown (e.g. close pools). */
  async close(): Promise<void> {
    await this.cfg.adapter.close?.();
  }

  // ─── One-time codes ─────────────────────────────────────────────────────

  /**
   * Issue a fresh one-time code for `identifier`.
   *
   * Enforces the rate limit, invalidates any previously-active code for the
   * same (identifier, purpose) so only the newest code is valid, stores only
   * the hash, and returns the plaintext code exactly once.
   */
  async issueCode(input: IssueCodeInput): Promise<IssueCodeResult> {
    const { adapter, code: codeCfg, rateLimit, hasher, now } = this.cfg;
    const identifier = input.identifier;
    const purpose = input.purpose ?? DEFAULT_PURPOSE;
    const current = now();

    // Rate limit: count issuances in the trailing window.
    const windowStart = new Date(current.getTime() - rateLimit.windowMs);
    const recent = await adapter.countOneTimeCodes(identifier, purpose, windowStart);
    if (recent >= rateLimit.maxPerWindow) {
      // Conservative retry hint: a full window from now.
      throw new RateLimitError(rateLimit.windowMs);
    }

    // Single active code per (identifier, purpose): retire older ones.
    await adapter.invalidateOneTimeCodes(identifier, purpose);

    const length = input.overrides?.length ?? codeCfg.length;
    const alphabet = input.overrides?.alphabet ?? codeCfg.alphabet;
    const ttlMs = input.overrides?.ttlMs ?? codeCfg.ttlMs;
    const code = generateCode(length, alphabet);
    const expiresAt = new Date(current.getTime() + ttlMs);

    await adapter.createOneTimeCode({
      identifier,
      codeHash: hasher.hash(code),
      purpose,
      expiresAt,
      createdAt: current,
      metadata: input.metadata ?? {},
    });

    return { code, expiresAt, identifier, purpose };
  }

  /**
   * Verify a submitted code against the active code for `identifier`.
   *
   * On success the code is consumed (single-use). On an incorrect guess the
   * attempt counter is incremented and, once `maxAttempts` is reached, the code
   * is locked. Throws a typed error for every failure mode.
   */
  async verifyCode(input: VerifyCodeInput): Promise<VerifyCodeResult> {
    const { adapter, code: codeCfg, hasher, now } = this.cfg;
    const identifier = input.identifier;
    const purpose = input.purpose ?? DEFAULT_PURPOSE;
    const current = now();

    const record = await adapter.findActiveOneTimeCode(identifier, purpose);
    if (!record) throw new CodeNotFoundError();

    if (record.consumedAt) throw new CodeNotFoundError();
    if (record.expiresAt.getTime() <= current.getTime()) {
      throw new CodeExpiredError();
    }
    if (record.attempts >= codeCfg.maxAttempts) {
      throw new MaxAttemptsError();
    }

    if (!hasher.verify(input.code, record.codeHash)) {
      const attempts = record.attempts + 1;
      await adapter.updateOneTimeCode(record.id, { attempts });
      const remaining = Math.max(0, codeCfg.maxAttempts - attempts);
      if (remaining === 0) throw new MaxAttemptsError();
      throw new CodeInvalidError(remaining);
    }

    // Correct: consume it (single-use).
    await adapter.updateOneTimeCode(record.id, { consumedAt: current });

    return { identifier, purpose, metadata: record.metadata };
  }

  // ─── Users & merge-by-email ─────────────────────────────────────────────

  /**
   * Resolve an authenticated principal to a Radon user, creating/linking as
   * needed. This is the generalized merge-by-email pattern usable by any auth
   * method that yields a (provider, providerAccountId) and optionally a
   * verified email.
   *
   * Resolution order:
   *   1. Match by (provider, providerAccountId) → existing identity, return its user.
   *   2. Else, if a verified email is given, match by email → link this new
   *      identity onto that user (the merge), promoting emailVerified.
   *   3. Else, create a new user and link the identity.
   */
  async resolveUser(input: ResolveUserInput): Promise<ResolveUserResult> {
    const { adapter } = this.cfg;
    const email = normalizeEmail(input.email);
    const emailVerified = input.emailVerified ?? true;

    // 1. Known identity?
    const byProvider = await adapter.findUserByProvider(
      input.provider,
      input.providerAccountId,
    );
    if (byProvider) {
      return { user: byProvider, created: false, linked: false, merged: false };
    }

    // 2. Merge by verified email.
    if (email && emailVerified) {
      const byEmail = await adapter.findUserByEmail(email);
      if (byEmail) {
        await adapter.linkIdentity({
          userId: byEmail.id,
          provider: input.provider,
          providerAccountId: input.providerAccountId,
          metadata: input.identityMetadata ?? {},
        });
        // Promote verification if it wasn't already set.
        const user = byEmail.emailVerified
          ? byEmail
          : await adapter.updateUser(byEmail.id, { emailVerified: true });
        return { user, created: false, linked: true, merged: true };
      }
    }

    // 3. Brand-new user.
    const user = await adapter.createUser({
      email,
      emailVerified: email ? emailVerified : false,
      metadata: input.userMetadata ?? {},
    });
    await adapter.linkIdentity({
      userId: user.id,
      provider: input.provider,
      providerAccountId: input.providerAccountId,
      metadata: input.identityMetadata ?? {},
    });
    this.cfg.onEvent?.({ type: "user.created", userId: user.id });
    return { user, created: true, linked: true, merged: false };
  }

  /** Fetch a user by id, or throw if not found. */
  async getUser(id: string): Promise<RadonUser> {
    const user = await this.cfg.adapter.findUserById(id);
    if (!user) throw new UserNotFoundError();
    return user;
  }

  // ─── Sessions ───────────────────────────────────────────────────────────

  /** Create a session for a user and return the plaintext token exactly once. */
  async createSession(input: CreateSessionInput): Promise<CreateSessionResult> {
    const { adapter, session: sessionCfg, hasher, now } = this.cfg;
    const token = generateToken(sessionCfg.tokenBytes);
    const ttlMs = input.ttlMs ?? sessionCfg.ttlMs;
    const expiresAt = new Date(now().getTime() + ttlMs);

    const session = await adapter.createSession({
      userId: input.userId,
      tokenHash: hasher.hash(token),
      expiresAt,
      metadata: input.metadata ?? {},
    });

    this.cfg.onEvent?.({ type: "session.created", userId: input.userId, sessionId: session.id });
    return { token, session };
  }

  /**
   * Verify a session token, returning the session and its user. Expired
   * sessions are deleted on read (lazy cleanup) and throw. Throws typed errors
   * for missing/expired sessions.
   */
  async verifySession(token: string): Promise<VerifySessionResult> {
    const { adapter, hasher, now } = this.cfg;
    const tokenHash = hasher.hash(token);
    const session = await adapter.findSessionByTokenHash(tokenHash);
    if (!session) throw new SessionNotFoundError();

    if (session.expiresAt.getTime() <= now().getTime()) {
      await adapter.deleteSession(tokenHash);
      throw new SessionExpiredError();
    }

    const user = await adapter.findUserById(session.userId);
    if (!user) {
      // Orphaned session — clean it up and treat as not found.
      await adapter.deleteSession(tokenHash);
      throw new SessionNotFoundError();
    }

    return { session, user };
  }

  /** Revoke a single session by its plaintext token. */
  async revokeSession(token: string): Promise<void> {
    const { adapter, hasher } = this.cfg;
    await adapter.deleteSession(hasher.hash(token));
  }

  /** Revoke every session belonging to a user (e.g. "log out everywhere"). */
  async revokeUserSessions(userId: string): Promise<void> {
    await this.cfg.adapter.deleteUserSessions(userId);
  }

  // ─── Maintenance ──────────────────────────────────────────────────────

  /** Delete expired codes and sessions. Safe to run periodically. */
  async cleanup(): Promise<CleanupResult> {
    const { adapter, now } = this.cfg;
    const current = now();
    const [codesDeleted, sessionsDeleted] = await Promise.all([
      adapter.deleteExpiredOneTimeCodes(current),
      adapter.deleteExpiredSessions(current),
    ]);
    return { codesDeleted, sessionsDeleted };
  }
}

function normalizeEmail(email: string | null | undefined): string | null {
  if (email == null) return null;
  const trimmed = email.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

/** Convenience factory for the low-level engine. Equivalent to `new RadonEngine(config)`. */
export function createEngine(config: RadonConfig): RadonEngine {
  return new RadonEngine(config);
}
