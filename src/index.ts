/**
 * Radon — a provider-agnostic, database-agnostic authentication engine.
 *
 * This entry point exports the core engine, the adapter contract, all shared
 * types, and the typed error classes. Database adapters live in separate
 * subpath modules (e.g. `radon/adapters/postgres`) so consumers only pull in
 * the driver they actually use.
 */

// Engine
export { Radon, createRadon } from "./engine/radon.js";
export { resolveConfig } from "./engine/config.js";
export {
  generateCode,
  generateToken,
  resolveAlphabet,
  sha256Hasher,
} from "./engine/crypto.js";

// Adapter contract + write DTOs
export type {
  RadonAdapter,
  CreateUserData,
  UpdateUserData,
  LinkIdentityData,
  CreateOneTimeCodeData,
  UpdateOneTimeCodeData,
  CreateSessionData,
} from "./types/adapter.js";

// Entities
export type {
  Metadata,
  CodePurpose,
  RadonUser,
  RadonIdentity,
  RadonOneTimeCode,
  RadonSession,
} from "./types/entities.js";

// Config
export type {
  RadonConfig,
  ResolvedConfig,
  CodeConfig,
  CodeCharset,
  RateLimitConfig,
  SessionConfig,
  Hasher,
} from "./types/config.js";

// Public method inputs/results
export type {
  IssueCodeInput,
  IssueCodeResult,
  VerifyCodeInput,
  VerifyCodeResult,
  ResolveUserInput,
  ResolveUserResult,
  CreateSessionInput,
  CreateSessionResult,
  VerifySessionResult,
  CleanupResult,
} from "./types/results.js";

// Errors
export {
  RadonError,
  RateLimitError,
  CodeNotFoundError,
  CodeExpiredError,
  CodeInvalidError,
  MaxAttemptsError,
  SessionNotFoundError,
  SessionExpiredError,
  UserNotFoundError,
  InvalidConfigError,
} from "./errors.js";
export type { RadonErrorCode } from "./errors.js";
