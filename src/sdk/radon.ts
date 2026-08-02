import { RadonEngine } from "../engine/radon.js";
import { getEncryptor } from "../engine/encryption.js";
import { LicenseRequiredError, ProviderNotConfiguredError } from "../errors.js";
import { EmailCodeProvider } from "../providers/email-code.js";
import { EmailPasswordProvider, sanitize } from "../providers/email-password.js";
import { GoogleProvider } from "../providers/google.js";
import { MagicLinkProvider } from "../providers/magic-link.js";
import { SessionManager } from "../session/manager.js";
import type { JwtClaims } from "../session/jwt.js";
import { LicenseClient } from "../pro/license.js";
import { OAuthProvider } from "../pro/oauth/engine.js";
import { getPreset } from "../pro/oauth/presets.js";
import { PhoneOtpProvider } from "../pro/sms/phone-otp.js";
import { TotpProvider } from "../pro/totp/provider.js";
import { WebAuthnProvider } from "../pro/webauthn/provider.js";
import { RefreshTokenProvider } from "../pro/refresh.js";
import { SessionProvider } from "../pro/sessions.js";
import { ApiKeyProvider } from "../pro/api-keys.js";
import { OrgProvider } from "../pro/orgs.js";
import { AccountProvider } from "../pro/account.js";
import {
  EventBus,
  type RadonEventHandler,
  type RadonEventName,
  type Unsubscribe,
} from "../pro/events.js";
import type { RadonAdapter } from "../types/adapter.js";
import type { RadonUser } from "../types/entities.js";
import type { RadonSdkConfig } from "./config.js";

/**
 * The top-level Radon SDK — the primary public API.
 *
 * Wraps the low-level {@link RadonEngine} with concrete auth providers (email
 * code, magic link, email/password, Google OAuth), pluggable email senders, and
 * stateless JWT sessions. Configure the providers you want; the rest stay off.
 *
 * @example
 * import { Radon } from "radonauth";
 * import { mongoAdapter } from "radonauth/adapters/mongo";
 * import { resendSender } from "radonauth/senders/resend";
 *
 * const auth = new Radon({
 *   adapter: mongoAdapter(connection),
 *   providers: {
 *     emailCode:     { sender: resendSender({ apiKey }) },
 *     magicLink:     { sender: resendSender({ apiKey }), baseUrl: "https://app.com/verify" },
 *     emailPassword: { sender: resendSender({ apiKey }), resetUrl: "https://app.com/reset" },
 *     google:        { clientId, clientSecret, redirectUri },
 *   },
 *   session: { secret: process.env.RADON_SECRET! },
 * });
 */
export class Radon {
  /** The underlying low-level engine, for advanced use. */
  readonly engine: RadonEngine;
  /** Stateless JWT session issuer/verifier. */
  readonly sessions: SessionManager;

  private readonly _emailCode?: EmailCodeProvider;
  private readonly _magicLink?: MagicLinkProvider;
  private readonly _emailPassword?: EmailPasswordProvider;
  private readonly _google?: GoogleProvider;

  // Pro providers (gated behind a verified license).
  private readonly _oauth = new Map<string, OAuthProvider>();
  private readonly _phoneOtp?: PhoneOtpProvider;
  private readonly _totp?: TotpProvider;
  private readonly _webauthn?: WebAuthnProvider;
  private readonly _refresh?: RefreshTokenProvider;
  private readonly _sessions?: SessionProvider;
  private readonly _apiKeys?: ApiKeyProvider;
  private readonly _orgs?: OrgProvider;
  private readonly _account?: AccountProvider;

  /** Event bus — subscribe via `auth.on(...)`. Emission is always active. */
  readonly events: EventBus;

  private readonly _licenseClient?: LicenseClient;
  /** True once a pro provider is configured (a license is then required). */
  private readonly _proConfigured: boolean;
  /** Flips true after init() confirms the license. */
  private _licensed = false;

