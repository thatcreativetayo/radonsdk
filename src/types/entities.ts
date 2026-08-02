/**
 * Persisted entities.
 *
 * These are the records adapters store and return. The engine treats every
 * `id` as an opaque string so each database can use its native id strategy
 * (Mongo ObjectId, Postgres serial/uuid, etc.).
 *
 * Security note: adapters never see plaintext codes or session tokens. The
 * engine hashes secrets before they are handed to an adapter, so a database
 * leak never exposes a live credential.
 */

/** Arbitrary consumer-defined data attached to a record. */
export type Metadata = Record<string, unknown>;

/** Purpose discriminator for a one-time code (e.g. "login", "verify-email"). */
export type CodePurpose = string;

/** A user account. `email` may be null for provider-only accounts with no verified address. */
export interface RadonUser {
  id: string;
  email: string | null;
  emailVerified: boolean;
  metadata: Metadata;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * A linked provider account (account-linking model). One user has many
 * identities. This is what makes "find by email OR by provider id" and
 * merge-by-email possible: a verified email can attach a new identity to an
 * existing user instead of creating a duplicate.
 */
export interface RadonIdentity {
  id: string;
  userId: string;
  /** Provider slug, e.g. "google", "github", "email". */
  provider: string;
  /** The user's id *within* that provider (sub, uid, or the email for email-code). */
  providerAccountId: string;
  metadata: Metadata;
  createdAt: Date;
}

/**
 * A one-time code record. `codeHash` is a SHA-256 hash of the plaintext code —
 * the plaintext is returned to the caller once at issue time and never stored.
 * `identifier` is whatever the code is scoped to (usually an email or phone).
 */
export interface RadonOneTimeCode {
  id: string;
  identifier: string;
  codeHash: string;
  purpose: CodePurpose;
  expiresAt: Date;
  /** Failed verification attempts, used to enforce a max-attempts lockout. */
  attempts: number;
  /** Set when the code is successfully consumed (single-use). Null while active. */
  consumedAt: Date | null;
  metadata: Metadata;
  createdAt: Date;
}

/**
 * A session. `tokenHash` is a SHA-256 hash of the opaque session token; the
 * plaintext token is returned to the caller once at creation and never stored.
 */
export interface RadonSession {
  id: string;
  userId: string;
  tokenHash: string;
  expiresAt: Date;
  metadata: Metadata;
  createdAt: Date;
}

// ─── Pro entities (multi-device sessions, refresh, API keys, orgs) ──────────

/**
 * Device/context metadata captured for multi-device session tracking. All
 * fields optional — the consuming app supplies what it can extract from the
 * request (user-agent, IP, a friendly label).
 */
export interface DeviceInfo {
  userAgent?: string;
  ip?: string;
  /** Human label, e.g. "Chrome on macOS". */
  label?: string;
  [key: string]: unknown;
}

/**
 * A refresh-token record. `tokenHash` is a hash of the opaque refresh token.
 * `encryptedToken` optionally holds the AES-256-GCM ciphertext of the token so
 * it can be surfaced again (rarely needed); normally only the hash is used for
 * lookup. Rotation replaces the record and links via `rotatedFrom`.
 */
export interface RadonRefreshToken {
  id: string;
  userId: string;
  tokenHash: string;
  /** Session/family id so rotation can revoke a whole lineage on reuse. */
  familyId: string;
  expiresAt: Date;
  /** Set when this token has been rotated/consumed (single-use). */
  usedAt: Date | null;
  /** Set when explicitly revoked. */
  revokedAt: Date | null;
  device: DeviceInfo;
  metadata: Metadata;
  createdAt: Date;
}

/**
 * An API key record for service-to-service / CLI auth. `keyHash` is a hash of
 * the secret portion; the plaintext is returned once at creation. Tied to a
 * user and/or an org.
 */
export interface RadonApiKey {
  id: string;
  /** Owning user, if any. */
  userId: string | null;
  /** Owning org, if any. */
  orgId: string | null;
  /** Short public prefix shown in dashboards, e.g. "rk_live_ab12". */
  prefix: string;
  keyHash: string;
  name: string;
  scopes: string[];
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
  metadata: Metadata;
  createdAt: Date;
}

/** An organization / workspace / team. */
export interface RadonOrg {
  id: string;
  name: string;
  /** URL-friendly unique identifier. */
  slug: string;
  metadata: Metadata;
  createdAt: Date;
  updatedAt: Date;
}

export type OrgRole = "owner" | "admin" | "member";

/** A user's membership in an org. */
export interface RadonOrgMembership {
  id: string;
  orgId: string;
  userId: string;
  role: OrgRole;
  metadata: Metadata;
  createdAt: Date;
}

/** A pending invitation to join an org. */
export interface RadonOrgInvite {
  id: string;
  orgId: string;
  email: string;
  role: OrgRole;
  /** Hash of the invite token; the plaintext is emailed to the invitee. */
  tokenHash: string;
  invitedByUserId: string | null;
  expiresAt: Date;
  acceptedAt: Date | null;
  metadata: Metadata;
  createdAt: Date;
}
