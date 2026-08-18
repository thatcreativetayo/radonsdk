import type { RadonEngine } from "../engine/radon.js";
import { OAuthError } from "../errors.js";
import { getFetch } from "../senders/types.js";
import type { RadonUser } from "../types/entities.js";

const PROVIDER = "google";
const AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const USERINFO_ENDPOINT = "https://openidconnect.googleapis.com/v1/userinfo";

export interface GoogleProviderOptions {
  engine: RadonEngine;
  /** OAuth client id. Falls back to `RADON_GOOGLE_CLIENT_ID`. */
  clientId?: string;
  /** OAuth client secret. Falls back to `RADON_GOOGLE_CLIENT_SECRET`. */
  clientSecret?: string;
  /** Redirect URI registered with Google. Falls back to `RADON_GOOGLE_REDIRECT_URI`. */
  redirectUri?: string;
  /** OAuth scopes. Defaults to openid + email + profile. */
  scopes?: string[];
  /** Injectable fetch for testing. */
  fetch?: typeof fetch;
}

export interface GoogleAuthUrlInput {
  /** Opaque state for CSRF protection; echoed back on the callback. */
  state?: string;
  /** Override scopes for this request. */
  scopes?: string[];
  /** Request a refresh token ("offline") — default "online". */
  accessType?: "online" | "offline";
  /** Force the consent screen (e.g. "consent"). */
  prompt?: string;
  loginHint?: string;
}

export interface GoogleCallbackResult {
  user: RadonUser;
  created: boolean;
  /** The raw Google profile, for consumers that want extra fields. */
  profile: GoogleProfile;
}

export interface GoogleProfile {
  sub: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  given_name?: string;
  family_name?: string;
  picture?: string;
  [key: string]: unknown;
}

/**
 * Google OAuth 2.0 provider.
 *
 * `getAuthUrl` builds the consent URL; `handleCallback` exchanges the returned
 * `code` for tokens, fetches the userinfo, and resolves the profile to a Radon
 * user via merge-by-email. Google-verified emails merge onto an existing
 * account; unverified ones create/link without merging.
 */
export class GoogleProvider {
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly redirectUri: string;
  private readonly scopes: string[];
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: GoogleProviderOptions) {
    this.clientId = opts.clientId ?? process.env.RADON_GOOGLE_CLIENT_ID ?? "";
    this.clientSecret =
      opts.clientSecret ?? process.env.RADON_GOOGLE_CLIENT_SECRET ?? "";
    this.redirectUri =
      opts.redirectUri ?? process.env.RADON_GOOGLE_REDIRECT_URI ?? "";
    this.scopes = opts.scopes ?? ["openid", "email", "profile"];
    this.fetchImpl = getFetch(opts.fetch);

    if (!this.clientId || !this.clientSecret || !this.redirectUri) {
      throw new OAuthError(
        "Google provider requires clientId, clientSecret, and redirectUri (or the RADON_GOOGLE_* env vars).",
      );
    }
  }

  /** Build the Google consent URL to redirect the user to. */
  getAuthUrl(input: GoogleAuthUrlInput = {}): string {
    const params = new URLSearchParams({
      client_id: this.clientId,
      redirect_uri: this.redirectUri,
      response_type: "code",
      scope: (input.scopes ?? this.scopes).join(" "),
      access_type: input.accessType ?? "online",
    });
    if (input.state) params.set("state", input.state);
    if (input.prompt) params.set("prompt", input.prompt);
    if (input.loginHint) params.set("login_hint", input.loginHint);
    return `${AUTH_ENDPOINT}?${params.toString()}`;
  }

  /** Exchange the callback `code` for a user. */
  async handleCallback(code: string): Promise<GoogleCallbackResult> {
    const tokens = await this.exchangeCode(code);
    const profile = await this.fetchProfile(tokens.access_token);

    if (!profile.sub) {
      throw new OAuthError("Google userinfo did not include a subject id.");
    }

    const { user, created } = await this.opts.engine.resolveUser({
      email: profile.email ?? null,
      emailVerified: profile.email_verified === true,
      provider: PROVIDER,
      providerAccountId: profile.sub,
      userMetadata: {
        name: profile.name,
        picture: profile.picture,
      },
      identityMetadata: { profile },
    });

    return { user, created, profile };
  }

  private async exchangeCode(code: string): Promise<{ access_token: string }> {
    let res: Response;
    try {
      res = await this.fetchImpl(TOKEN_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code,
          client_id: this.clientId,
          client_secret: this.clientSecret,
          redirect_uri: this.redirectUri,
          grant_type: "authorization_code",
        }).toString(),
      });
    } catch (err) {
      throw new OAuthError(`Google token exchange request failed: ${String(err)}`);
    }
    if (!res.ok) {
      throw new OAuthError(
        `Google token exchange failed (${res.status}): ${await safeText(res)}`,
      );
    }
    const body = (await res.json().catch(() => ({}))) as { access_token?: string };
    if (!body.access_token) {
      throw new OAuthError("Google token response had no access_token.");
    }
    return { access_token: body.access_token };
  }

  private async fetchProfile(accessToken: string): Promise<GoogleProfile> {
    let res: Response;
    try {
      res = await this.fetchImpl(USERINFO_ENDPOINT, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
    } catch (err) {
      throw new OAuthError(`Google userinfo request failed: ${String(err)}`);
    }
    if (!res.ok) {
      throw new OAuthError(
        `Google userinfo failed (${res.status}): ${await safeText(res)}`,
      );
    }
    return (await res.json()) as GoogleProfile;
  }
}

async function safeText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return "<no body>";
  }
}
