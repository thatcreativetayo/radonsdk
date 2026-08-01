import { createHash, randomBytes } from "node:crypto";
import type { RadonEngine } from "../../engine/radon.js";
import { OAuthError } from "../../errors.js";
import { getFetch } from "../../senders/types.js";
import type { Metadata, RadonUser } from "../../types/entities.js";

/**
 * Generic OAuth 2.0 / OIDC provider engine.
 *
 * A single configurable provider that covers the entire authorization-code flow
 * — authorize URL, token exchange, userinfo fetch, and profile normalization —
 * all parameterized. Every concrete provider (GitHub, Slack, …) is just an
 * {@link OAuthPreset}; there are no bespoke per-provider classes.
 *
 * The design mirrors the free-tier Google provider so a preset is a one-liner:
 * supply `clientId` / `clientSecret` / `redirectUri` and go.
 */

/** How the client authenticates to the token endpoint. */
export type TokenAuthStyle =
  | "body" // client_id/client_secret in the form body (default)
  | "basic" // HTTP Basic Authorization header
  | "none"; // public client (PKCE only)

/** A normalized profile the engine hands to the merge-by-email step. */
export interface NormalizedProfile {
  /** Stable provider-specific account id. Required. */
  id: string;
  email?: string | null;
  emailVerified?: boolean;
  name?: string;
  username?: string;
  avatarUrl?: string;
  /** The raw provider payload, preserved for consumers. */
  raw: unknown;
}

/** Static description of a provider. Presets are (mostly) just this object. */
export interface OAuthPreset {
  /** Stable slug, e.g. "github". Used as the identity provider key. */
  id: string;
  /** Human name, e.g. "GitHub". */
  name: string;
  /** Authorization endpoint. May be a function of per-instance params (e.g. tenant). */
  authorizationUrl: string;
  /** Token endpoint. */
  tokenUrl: string;
  /**
   * Userinfo endpoint. Optional: OIDC providers can instead decode the ID token
   * (set `useIdToken: true`), and a few providers need a custom `fetchProfile`.
   */
  userInfoUrl?: string;
  /** Default scopes if the consumer doesn't override them. */
  defaultScopes?: string[];
  /** Scope separator. Default " " (space). A few providers use ",". */
  scopeSeparator?: string;
  /** How to authenticate to the token endpoint. Default "body". */
  tokenAuthStyle?: TokenAuthStyle;
  /** Require PKCE (S256). Recommended/needed for several providers. */
  pkce?: boolean;
  /** Extra static params appended to the authorize URL. */
  extraAuthParams?: Record<string, string>;
  /** For OIDC providers: read the profile from the id_token instead of userinfo. */
  useIdToken?: boolean;
  /** Whether the userinfo request sends the token as a Bearer header (default) or `?access_token=`. */
  userInfoAuth?: "bearer" | "query";
  /** Map the raw userinfo/profile payload into a NormalizedProfile. */
  mapProfile?: (raw: unknown, ctx: ProfileContext) => NormalizedProfile;
  /**
   * Fully custom profile fetch, for providers whose flow doesn't fit the
   * standard userinfo pattern (e.g. multiple calls, non-OAuth like Steam).
   */
  fetchProfile?: (
    tokens: TokenResponse,
    ctx: ProviderRuntime,
  ) => Promise<NormalizedProfile>;
}

export interface ProfileContext {
  /** The full token response, in case the profile needs a claim from it. */
  tokens: TokenResponse;
}

export interface TokenResponse {
  access_token?: string;
  token_type?: string;
  id_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  [key: string]: unknown;
}

/** Per-instance runtime state a custom fetchProfile might need. */
export interface ProviderRuntime {
  fetch: typeof fetch;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export interface OAuthProviderOptions {
  engine: RadonEngine;
  preset: OAuthPreset;
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
  /** Override the preset's default scopes. */
  scopes?: string[];
  /** Extra params merged into the authorize URL (override preset extras). */
  extraAuthParams?: Record<string, string>;
  /** Injectable fetch (tests, proxies). */
  fetch?: typeof fetch;
  /**
   * Per-provider env-var prefix for credential fallback, default
   * `RADON_<ID>` uppercased (e.g. RADON_GITHUB_CLIENT_ID).
   */
  envPrefix?: string;
}

export interface AuthUrlInput {
  /** CSRF state, echoed back on the callback. */
  state?: string;
  /** Override scopes for this call. */
  scopes?: string[];
  /** Additional one-off authorize params. */
  params?: Record<string, string>;
}

export interface AuthUrlResult {
  url: string;
  /** Present when the preset uses PKCE — persist this and pass it to handleCallback. */
  codeVerifier?: string;
  state?: string;
}

export interface OAuthCallbackInput {
  code: string;
  /** The PKCE code verifier returned by getAuthUrl, if PKCE is enabled. */
  codeVerifier?: string;
}

export interface OAuthCallbackResult {
  user: RadonUser;
  created: boolean;
  profile: NormalizedProfile;
  tokens: TokenResponse;
}

export class OAuthProvider {
  readonly id: string;
  readonly name: string;
  private readonly preset: OAuthPreset;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly redirectUri: string;
  private readonly scopes: string[];
  private readonly fetchImpl: typeof fetch;
  private readonly extraAuthParams: Record<string, string>;
  private readonly _engine: RadonEngine;

