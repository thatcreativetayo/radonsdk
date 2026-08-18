/**
 * Radon — provider-agnostic, database-agnostic authentication.
 *
 * The top-level {@link Radon} SDK is the primary entry point: it wraps the core
 * engine with concrete auth providers, email senders, and JWT sessions.
 *
 * Database adapters (`radon/adapters/*`), email senders (`radon/senders/*`), and
 * framework integrations (`radon/integrations/*`) live in separate subpath
 * modules so you only pull in what you use.
 */

// ─── Top-level SDK (primary API) ──────────────────────────────────────────
export { Radon, createRadon } from "./sdk/radon.js";
export type {
  RadonSdkConfig,
  ProvidersConfig,
  SdkSessionConfig,
  EmailCodeConfig,
  MagicLinkConfig,
  EmailPasswordConfig,
  GoogleConfig,
} from "./sdk/config.js";

// ─── Low-level engine (advanced use) ──────────────────────────────────────
export { RadonEngine, createEngine } from "./engine/radon.js";
export { resolveConfig } from "./engine/config.js";
export {
  generateCode,
  generateToken,
  resolveAlphabet,
  sha256Hasher,
} from "./engine/crypto.js";

// ─── Sessions ──────────────────────────────────────────────────────────────
export { SessionManager, verifyToken } from "./session/manager.js";
export type {
  SessionManagerOptions,
  IssueOptions,
  SessionToken,
} from "./session/manager.js";
export { signJwt, verifyJwt } from "./session/jwt.js";
export type { JwtClaims, VerifyJwtOptions } from "./session/jwt.js";

// ─── Providers (types + the classes, for direct use) ──────────────────────
export { EmailCodeProvider } from "./providers/email-code.js";
export { MagicLinkProvider } from "./providers/magic-link.js";
export { EmailPasswordProvider } from "./providers/email-password.js";
export { GoogleProvider } from "./providers/google.js";
export type { GoogleProfile } from "./providers/google.js";
export { bcryptHasher } from "./providers/password-hasher.js";
export type { PasswordHasher } from "./providers/password-hasher.js";
export {
  defaultCodeTemplate,
  defaultLinkTemplate,
  defaultResetTemplate,
} from "./providers/templates.js";
export type { CodeTemplate, LinkTemplate } from "./providers/templates.js";

// ─── Email senders (abstraction + combinator; transports are subpaths) ────
export type {
  EmailSender,
  EmailMessage,
  SendResult,
  BaseSenderOptions,
} from "./senders/types.js";
export { multiSender } from "./senders/multi.js";
export type { MultiSenderOptions } from "./senders/multi.js";

// ─── Adapter contract + entities + config ─────────────────────────────────
export type {
  RadonAdapter,
  CreateUserData,
  UpdateUserData,
  LinkIdentityData,
  CreateOneTimeCodeData,
  UpdateOneTimeCodeData,
  CreateSessionData,
  CreateRefreshTokenData,
  CreateApiKeyData,
  CreateOrgData,
  CreateMembershipData,
  CreateInviteData,
  UserDataExport,
} from "./types/adapter.js";
export type {
  Metadata,
  CodePurpose,
  RadonUser,
  RadonIdentity,
  RadonOneTimeCode,
  RadonSession,
} from "./types/entities.js";
export type {
  RadonConfig,
  ResolvedConfig,
  CodeConfig,
  CodeCharset,
  RateLimitConfig,
  SessionConfig,
  Hasher,
} from "./types/config.js";

// ─── Errors ──────────────────────────────────────────────────────────────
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
  InvalidCredentialsError,
  EmailExistsError,
  PasswordNotSetError,
  WeakPasswordError,
  TokenInvalidError,
  OAuthError,
  EmailSendError,
  ProviderNotConfiguredError,
  LicenseRequiredError,
  LicenseInvalidError,
  SmsSendError,
  WebAuthnError,
  TotpError,
  AdapterCapabilityError,
  ApiKeyInvalidError,
  RefreshTokenInvalidError,
  OrgError,
  NotAuthorizedError,
  EncryptionRequiredError,
} from "./errors.js";
export type { RadonErrorCode } from "./errors.js";

// ─── Pro config types (the classes/impls live under radon/pro/*) ──────────
export type {
  OAuthProviderConfig,
  PhoneOtpConfig,
  TotpConfig,
  WebAuthnConfig,
  RefreshConfig,
  ApiKeysConfig,
  SessionsConfig,
  OrgsConfig,
  AccountConfig,
  LicenseConfig,
} from "./sdk/config.js";

// ─── Pro entity types (records adapters store) ────────────────────────────
export type {
  RadonRefreshToken,
  RadonApiKey,
  RadonOrg,
  RadonOrgMembership,
  RadonOrgInvite,
  OrgRole,
  DeviceInfo,
} from "./types/entities.js";
