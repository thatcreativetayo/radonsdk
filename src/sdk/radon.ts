import { RadonEngine } from "../engine/radon.js";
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
 * import { Radon } from "radon";
 * import { mongoAdapter } from "radon/adapters/mongo";
 * import { resendSender } from "radon/senders/resend";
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

  private readonly _licenseClient?: LicenseClient;
  /** True once a pro provider is configured (a license is then required). */
  private readonly _proConfigured: boolean;
  /** Flips true after init() confirms the license. */
  private _licensed = false;

  constructor(config: RadonSdkConfig) {
    this.engine = new RadonEngine({
      adapter: config.adapter,
      code: config.code,
      rateLimit: config.rateLimit,
      hasher: config.hasher,
      now: config.now,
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
    if (p.totp) {
      this._totp = new TotpProvider({
        engine: this.engine,
        issuer: p.totp.issuer ?? config.appName ?? "Radon",
        totp: p.totp.totp,
        window: p.totp.window,
      });
    }
    if (p.webauthn) {
      this._webauthn = new WebAuthnProvider({
        engine: this.engine,
        rpName: p.webauthn.rpName ?? config.appName ?? "Radon",
        rpID: p.webauthn.rpID,
        origin: p.webauthn.origin,
        lib: p.webauthn.lib,
      });
    }

    // A license is required when any pro provider is configured.
    this._proConfigured =
      (p.oauth != null && Object.keys(p.oauth).length > 0) ||
      p.phoneOtp != null ||
      p.totp != null ||
      p.webauthn != null;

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
    return "pro";
  }

  /** Guard used by every pro getter. */
  private assertLicensed(feature: string): void {
    if (!this._licensed) throw new LicenseRequiredError(feature);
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
