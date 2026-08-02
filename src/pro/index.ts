/**
 * Radon Pro — license-gated features.
 *
 * These modules require a valid Radon Pro license (see the SDK's `licenseKey`
 * config and `await auth.init()`). They live under `radon/pro/*` so free-tier
 * consumers don't bundle code they aren't licensed for.
 *
 * Sub-entries you can import directly:
 *   radon/pro/oauth                — generic OAuth2/OIDC engine + 50 presets
 *   radon/pro/sms                  — phone/SMS OTP + Twilio sender
 *   radon/pro/totp                 — 2FA / TOTP add-on
 *   radon/pro/webauthn             — passkeys / WebAuthn
 *   radon/pro/integrations/<name>  — nestjs, koa, sveltekit, nuxt, remix, astro
 */

// License
export {
  LicenseClient,
  deriveInstanceId,
  type LicenseClientOptions,
  type LicenseStatus,
} from "./license.js";

// OAuth engine + 50 presets
export {
  OAuthProvider,
  createOAuthProvider,
  getPreset,
  OAUTH_PRESETS,
  OAUTH_PROVIDER_IDS,
  microsoftPreset,
  azureAdPreset,
  applePreset,
  shopifyPreset,
  oktaPreset,
  auth0Preset,
  wordpressPreset,
  steamPreset,
  decodeJwtPayload,
  defaultMapProfile,
  type OAuthPreset,
  type OAuthProviderOptions,
  type NormalizedProfile,
  type AuthUrlInput,
  type AuthUrlResult,
  type OAuthCallbackInput,
  type OAuthCallbackResult,
  type TokenResponse,
  type TokenAuthStyle,
  type CreateOAuthOptions,
} from "./oauth/index.js";

// SMS / phone OTP
export {
  PhoneOtpProvider,
  twilioSender,
  normalizePhone,
  type SmsSender,
  type SmsMessage,
  type SmsSendResult,
  type TwilioSenderOptions,
} from "./sms/index.js";

// TOTP / 2FA
export {
  TotpProvider,
  generateSecret,
  generateTotp,
  verifyTotp,
  otpauthUri,
  base32Encode,
  base32Decode,
  type TotpProviderOptions,
  type TotpOptions,
  type EnrollmentChallenge,
  type EnrollmentResult,
} from "./totp/index.js";

// Passkeys / WebAuthn
export {
  WebAuthnProvider,
  type WebAuthnProviderOptions,
  type StoredCredential,
  type RegistrationChallenge,
  type AuthenticationChallenge,
  type SimpleWebAuthnServer,
} from "./webauthn/index.js";

// Refresh tokens
export {
  RefreshTokenProvider,
  type RefreshTokenProviderOptions,
  type IssuePairInput,
  type TokenPair,
} from "./refresh.js";

// Multi-device sessions, guest sessions, impersonation
export {
  SessionProvider,
  type SessionProviderOptions,
  type DeviceSession,
  type GuestResult,
} from "./sessions.js";

// API keys
export {
  ApiKeyProvider,
  type ApiKeyProviderOptions,
  type CreateApiKeyInput,
  type CreateApiKeyResult,
  type PublicApiKey,
} from "./api-keys.js";

// Orgs / teams
export {
  OrgProvider,
  type OrgProviderOptions,
  type CreateOrgInput,
  type InviteInput,
  type InviteResult,
} from "./orgs.js";

// Account lifecycle (GDPR export + deletion)
export { AccountProvider, type AccountProviderOptions } from "./account.js";

// Events
export {
  EventBus,
  type RadonEventMap,
  type RadonEventName,
  type RadonEventHandler,
  type EventBusOptions,
  type Unsubscribe,
} from "./events.js";

// Encryption at rest + timing-safe helpers
export {
  createEncryptor,
  getEncryptor,
  resolveEncryptionKey,
  timingSafeEqualStr,
  timingSafeEqualHex,
  sha256Hex,
  type Encryptor,
} from "../engine/encryption.js";

// Adapter capability helpers
export { requireAdapterMethod, adapterSupports } from "./capability.js";
