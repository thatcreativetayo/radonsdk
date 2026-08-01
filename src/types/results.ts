import type { CodePurpose, Metadata, RadonSession, RadonUser } from "./entities.js";

export interface IssueCodeInput {
  /** What the code is scoped to — usually an email or phone number. */
  identifier: string;
  /** Distinguishes codes for different flows (login vs verify-email). Default "default". */
  purpose?: CodePurpose;
  metadata?: Metadata;
  /**
   * Per-call overrides of the engine's code settings. Used by providers that
   * need a different shape than the default numeric code — e.g. the magic-link
   * provider requests a long, high-entropy alphanumeric token.
   */
  overrides?: {
    length?: number;
    /** Explicit alphabet to draw from (overrides the engine's charset). */
    alphabet?: string;
    /** Time-to-live in milliseconds for this specific code. */
    ttlMs?: number;
  };
}

export interface IssueCodeResult {
  /** The plaintext code. Returned once here and never stored — deliver it to the user. */
  code: string;
  expiresAt: Date;
  identifier: string;
  purpose: CodePurpose;
}

export interface VerifyCodeInput {
  identifier: string;
  code: string;
  purpose?: CodePurpose;
}

export interface VerifyCodeResult {
  identifier: string;
  purpose: CodePurpose;
  /** The metadata that was attached to the code at issue time. */
  metadata: Metadata;
}

export interface ResolveUserInput {
  /** Verified email, if this auth method produced one. Drives merge-by-email. */
  email?: string | null;
  /** Whether `email` is verified. Defaults to true (only pass verified emails here). */
  emailVerified?: boolean;
  /** Provider slug, e.g. "google", "email". */
  provider: string;
  /** The user's id within that provider. */
  providerAccountId: string;
  /** Metadata applied to a newly-created user. */
  userMetadata?: Metadata;
  /** Metadata applied to the linked identity. */
  identityMetadata?: Metadata;
}

export interface ResolveUserResult {
  user: RadonUser;
  /** True if a new user was created; false if an existing user was matched. */
  created: boolean;
  /** True if a new identity was linked to the user during this call. */
  linked: boolean;
  /** True if an existing user was matched by email (the merge path). */
  merged: boolean;
}

export interface CreateSessionInput {
  userId: string;
  metadata?: Metadata;
  /** Override the default session TTL for this session, in milliseconds. */
  ttlMs?: number;
}

export interface CreateSessionResult {
  /** The plaintext session token. Returned once here and never stored. */
  token: string;
  session: RadonSession;
}

export interface VerifySessionResult {
  session: RadonSession;
  user: RadonUser;
}

export interface CleanupResult {
  codesDeleted: number;
  sessionsDeleted: number;
}
