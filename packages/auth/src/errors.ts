/**
 * Typed errors thrown by the engine. Each carries a stable `code` string so
 * consumers can branch on failure kind without matching on message text.
 */

export type RadonErrorCode =
  | "rate_limit_exceeded"
  | "code_not_found"
  | "code_expired"
  | "code_invalid"
  | "max_attempts_exceeded"
  | "session_not_found"
  | "session_expired"
  | "user_not_found"
  | "invalid_config"
  | "invalid_credentials"
  | "email_exists"
  | "password_not_set"
  | "weak_password"
  | "token_invalid"
  | "oauth_error"
  | "email_send_failed"
  | "provider_not_configured"
  | "license_required"
  | "license_invalid"
  | "sms_send_failed"
  | "webauthn_error"
  | "totp_error"
  | "adapter_capability"
  | "api_key_invalid"
  | "refresh_token_invalid"
  | "org_error"
  | "not_authorized"
  | "encryption_required";

export class RadonError extends Error {
  readonly code: RadonErrorCode;
  constructor(code: RadonErrorCode, message: string) {
    super(message);
    this.name = "RadonError";
    this.code = code;
    // Restore prototype chain for instanceof across transpile targets.
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class RateLimitError extends RadonError {
  /** Milliseconds until the caller may retry. */
  readonly retryAfterMs: number;
  constructor(retryAfterMs: number) {
    super(
      "rate_limit_exceeded",
      `Rate limit exceeded. Retry in ${Math.ceil(retryAfterMs / 1000)}s.`,
    );
    this.name = "RateLimitError";
    this.retryAfterMs = retryAfterMs;
  }
}

export class CodeNotFoundError extends RadonError {
  constructor() {
    super("code_not_found", "No active code found for this identifier.");
    this.name = "CodeNotFoundError";
  }
}

export class CodeExpiredError extends RadonError {
  constructor() {
    super("code_expired", "The code has expired.");
    this.name = "CodeExpiredError";
  }
}

export class CodeInvalidError extends RadonError {
  /** Remaining attempts before lockout, if known. */
  readonly attemptsRemaining?: number;
  constructor(attemptsRemaining?: number) {
    super("code_invalid", "The code is incorrect.");
    this.name = "CodeInvalidError";
    this.attemptsRemaining = attemptsRemaining;
  }
}

export class MaxAttemptsError extends RadonError {
  constructor() {
    super(
      "max_attempts_exceeded",
      "Too many incorrect attempts. Request a new code.",
    );
    this.name = "MaxAttemptsError";
  }
}

export class SessionNotFoundError extends RadonError {
  constructor() {
    super("session_not_found", "Session not found.");
    this.name = "SessionNotFoundError";
  }
}

export class SessionExpiredError extends RadonError {
  constructor() {
    super("session_expired", "The session has expired.");
    this.name = "SessionExpiredError";
  }
}

export class UserNotFoundError extends RadonError {
  constructor() {
    super("user_not_found", "User not found.");
    this.name = "UserNotFoundError";
  }
}

export class InvalidConfigError extends RadonError {
  constructor(message: string) {
    super("invalid_config", message);
    this.name = "InvalidConfigError";
  }
}

export class InvalidCredentialsError extends RadonError {
  constructor() {
    super("invalid_credentials", "Invalid email or password.");
    this.name = "InvalidCredentialsError";
  }
}

export class EmailExistsError extends RadonError {
  constructor() {
    super("email_exists", "An account with this email already exists.");
    this.name = "EmailExistsError";
  }
}

export class PasswordNotSetError extends RadonError {
  constructor() {
    super(
      "password_not_set",
      "This account has no password set. Use another sign-in method.",
    );
    this.name = "PasswordNotSetError";
  }
}

export class WeakPasswordError extends RadonError {
  constructor(message = "Password does not meet the minimum requirements.") {
    super("weak_password", message);
    this.name = "WeakPasswordError";
  }
}

export class TokenInvalidError extends RadonError {
  constructor(message = "The token is invalid or has expired.") {
    super("token_invalid", message);
    this.name = "TokenInvalidError";
  }
}

export class OAuthError extends RadonError {
  constructor(message: string) {
    super("oauth_error", message);
    this.name = "OAuthError";
  }
}

export class EmailSendError extends RadonError {
  /** The underlying transport error, if any. */
  readonly sendCause?: unknown;
  constructor(message: string, sendCause?: unknown) {
    super("email_send_failed", message);
    this.name = "EmailSendError";
    this.sendCause = sendCause;
  }
}

export class ProviderNotConfiguredError extends RadonError {
  constructor(provider: string) {
    super(
      "provider_not_configured",
      `The "${provider}" provider is not configured. Add it to the Radon constructor.`,
    );
    this.name = "ProviderNotConfiguredError";
  }
}

const BUY_URL = "https://radon.dev/pro";

export class LicenseRequiredError extends RadonError {
  constructor(feature: string) {
    super(
      "license_required",
      `"${feature}" is a Radon Pro feature and requires a license. ` +
        `Set \`licenseKey\` in the Radon config and call \`await auth.init()\`. ` +
        `Get a license at ${BUY_URL}.`,
    );
    this.name = "LicenseRequiredError";
  }
}

export class LicenseInvalidError extends RadonError {
  constructor(reason: string) {
    super(
      "license_invalid",
      `Your Radon Pro license could not be verified: ${reason}. ` +
        `Check the key, or get one at ${BUY_URL}.`,
    );
    this.name = "LicenseInvalidError";
  }
}

export class SmsSendError extends RadonError {
  /** The underlying transport error, if any. */
  readonly sendCause?: unknown;
  constructor(message: string, sendCause?: unknown) {
    super("sms_send_failed", message);
    this.name = "SmsSendError";
    this.sendCause = sendCause;
  }
}

export class WebAuthnError extends RadonError {
  constructor(message: string) {
    super("webauthn_error", message);
    this.name = "WebAuthnError";
  }
}

export class TotpError extends RadonError {
  constructor(message: string) {
    super("totp_error", message);
    this.name = "TotpError";
  }
}

export class AdapterCapabilityError extends RadonError {
  constructor(method: string, feature: string) {
    super(
      "adapter_capability",
      `This feature ("${feature}") needs the adapter to implement "${method}", ` +
        `but the configured adapter does not. Use a built-in adapter (radon/adapters/*) ` +
        `or add the method to your custom adapter.`,
    );
    this.name = "AdapterCapabilityError";
  }
}

export class ApiKeyInvalidError extends RadonError {
  constructor(message = "The API key is invalid, expired, or revoked.") {
    super("api_key_invalid", message);
    this.name = "ApiKeyInvalidError";
  }
}

export class RefreshTokenInvalidError extends RadonError {
  constructor(message = "The refresh token is invalid, expired, or already used.") {
    super("refresh_token_invalid", message);
    this.name = "RefreshTokenInvalidError";
  }
}

export class OrgError extends RadonError {
  constructor(message: string) {
    super("org_error", message);
    this.name = "OrgError";
  }
}

export class NotAuthorizedError extends RadonError {
  constructor(message = "Not authorized to perform this action.") {
    super("not_authorized", message);
    this.name = "NotAuthorizedError";
  }
}

export class EncryptionRequiredError extends RadonError {
  constructor(feature: string) {
    super(
      "encryption_required",
      `"${feature}" stores a reversible secret and requires encryption at rest. ` +
        `Set RADON_ENCRYPTION_KEY (a 32-byte key) in your environment, or pass ` +
        `\`encryptionKey\` in the Radon config.`,
    );
    this.name = "EncryptionRequiredError";
  }
}
