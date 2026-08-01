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