  constructor(config: RadonSdkConfig) {
    // Event bus first, so the engine can forward lifecycle events into it.
    this.events = new EventBus({
      onError: config.onEventError
        ? (err, event) => config.onEventError!(err, event)
        : undefined,
    });

    this.engine = new RadonEngine({
      adapter: config.adapter,
      code: config.code,
      rateLimit: config.rateLimit,
      hasher: config.hasher,
      now: config.now,
      onEvent: (e) => {
        // Bridge low-level engine events to the SDK event bus (fire-and-forget).
        if (e.type === "user.created") {
          void this.hydrateAndEmitUserCreated(e.userId);
        }
      },
    });

    this.sessions = new SessionManager({
      secret: config.session.secret,
      expiresInSec: config.session.expiresInSec,
      issuer: config.session.issuer,
      audience: config.session.audience,
      clockToleranceSec: config.session.clockToleranceSec,
    });

    // The JWT secret doubles as the signing secret for link/reset tokens.
    const signingSecret = config.session.secret;
    const p = config.providers ?? {};

    if (p.emailCode) {
      this._emailCode = new EmailCodeProvider({
        engine: this.engine,
        sender: p.emailCode.sender,
        template: p.emailCode.template,
        appName: config.appName,
        from: p.emailCode.from,
      });
    }
    if (p.magicLink) {
      this._magicLink = new MagicLinkProvider({
        engine: this.engine,
        sender: p.magicLink.sender,
        baseUrl: p.magicLink.baseUrl,
        signingSecret,
        ttlMs: p.magicLink.ttlMs,
        template: p.magicLink.template,
        appName: config.appName,
        from: p.magicLink.from,
      });
    }
    if (p.emailPassword) {
      this._emailPassword = new EmailPasswordProvider({
        engine: this.engine,
        sender: p.emailPassword.sender,
        resetUrl: p.emailPassword.resetUrl,
        signingSecret,
        hasher: p.emailPassword.hasher,
        minLength: p.emailPassword.minLength,
        resetTemplate: p.emailPassword.resetTemplate,
        appName: config.appName,
        from: p.emailPassword.from,
      });
    }
    if (p.google) {
      this._google = new GoogleProvider({
        engine: this.engine,
        clientId: p.google.clientId,
        clientSecret: p.google.clientSecret,
        redirectUri: p.google.redirectUri,
        scopes: p.google.scopes,
        fetch: p.google.fetch,
      });
    }

    // ─── Pro providers ────────────────────────────────────────────────────
    if (p.oauth) {
      for (const [name, cfg] of Object.entries(p.oauth)) {
        const preset = typeof cfg.preset === "string" ? getPreset(cfg.preset) : cfg.preset;
        this._oauth.set(
          name,
          new OAuthProvider({
            engine: this.engine,
            preset,
            clientId: cfg.clientId,
            clientSecret: cfg.clientSecret,
            redirectUri: cfg.redirectUri,
            scopes: cfg.scopes,
            extraAuthParams: cfg.extraAuthParams,
            fetch: cfg.fetch,
          }),
        );
      }
    }
    if (p.phoneOtp) {
      this._phoneOtp = new PhoneOtpProvider({
        engine: this.engine,
        sender: p.phoneOtp.sender,
        appName: config.appName,
        from: p.phoneOtp.from,
        ttlMs: p.phoneOtp.ttlMs,
        template: p.phoneOtp.template,
      });
    }
    // (TOTP is constructed below with the resolved encryptor.)
    if (p.webauthn) {
      this._webauthn = new WebAuthnProvider({
        engine: this.engine,
        rpName: p.webauthn.rpName ?? config.appName ?? "Radon",
        rpID: p.webauthn.rpID,
        origin: p.webauthn.origin,
        lib: p.webauthn.lib,
      });
    }

    const encryptor = getEncryptor(config.encryptionKey);

    if (p.refresh) {
      this._refresh = new RefreshTokenProvider({
        engine: this.engine,
        sessions: this.sessions,
        accessTtlSec: p.refresh.accessTtlSec,
        refreshTtlMs: p.refresh.refreshTtlMs,
        refreshTokenBytes: p.refresh.refreshTokenBytes,
        events: this.events,
      });
    }
    if (p.sessions) {
      this._sessions = new SessionProvider({
        engine: this.engine,
        sessions: this.sessions,
        events: this.events,
      });
    }
    if (p.apiKeys) {
      this._apiKeys = new ApiKeyProvider({
        engine: this.engine,
        keyPrefix: p.apiKeys.keyPrefix,
        secretBytes: p.apiKeys.secretBytes,
        events: this.events,
      });
    }
    if (p.orgs) {
      this._orgs = new OrgProvider({
        engine: this.engine,
        sender: p.orgs.sender,
        inviteUrl: p.orgs.inviteUrl,
        signingSecret,
        appName: config.appName,
        from: p.orgs.from,
        events: this.events,
      });
    }
    if (p.account) {
      this._account = new AccountProvider({ engine: this.engine, events: this.events });
    }
    // Rebuild TOTP with the resolved encryptor (secrets must be encrypted at rest).
    if (p.totp) {
      this._totp = new TotpProvider({
        engine: this.engine,
        issuer: p.totp.issuer ?? config.appName ?? "Radon",
        totp: p.totp.totp,
        window: p.totp.window,
        encryptor,
      });
    }

    // A license is required when any pro provider is configured.
    this._proConfigured =
      (p.oauth != null && Object.keys(p.oauth).length > 0) ||
      p.phoneOtp != null ||
      p.totp != null ||
      p.webauthn != null ||
      p.refresh != null ||
      p.sessions != null ||
      p.apiKeys != null ||
      p.orgs != null ||
      p.account != null;

    const licenseKey =
      config.license?.key ?? config.licenseKey ?? process.env.RADON_LICENSE_KEY;
    if (this._proConfigured && licenseKey) {
      this._licenseClient = new LicenseClient({
        licenseKey,
        verifyUrl: config.license?.verifyUrl,
        appUrl: config.license?.appUrl,
        instanceId: config.license?.instanceId,
        fetch: config.license?.fetch,
      });
    }
  }

