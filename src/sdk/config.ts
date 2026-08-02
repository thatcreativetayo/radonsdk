import type { RadonAdapter } from "../types/adapter.js";
import type { CodeConfig, Hasher, RateLimitConfig } from "../types/config.js";
import type { EmailSender } from "../senders/types.js";
import type { PasswordHasher } from "../providers/password-hasher.js";
import type { CodeTemplate, LinkTemplate } from "../providers/templates.js";
import type { OAuthPreset } from "../pro/oauth/engine.js";
import type { SmsSender } from "../pro/sms/types.js";
import type { TotpOptions } from "../pro/totp/totp.js";
import type { SimpleWebAuthnServer } from "../pro/webauthn/provider.js";

/** Per-provider configuration for the top-level {@link Radon} SDK. */

export interface EmailCodeConfig {
  /** Transport used to deliver codes. */
  sender: EmailSender;
  template?: CodeTemplate;
  /** From override for this provider's mail. */
  from?: string;
}

export interface MagicLinkConfig {
  sender: EmailSender;
  /** URL the link points at, e.g. "https://app.com/auth/verify". */
  baseUrl: string;
  template?: LinkTemplate;
  /** Link lifetime in ms. Default 15 minutes. */
  ttlMs?: number;
  from?: string;
}

export interface EmailPasswordConfig {
  sender: EmailSender;
  /** Base URL for password-reset links. Required to use `requestReset`. */
  resetUrl?: string;
  /** Password hasher. Defaults to bcrypt (cost 10). */
  hasher?: PasswordHasher;
  /** Minimum password length. Default 8. */
  minLength?: number;
  resetTemplate?: LinkTemplate;
  from?: string;
}

export interface GoogleConfig {
  /** Falls back to RADON_GOOGLE_CLIENT_ID. */
  clientId?: string;
  /** Falls back to RADON_GOOGLE_CLIENT_SECRET. */
  clientSecret?: string;
  /** Falls back to RADON_GOOGLE_REDIRECT_URI. */
  redirectUri?: string;
  scopes?: string[];
  /** Injectable fetch (proxies, instrumentation, tests). Defaults to global fetch. */
  fetch?: typeof fetch;
}

// ─── Pro provider configs (require a license) ──────────────────────────────

/** Config for a single OAuth provider — a built-in preset id or a custom preset. */
export interface OAuthProviderConfig {
  /** Built-in preset id (e.g. "github") OR a fully custom preset object. */
  preset: string | OAuthPreset;
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
  scopes?: string[];
  extraAuthParams?: Record<string, string>;
  fetch?: typeof fetch;
}

export interface PhoneOtpConfig {
  /** SMS transport (e.g. twilioSender()). */
  sender: SmsSender;
  appName?: string;
  from?: string;
  ttlMs?: number;
  template?: (data: { code: string; expiresInMinutes: number; appName?: string }) => string;
}

export interface TotpConfig {
  /** Issuer shown in authenticator apps. Defaults to `appName`. */
  issuer?: string;
  totp?: TotpOptions;
  window?: number;
}

export interface WebAuthnConfig {
  /** Relying-party display name. Defaults to `appName`. */
  rpName?: string;
  /** Registrable domain, e.g. "example.com". Required. */
  rpID: string;
  /** Full origin(s), e.g. "https://example.com". Required. */
  origin: string | string[];
  /** Injectable @simplewebauthn/server module (tests). */
  lib?: SimpleWebAuthnServer;
}

/** Refresh-token provider config (short access + long refresh, rotation). */
export interface RefreshConfig {
  /** Access-token lifetime in seconds. Default 900 (15 min). */
  accessTtlSec?: number;
  /** Refresh-token lifetime in ms. Default 30 days. */
  refreshTtlMs?: number;
  /** Bytes of entropy in a refresh token. Default 32. */
  refreshTokenBytes?: number;
}

/** API-key provider config (service-to-service / CLI keys). */
export interface ApiKeysConfig {
  /** Brand prefix for keys, e.g. "rk". Default "rk". */
  keyPrefix?: string;
  /** Bytes of entropy in the secret portion. Default 24. */
  secretBytes?: number;
}