  constructor(opts: OAuthProviderOptions) {
    this.preset = opts.preset;
    this.id = opts.preset.id;
    this.name = opts.preset.name;
    this._engine = opts.engine;

    const env = (suffix: string): string | undefined => {
      const prefix = opts.envPrefix ?? `RADON_${opts.preset.id.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
      return process.env[`${prefix}_${suffix}`];
    };

    this.clientId = opts.clientId ?? env("CLIENT_ID") ?? "";
    this.clientSecret = opts.clientSecret ?? env("CLIENT_SECRET") ?? "";
    this.redirectUri = opts.redirectUri ?? env("REDIRECT_URI") ?? "";
    this.scopes = opts.scopes ?? opts.preset.defaultScopes ?? [];
    this.fetchImpl = getFetch(opts.fetch);
    this.extraAuthParams = { ...opts.preset.extraAuthParams, ...opts.extraAuthParams };

    // Public clients (tokenAuthStyle "none") may legitimately have no secret.
    const needsSecret = (opts.preset.tokenAuthStyle ?? "body") !== "none";
    if (!this.clientId || !this.redirectUri || (needsSecret && !this.clientSecret)) {
      throw new OAuthError(
        `${this.name} OAuth requires clientId${needsSecret ? ", clientSecret" : ""}, and redirectUri ` +
          `(or the RADON_${this.id.toUpperCase()}_* env vars).`,
      );
    }
  }

  /** Build the authorization URL to redirect the user to. */
  getAuthUrl(input: AuthUrlInput = {}): AuthUrlResult {
    const params = new URLSearchParams({
      client_id: this.clientId,
      redirect_uri: this.redirectUri,
      response_type: "code",
    });
    const sep = this.preset.scopeSeparator ?? " ";
    const scopes = input.scopes ?? this.scopes;
    if (scopes.length > 0) params.set("scope", scopes.join(sep));
    if (input.state) params.set("state", input.state);
    for (const [k, v] of Object.entries(this.extraAuthParams)) params.set(k, v);
    for (const [k, v] of Object.entries(input.params ?? {})) params.set(k, v);

    let codeVerifier: string | undefined;
    if (this.preset.pkce) {
      codeVerifier = base64url(randomBytes(32));
      const challenge = base64url(createHash("sha256").update(codeVerifier).digest());
      params.set("code_challenge", challenge);
      params.set("code_challenge_method", "S256");
    }

    return {
      url: `${this.preset.authorizationUrl}?${params.toString()}`,
      codeVerifier,
      state: input.state,
    };
  }

  /** Exchange the callback `code` for tokens, fetch the profile, resolve a user. */
  async handleCallback(
    input: OAuthCallbackInput,
    engine: RadonEngine = this._engine,
  ): Promise<OAuthCallbackResult> {
    const tokens = await this.exchangeCode(input.code, input.codeVerifier);
    const profile = await this.resolveProfile(tokens);

    if (!profile.id) {
      throw new OAuthError(`${this.name} profile did not include an account id.`);
    }

    const { user, created } = await engine.resolveUser({
      email: profile.email ?? null,
      emailVerified: profile.emailVerified === true,
      provider: this.id,
      providerAccountId: String(profile.id),
      userMetadata: cleanMeta({
        name: profile.name,
        username: profile.username,
        avatarUrl: profile.avatarUrl,
      }),
      identityMetadata: { profile: profile.raw },
    });

    return { user, created, profile, tokens };
  }

  private async exchangeCode(code: string, codeVerifier?: string): Promise<TokenResponse> {
    const authStyle = this.preset.tokenAuthStyle ?? "body";
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: this.redirectUri,
    });
    if (codeVerifier) body.set("code_verifier", codeVerifier);

    const headers: Record<string, string> = {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    };
    if (authStyle === "basic") {
      const basic = Buffer.from(`${this.clientId}:${this.clientSecret}`).toString("base64");
      headers.Authorization = `Basic ${basic}`;
    } else {
      body.set("client_id", this.clientId);
      if (authStyle === "body" && this.clientSecret) {
        body.set("client_secret", this.clientSecret);
      }
    }

    let res: Response;
    try {
      res = await this.fetchImpl(this.preset.tokenUrl, {
        method: "POST",
        headers,
        body: body.toString(),
      });
    } catch (err) {
      throw new OAuthError(`${this.name} token exchange request failed: ${String(err)}`);
    }
    if (!res.ok) {
      throw new OAuthError(
        `${this.name} token exchange failed (${res.status}): ${await safeText(res)}`,
      );
    }
    return (await parseTokenBody(res)) as TokenResponse;
  }

  private async resolveProfile(tokens: TokenResponse): Promise<NormalizedProfile> {
    // Custom fetch (Steam, multi-call flows).
    if (this.preset.fetchProfile) {
      return this.preset.fetchProfile(tokens, {
        fetch: this.fetchImpl,
        clientId: this.clientId,
        clientSecret: this.clientSecret,
        redirectUri: this.redirectUri,
      });
    }

    let raw: unknown;
    if (this.preset.useIdToken) {
      if (!tokens.id_token) {
        throw new OAuthError(`${this.name} did not return an id_token.`);
      }
      raw = decodeJwtPayload(tokens.id_token);
    } else {
      if (!this.preset.userInfoUrl) {
        throw new OAuthError(`${this.name} preset has no userInfoUrl or fetchProfile.`);
      }
      if (!tokens.access_token) {
        throw new OAuthError(`${this.name} token response had no access_token.`);
      }
      raw = await this.fetchUserInfo(tokens.access_token);
    }

    const mapper = this.preset.mapProfile ?? defaultMapProfile;
    return mapper(raw, { tokens });
  }

  private async fetchUserInfo(accessToken: string): Promise<unknown> {
    let url = this.preset.userInfoUrl!;
    const headers: Record<string, string> = { Accept: "application/json" };
    if ((this.preset.userInfoAuth ?? "bearer") === "bearer") {
      headers.Authorization = `Bearer ${accessToken}`;
    } else {
      url += `${url.includes("?") ? "&" : "?"}access_token=${encodeURIComponent(accessToken)}`;
    }
    let res: Response;
    try {
      res = await this.fetchImpl(url, { headers });
    } catch (err) {
      throw new OAuthError(`${this.name} userinfo request failed: ${String(err)}`);
    }
    if (!res.ok) {
      throw new OAuthError(
        `${this.name} userinfo failed (${res.status}): ${await safeText(res)}`,
      );
    }
    return res.json();
  }
}

// ─── Default profile mapper (best-effort across common shapes) ─────────────
function defaultMapProfile(raw: unknown): NormalizedProfile {
  const r = (raw ?? {}) as Record<string, unknown>;
  const id =
    r.sub ?? r.id ?? r.user_id ?? r.userId ?? r.uuid ?? r.account_id ?? r.openid;
  const email = (r.email ?? r.mail ?? null) as string | null;
  const emailVerified =
    r.email_verified === true ||
    r.email_verified === "true" ||
    r.verified_email === true;
  return {
    id: id != null ? String(id) : "",
    email: email ? String(email).toLowerCase() : null,
    emailVerified,
    name: (r.name ?? r.display_name ?? r.displayName ?? undefined) as string | undefined,
    username: (r.login ?? r.username ?? r.preferred_username ?? r.screen_name ?? undefined) as
      | string
      | undefined,
    avatarUrl: (r.picture ?? r.avatar_url ?? r.avatar ?? r.image ?? undefined) as
      | string
      | undefined,
    raw,
  };
}

// ─── Helpers ────────────────────────────────────────────────────────────────
function base64url(buf: Buffer): string {
  return buf.toString("base64url");
}

function cleanMeta(obj: Record<string, unknown>): Metadata {
  const out: Metadata = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
  return out;
}

async function parseTokenBody(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text();
  const ct = res.headers.get("content-type") ?? "";
  if (ct.includes("application/json") || text.trim().startsWith("{")) {
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      /* fall through */
    }
  }
  // Some providers (older GitHub) return form-encoded token responses.
  const params = new URLSearchParams(text);
  const out: Record<string, unknown> = {};
  params.forEach((v, k) => {
    out[k] = v;
  });
  return out;
}

/** Decode (without verifying) a JWT payload — used for OIDC id_token profiles. */
export function decodeJwtPayload(jwt: string): Record<string, unknown> {
  const parts = jwt.split(".");
  if (parts.length < 2) throw new OAuthError("Malformed id_token.");
  try {
    return JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
  } catch {
    throw new OAuthError("Could not decode id_token payload.");
  }
}

async function safeText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return "<no body>";
  }
}

export { defaultMapProfile };