  /** The configured storage adapter. */
  get adapter(): RadonAdapter {
    return this.engine.adapter;
  }

  /**
   * Initialize Radon: run adapter setup (create tables, etc.) and, if any pro
   * provider is configured, verify the license against the license service.
   * The license result is cached for the process lifetime.
   *
   * Throws {@link LicenseRequiredError} if a pro provider is configured without
   * a license key, or {@link LicenseInvalidError} if verification fails.
   */
  async init(): Promise<void> {
    await this.engine.init();
    if (this._proConfigured) {
      if (!this._licenseClient) {
        throw new LicenseRequiredError(this.firstProFeatureName());
      }
      await this._licenseClient.verify(); // throws LicenseInvalidError on failure
      this._licensed = true;
    }
  }

  /** Whether the pro tier is unlocked (a valid license was confirmed in init()). */
  get licensed(): boolean {
    return this._licensed;
  }

  private firstProFeatureName(): string {
    if (this._oauth.size > 0) return `oauth:${[...this._oauth.keys()][0]}`;
    if (this._phoneOtp) return "phoneOtp";
    if (this._totp) return "totp";
    if (this._webauthn) return "webauthn";
    if (this._refresh) return "refresh";
    if (this._sessions) return "sessions";
    if (this._apiKeys) return "apiKeys";
    if (this._orgs) return "orgs";
    if (this._account) return "account";
    return "pro";
  }

  /** Guard used by every pro getter. */
  private assertLicensed(feature: string): void {
    if (!this._licensed) throw new LicenseRequiredError(feature);
  }

  /** Load the freshly-created user and emit `user.created`. Fire-and-forget. */
  private async hydrateAndEmitUserCreated(userId: string): Promise<void> {
    try {
      const user = await this.engine.adapter.findUserById(userId);
      if (user) await this.events.emit("user.created", { user: sanitize(user) });
    } catch {
      /* never let event hydration break auth */
    }
  }

  /** Run adapter teardown. */
  close(): Promise<void> {
    return this.engine.close();
  }

  // ─── Provider accessors (throw a clear error if not configured) ──────────

  /** The email one-time-code provider. */
  get emailCode(): EmailCodeProvider {
    if (!this._emailCode) throw new ProviderNotConfiguredError("emailCode");
    return this._emailCode;
  }

  /** The magic-link provider. */
  get magicLink(): MagicLinkProvider {
    if (!this._magicLink) throw new ProviderNotConfiguredError("magicLink");
    return this._magicLink;
  }

