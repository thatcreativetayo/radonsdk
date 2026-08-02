import type {
  CodePurpose,
  DeviceInfo,
  Metadata,
  OrgRole,
  RadonApiKey,
  RadonIdentity,
  RadonOneTimeCode,
  RadonOrg,
  RadonOrgInvite,
  RadonOrgMembership,
  RadonRefreshToken,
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

// ─── Pro write DTOs ─────────────────────────────────────────────────────────

export interface CreateRefreshTokenData {
  userId: string;
  tokenHash: string;
  familyId: string;
  expiresAt: Date;
  device?: DeviceInfo;
  metadata?: Metadata;
}

export interface CreateApiKeyData {
  userId: string | null;
  orgId: string | null;
  prefix: string;
  keyHash: string;
  name: string;
  scopes: string[];
  expiresAt: Date | null;
  metadata?: Metadata;
}

export interface CreateOrgData {
  name: string;
  slug: string;
  metadata?: Metadata;
}

export interface CreateMembershipData {
  orgId: string;
  userId: string;
  role: OrgRole;
  metadata?: Metadata;
}

export interface CreateInviteData {
  orgId: string;
  email: string;
  role: OrgRole;
  tokenHash: string;
  invitedByUserId: string | null;
  expiresAt: Date;
  metadata?: Metadata;
}

/** Everything stored for a user, for GDPR export. */
export interface UserDataExport {
  user: RadonUser | null;
  identities: RadonIdentity[];
  sessions: RadonSession[];
  refreshTokens?: RadonRefreshToken[];
  apiKeys?: RadonApiKey[];
  memberships?: RadonOrgMembership[];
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

  // ─── Pro: multi-device session tracking (optional) ─────────────────────
  /** List all sessions for a user (for "active devices" UIs). */
  listUserSessions?(userId: string): Promise<RadonSession[]>;
  /** Delete a single session by its id (revoke one device). */
  deleteSessionById?(sessionId: string): Promise<void>;

  // ─── Pro: refresh tokens (optional) ────────────────────────────────────
  createRefreshToken?(data: CreateRefreshTokenData): Promise<RadonRefreshToken>;
  findRefreshTokenByHash?(tokenHash: string): Promise<RadonRefreshToken | null>;
  /** Mark a refresh token used (rotation) — set usedAt. */
  markRefreshTokenUsed?(id: string, usedAt: Date): Promise<void>;
  /** Revoke a single refresh token by id. */
  revokeRefreshToken?(id: string): Promise<void>;
  /** Revoke every refresh token in a family (reuse-detection response). */
  revokeRefreshTokenFamily?(familyId: string): Promise<void>;
  /** Revoke all refresh tokens for a user. */
  revokeUserRefreshTokens?(userId: string): Promise<void>;
  deleteExpiredRefreshTokens?(now: Date): Promise<number>;

  // ─── Pro: API keys (optional) ──────────────────────────────────────────
  createApiKey?(data: CreateApiKeyData): Promise<RadonApiKey>;
  findApiKeyByHash?(keyHash: string): Promise<RadonApiKey | null>;
  listApiKeys?(owner: { userId?: string; orgId?: string }): Promise<RadonApiKey[]>;
  touchApiKey?(id: string, lastUsedAt: Date): Promise<void>;
  revokeApiKey?(id: string): Promise<void>;

  // ─── Pro: orgs / teams (optional) ──────────────────────────────────────
  createOrg?(data: CreateOrgData): Promise<RadonOrg>;
  findOrgById?(id: string): Promise<RadonOrg | null>;
  findOrgBySlug?(slug: string): Promise<RadonOrg | null>;
  updateOrg?(id: string, patch: { name?: string; metadata?: Metadata }): Promise<RadonOrg>;
  deleteOrg?(id: string): Promise<void>;

  addMember?(data: CreateMembershipData): Promise<RadonOrgMembership>;
  findMembership?(orgId: string, userId: string): Promise<RadonOrgMembership | null>;
  listMembers?(orgId: string): Promise<RadonOrgMembership[]>;
  listUserOrgs?(userId: string): Promise<RadonOrgMembership[]>;
  updateMemberRole?(orgId: string, userId: string, role: OrgRole): Promise<RadonOrgMembership>;
  removeMember?(orgId: string, userId: string): Promise<void>;

  createInvite?(data: CreateInviteData): Promise<RadonOrgInvite>;
  findInviteByHash?(tokenHash: string): Promise<RadonOrgInvite | null>;
  markInviteAccepted?(id: string, acceptedAt: Date): Promise<void>;
  listOrgInvites?(orgId: string): Promise<RadonOrgInvite[]>;
  deleteInvite?(id: string): Promise<void>;

  // ─── Pro: GDPR export + cascade deletion (optional) ────────────────────
  /** Return every stored record for a user (right-to-access / data export). */
  exportUserData?(userId: string): Promise<UserDataExport>;
  /**
   * Fully delete a user and everything owned by them (sessions, codes,
   * identities, refresh tokens, API keys, org memberships) — right-to-erasure.
   * Adapters that can't cascade atomically should delete children before the
   * user row.
   */
  deleteUser?(userId: string): Promise<void>;
}
