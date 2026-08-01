import type {
  CodePurpose,
  Metadata,
  RadonIdentity,
  RadonOneTimeCode,
  RadonSession,
  RadonUser,
} from "./entities.js";

/**
 * Input shapes for adapter writes.
 *
 * These deliberately omit `id`, `createdAt`, and `updatedAt`: the adapter is
 * responsible for generating ids and timestamps using its database's native
 * facilities, then returning the fully-populated entity.
 */

export interface CreateUserData {
  email: string | null;
  emailVerified: boolean;
  metadata?: Metadata;
}

/** A partial update. Only provided keys are changed. */
export interface UpdateUserData {
  email?: string | null;
  emailVerified?: boolean;
  metadata?: Metadata;
}

export interface LinkIdentityData {
  userId: string;
  provider: string;
  providerAccountId: string;
  metadata?: Metadata;
}

export interface CreateOneTimeCodeData {
  identifier: string;
  codeHash: string;
  purpose: CodePurpose;
  expiresAt: Date;
  /**
   * Creation instant, stamped by the engine (not the adapter's DB clock).
   * Rate limiting compares this against a window boundary, so it must come from
   * the engine's single clock rather than a possibly-skewed database clock.
   * Adapters must persist this value verbatim, not substitute `NOW()`.
   */
  createdAt: Date;
  metadata?: Metadata;
}

/** Fields an adapter may be asked to patch on a one-time code. */
export interface UpdateOneTimeCodeData {
  attempts?: number;
  consumedAt?: Date | null;
}

export interface CreateSessionData {
  userId: string;
  tokenHash: string;
  expiresAt: Date;
  metadata?: Metadata;
}

/**
 * The database contract.
 *
 * Any storage backend that implements this interface can power the Radon
 * engine. The design principles:
 *
 *  1. Adapters are dumb persistence. All security logic (code generation,
 *     hashing, constant-time comparison, expiry math, rate-limit decisions)
 *     lives in the engine. Adapters only store and fetch opaque records.
 *
 *  2. The contract exposes *behavior*, not storage layout. A document store
 *     can embed identities in the user document; a relational store can use a
 *     join table. The engine never observes the difference.
 *
 *  3. No cross-entity transactions are required. The engine orders writes so
 *     each operation is safe on its own, which lets REST-style backends
 *     (Firestore, Supabase) implement the contract without native transactions.
 *
 * Adapters should throw on genuine I/O errors and return `null` (or an empty
 * array / a count of 0) for "not found", never throw for absence.
 */
export interface RadonAdapter {
  /** Optional one-time setup (open pools, create tables). Called by the engine's `init()`. */
  init?(): Promise<void>;
  /** Optional teardown (close pools/connections). Called by the engine's `close()`. */
  close?(): Promise<void>;

  // ─── Users ────────────────────────────────────────────────────────────
  findUserById(id: string): Promise<RadonUser | null>;
  findUserByEmail(email: string): Promise<RadonUser | null>;
  findUserByProvider(
    provider: string,
    providerAccountId: string,
  ): Promise<RadonUser | null>;
  createUser(data: CreateUserData): Promise<RadonUser>;
  updateUser(id: string, patch: UpdateUserData): Promise<RadonUser>;

  // ─── Identities (account linking → powers merge-by-email) ─────────────
  linkIdentity(data: LinkIdentityData): Promise<RadonIdentity>;
  listIdentities(userId: string): Promise<RadonIdentity[]>;

  // ─── One-time codes ───────────────────────────────────────────────────
  createOneTimeCode(data: CreateOneTimeCodeData): Promise<RadonOneTimeCode>;
  /**
   * The most recent *unconsumed* code for (identifier, purpose), or null.
   *
   * Do NOT filter by expiry here — return the latest unconsumed code even if
   * expired. The engine owns expiry semantics so it can raise a distinct
   * "expired" error rather than a generic "not found", consistently across
   * every backend.
   */
  findActiveOneTimeCode(
    identifier: string,
    purpose: CodePurpose,
  ): Promise<RadonOneTimeCode | null>;
  /** Patch a code (increment attempts, or mark consumed). Returns the updated record, or null if it no longer exists. */
  updateOneTimeCode(
    id: string,
    patch: UpdateOneTimeCodeData,
  ): Promise<RadonOneTimeCode | null>;
  /** Invalidate every currently-active code for (identifier, purpose). Used when re-issuing so only the newest code is valid. */
  invalidateOneTimeCodes(
    identifier: string,
    purpose: CodePurpose,
  ): Promise<void>;
  /** Count codes created for (identifier, purpose) at or after `since`. Powers rate limiting. */
  countOneTimeCodes(
    identifier: string,
    purpose: CodePurpose,
    since: Date,
  ): Promise<number>;
  /** Delete codes that expired before `now`. Returns the number removed. */
  deleteExpiredOneTimeCodes(now: Date): Promise<number>;

  // ─── Sessions ─────────────────────────────────────────────────────────
  createSession(data: CreateSessionData): Promise<RadonSession>;
  findSessionByTokenHash(tokenHash: string): Promise<RadonSession | null>;
  deleteSession(tokenHash: string): Promise<void>;
  deleteUserSessions(userId: string): Promise<void>;
  /** Delete sessions that expired before `now`. Returns the number removed. */
  deleteExpiredSessions(now: Date): Promise<number>;
}