/** Multi-device sessions / guest / impersonation config. Enable with `{}`. */
export interface SessionsConfig {
  /** Reserved for future options; presence enables the provider. */
  enabled?: boolean;
}

/** Org / team primitives config. */
export interface OrgsConfig {
  /** Sender for invite emails (optional if you deliver invites yourself). */
  sender?: EmailSender;
  /** Base URL invites link to; the token is appended as `?token=`. */
  inviteUrl?: string;
  from?: string;
}

/** Account lifecycle (GDPR export + deletion) config. Enable with `{}`. */
export interface AccountConfig {
  enabled?: boolean;
}

export interface ProvidersConfig {
  // Free tier
  emailCode?: EmailCodeConfig;
  magicLink?: MagicLinkConfig;
  emailPassword?: EmailPasswordConfig;
  google?: GoogleConfig;
  // Pro tier (require a license)
  /** OAuth providers keyed by name, e.g. `{ github: { clientId, clientSecret, redirectUri } }`. */
  oauth?: Record<string, OAuthProviderConfig>;
  phoneOtp?: PhoneOtpConfig;
  totp?: TotpConfig;
  webauthn?: WebAuthnConfig;
  /** Refresh-token flow (short access + long refresh, rotation). */
  refresh?: RefreshConfig;
  /** API-key auth for service-to-service / CLI. */
  apiKeys?: ApiKeysConfig;
  /** Multi-device sessions, guest sessions, impersonation. */
  sessions?: SessionsConfig;
  /** Org / team primitives. */
  orgs?: OrgsConfig;
  /** Account data export + deletion (GDPR). */
  account?: AccountConfig;
}

/** License configuration for the pro tier. */
export interface LicenseConfig {
  /** The license key (RDN-XXXX-XXXX-XXXX). Falls back to RADON_LICENSE_KEY. */
  key?: string;
  /** Verify endpoint URL. Falls back to RADON_LICENSE_URL / the hosted service. */
  verifyUrl?: string;
  /** App URL/domain used to derive the anti-sharing instance id. */
  appUrl?: string;
  /** Explicit instance id (overrides derivation from appUrl). */
  instanceId?: string;
  /** Injectable fetch (tests). */
  fetch?: typeof fetch;
}

export interface SdkSessionConfig {
  /** JWT signing secret. Required. Set from an env var (e.g. RADON_SECRET). */
  secret: string;
  /** Session lifetime in seconds. Default 604800 (7 days). */
  expiresInSec?: number;
  issuer?: string;
  audience?: string;
  clockToleranceSec?: number;
}

export interface RadonSdkConfig {
  /** Storage backend (a `RadonAdapter`, from `radon/adapters/*`). */
  adapter: RadonAdapter;
  /** JWT session configuration. */
  session: SdkSessionConfig;
  /** Which auth providers to enable. */
  providers?: ProvidersConfig;
  /**
   * License key for the pro tier (or a {@link LicenseConfig}). Required if any
   * pro provider (oauth beyond Google, phoneOtp, totp, webauthn) is configured.
   * Falls back to the RADON_LICENSE_KEY env var. Verified in `await auth.init()`.
   */
  licenseKey?: string;
  /** Advanced license configuration (endpoint, instance id, …). */
  license?: LicenseConfig;
  /**
   * 32-byte symmetric key for encryption-at-rest of reversible secrets (TOTP
   * secrets). Falls back to the RADON_ENCRYPTION_KEY env var. Accepts hex,
   * base64, or base64url. Generate with `openssl rand -hex 32`.
   */
  encryptionKey?: string;
  /** Handler invoked when an event handler throws (defaults to console.error). */
  onEventError?: (error: unknown, event: string) => void;
  /** Engine one-time-code settings (length, ttl, attempts). */
  code?: CodeConfig;
  /** Engine rate-limit settings. */
  rateLimit?: RateLimitConfig;
  /** Shown in default email copy. */
  appName?: string;
  /** Override the engine's code/token hasher (SHA-256 by default). */
  hasher?: Hasher;
  /** Injectable clock (testing). */
  now?: () => Date;
}