  /** The email/password provider. */
  get emailPassword(): EmailPasswordProvider {
    if (!this._emailPassword) throw new ProviderNotConfiguredError("emailPassword");
    return this._emailPassword;
  }

  /** The Google OAuth provider. */
  get google(): GoogleProvider {
    if (!this._google) throw new ProviderNotConfiguredError("google");
    return this._google;
  }

  // ─── Pro provider accessors (require a verified license) ─────────────────

  /** A configured pro OAuth provider by name (e.g. `auth.oauth("github")`). */
  oauth(name: string): OAuthProvider {
    this.assertLicensed(`oauth:${name}`);
    const provider = this._oauth.get(name);
    if (!provider) throw new ProviderNotConfiguredError(`oauth:${name}`);
    return provider;
  }

  /** Names of all configured pro OAuth providers. */
  get oauthProviders(): string[] {
    return [...this._oauth.keys()];
  }

  /** The phone/SMS OTP provider. */
  get phoneOtp(): PhoneOtpProvider {
    this.assertLicensed("phoneOtp");
    if (!this._phoneOtp) throw new ProviderNotConfiguredError("phoneOtp");
    return this._phoneOtp;
  }

  /** The TOTP / 2FA add-on. */
  get totp(): TotpProvider {
    this.assertLicensed("totp");
    if (!this._totp) throw new ProviderNotConfiguredError("totp");
    return this._totp;
  }

  /** The passkeys / WebAuthn provider. */
  get webauthn(): WebAuthnProvider {
    this.assertLicensed("webauthn");
    if (!this._webauthn) throw new ProviderNotConfiguredError("webauthn");
    return this._webauthn;
  }

  /** The refresh-token provider (short access + long refresh, rotation). */
  get refresh(): RefreshTokenProvider {
    this.assertLicensed("refresh");
    if (!this._refresh) throw new ProviderNotConfiguredError("refresh");
    return this._refresh;
  }

  /** Multi-device sessions, guest sessions, and impersonation. */
  get sessionsProvider(): SessionProvider {
    this.assertLicensed("sessions");
    if (!this._sessions) throw new ProviderNotConfiguredError("sessions");
    return this._sessions;
  }

  /** The API-key provider (service-to-service / CLI). */
  get apiKeys(): ApiKeyProvider {
    this.assertLicensed("apiKeys");
    if (!this._apiKeys) throw new ProviderNotConfiguredError("apiKeys");
    return this._apiKeys;
  }

  /** The org / team provider. */
  get orgs(): OrgProvider {
    this.assertLicensed("orgs");
    if (!this._orgs) throw new ProviderNotConfiguredError("orgs");
    return this._orgs;
  }

  /** Account data export + deletion (GDPR). */
  get account(): AccountProvider {
    this.assertLicensed("account");
    if (!this._account) throw new ProviderNotConfiguredError("account");
    return this._account;
  }

  /**
   * Subscribe to a Radon event (e.g. `"user.created"`, `"login"`,
   * `"session.revoked"`). Returns an unsubscribe function. Requires a license.
   */
  on<E extends RadonEventName>(event: E, handler: RadonEventHandler<E>): Unsubscribe {
    this.assertLicensed("events");
    return this.events.on(event, handler);
  }

  // ─── Session convenience ────────────────────────────────────────────────

  /** Issue a JWT session token for a user id. */
  createSessionToken(
    userId: string,
    options?: { claims?: Record<string, unknown>; expiresInSec?: number },
  ): { token: string; expiresAt: Date } {
    return this.sessions.issue(userId, options);
  }

  /** Verify a JWT session token, returning its claims. Throws on invalid/expired. */
  verifyToken(token: string): JwtClaims {
    return this.sessions.verify(token);
  }

  /**
   * Verify a session token and load the current user from the adapter. Returns
   * the user (sanitized of internal fields) or throws `TokenInvalidError` /
   * `UserNotFoundError`.
   */
  async getSessionUser(token: string): Promise<RadonUser> {
    const claims = this.sessions.verify(token);
    const user = await this.engine.getUser(String(claims.sub));
    return sanitize(user);
  }
}

/** Convenience factory. Equivalent to `new Radon(config)`. */
export function createRadon(config: RadonSdkConfig): Radon {
  return new Radon(config);
}
