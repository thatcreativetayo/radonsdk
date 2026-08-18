import { OAuthError } from "../../errors.js";
import type { NormalizedProfile, OAuthPreset } from "./engine.js";

/**
 * 50 OAuth provider presets built on the generic {@link OAuthProvider} engine.
 *
 * Each preset is a static description of a provider's endpoints, scopes, and
 * profile shape. No bespoke per-provider classes — a preset is a one-liner away
 * from working (`createOAuthProvider("github", { clientId, clientSecret, redirectUri })`).
 *
 * Some presets need per-instance params (tenant, shop, team). Those are exported
 * as *builder functions* (e.g. `microsoftPreset({ tenant })`) alongside a sane
 * default entry in the registry.
 */

const oidcScopes = ["openid", "email", "profile"];

/** Helper to reduce boilerplate for OpenID-Connect providers with a discovery-style shape. */
function pick(raw: unknown): Record<string, unknown> {
  return (raw ?? {}) as Record<string, unknown>;
}

// ─── Builder-style presets (need per-instance params) ──────────────────────

export function microsoftPreset(opts: { tenant?: string } = {}): OAuthPreset {
  const tenant = opts.tenant ?? "common";
  return {
    id: "microsoft",
    name: "Microsoft",
    authorizationUrl: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize`,
    tokenUrl: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`,
    userInfoUrl: "https://graph.microsoft.com/oidc/userinfo",
    defaultScopes: oidcScopes,
    pkce: true,
  };
}

/** Azure AD (Entra ID) — same endpoints as Microsoft but typically a fixed tenant. */
export function azureAdPreset(opts: { tenant: string }): OAuthPreset {
  return { ...microsoftPreset({ tenant: opts.tenant }), id: "azuread", name: "Azure AD" };
}

export function applePreset(): OAuthPreset {
  return {
    id: "apple",
    name: "Apple",
    authorizationUrl: "https://appleid.apple.com/auth/authorize",
    tokenUrl: "https://appleid.apple.com/auth/token",
    defaultScopes: ["name", "email"],
    useIdToken: true, // Apple returns the profile in the id_token
    tokenAuthStyle: "body",
    extraAuthParams: { response_mode: "form_post" },
    mapProfile: (raw): NormalizedProfile => {
      const r = pick(raw);
      return {
        id: String(r.sub ?? ""),
        email: (r.email as string | undefined)?.toLowerCase() ?? null,
        emailVerified: r.email_verified === "true" || r.email_verified === true,
        raw,
      };
    },
  };
}

export function shopifyPreset(opts: { shop: string }): OAuthPreset {
  const base = `https://${opts.shop}.myshopify.com/admin/oauth`;
  return {
    id: "shopify",
    name: "Shopify",
    authorizationUrl: `${base}/authorize`,
    tokenUrl: `${base}/access_token`,
    userInfoUrl: `https://${opts.shop}.myshopify.com/admin/api/2024-01/shop.json`,
    defaultScopes: ["read_products"],
    mapProfile: (raw): NormalizedProfile => {
      const shop = pick(pick(raw).shop);
      return {
        id: String(shop.id ?? opts.shop),
        email: (shop.email as string | undefined)?.toLowerCase() ?? null,
        name: shop.name as string | undefined,
        raw,
      };
    },
  };
}

export function oktaPreset(opts: { domain: string }): OAuthPreset {
  const base = `https://${opts.domain}/oauth2/v1`;
  return {
    id: "okta",
    name: "Okta",
    authorizationUrl: `${base}/authorize`,
    tokenUrl: `${base}/token`,
    userInfoUrl: `${base}/userinfo`,
    defaultScopes: oidcScopes,
    pkce: true,
  };
}

export function auth0Preset(opts: { domain: string }): OAuthPreset {
  const base = `https://${opts.domain}`;
  return {
    id: "auth0",
    name: "Auth0",
    authorizationUrl: `${base}/authorize`,
    tokenUrl: `${base}/oauth/token`,
    userInfoUrl: `${base}/userinfo`,
    defaultScopes: oidcScopes,
    pkce: true,
  };
}

export function wordpressPreset(opts: { selfHostedUrl?: string } = {}): OAuthPreset {
  // Defaults to WordPress.com; pass selfHostedUrl for a self-hosted OAuth server.
  const base = opts.selfHostedUrl ?? "https://public-api.wordpress.com";
  return {
    id: "wordpress",
    name: "WordPress",
    authorizationUrl: "https://public-api.wordpress.com/oauth2/authorize",
    tokenUrl: "https://public-api.wordpress.com/oauth2/token",
    userInfoUrl: `${base}/rest/v1/me`,
    defaultScopes: ["auth"],
    mapProfile: (raw): NormalizedProfile => {
      const r = pick(raw);
      return {
        id: String(r.ID ?? r.id ?? ""),
        email: (r.email as string | undefined)?.toLowerCase() ?? null,
        emailVerified: r.email_verified === true,
        name: r.display_name as string | undefined,
        username: r.username as string | undefined,
        avatarUrl: r.avatar_URL as string | undefined,
        raw,
      };
    },
  };
}

/** Steam uses OpenID 2.0, not OAuth2. Exposed through the same registry via a custom flow. */
export function steamPreset(opts: { apiKey: string }): OAuthPreset {
  return {
    id: "steam",
    name: "Steam",
    // These are placeholders; Steam's real flow is handled below via fetchProfile
    // + a dedicated helper. The registry entry documents it as OpenID.
    authorizationUrl: "https://steamcommunity.com/openid/login",
    tokenUrl: "",
    async fetchProfile(_tokens, ctx): Promise<NormalizedProfile> {
      // Steam's OpenID flow yields a steamId out-of-band; the code exchange isn't
      // OAuth2. See docs: use `verifySteamOpenId()` then this to fetch the summary.
      throw new OAuthError(
        "Steam uses OpenID 2.0. Use the documented Steam helper (verifySteamOpenId + getSteamProfile) rather than the standard OAuth callback.",
      );
      void ctx;
    },
    mapProfile: (raw): NormalizedProfile => {
      const p = pick(pick(pick(raw).response).players);
      return { id: String((p as Record<string, unknown>).steamid ?? ""), raw };
    },
  };
}

// ─── Static presets registry (id → factory returning an OAuthPreset) ───────
type PresetFactory = () => OAuthPreset;

const github: PresetFactory = () => ({
  id: "github",
  name: "GitHub",
  authorizationUrl: "https://github.com/login/oauth/authorize",
  tokenUrl: "https://github.com/login/oauth/access_token",
  userInfoUrl: "https://api.github.com/user",
  defaultScopes: ["read:user", "user:email"],
  mapProfile: (raw): NormalizedProfile => {
    const r = pick(raw);
    return {
      id: String(r.id ?? ""),
      email: (r.email as string | undefined)?.toLowerCase() ?? null,
      name: r.name as string | undefined,
      username: r.login as string | undefined,
      avatarUrl: r.avatar_url as string | undefined,
      raw,
    };
  },
});

const gitlab: PresetFactory = () => ({
  id: "gitlab",
  name: "GitLab",
  authorizationUrl: "https://gitlab.com/oauth/authorize",
  tokenUrl: "https://gitlab.com/oauth/token",
  userInfoUrl: "https://gitlab.com/oauth/userinfo",
  defaultScopes: ["openid", "read_user", "email"],
  pkce: true,
});

const bitbucket: PresetFactory = () => ({
  id: "bitbucket",
  name: "Bitbucket",
  authorizationUrl: "https://bitbucket.org/site/oauth2/authorize",
  tokenUrl: "https://bitbucket.org/site/oauth2/access_token",
  userInfoUrl: "https://api.bitbucket.org/2.0/user",
  tokenAuthStyle: "basic",
  defaultScopes: ["account", "email"],
  mapProfile: (raw): NormalizedProfile => {
    const r = pick(raw);
    return {
      id: String(r.uuid ?? r.account_id ?? ""),
      name: r.display_name as string | undefined,
      username: r.username as string | undefined,
      avatarUrl: (pick(pick(r.links).avatar).href) as string | undefined,
      raw,
    };
  },
});

const discord: PresetFactory = () => ({
  id: "discord",
  name: "Discord",
  authorizationUrl: "https://discord.com/api/oauth2/authorize",
  tokenUrl: "https://discord.com/api/oauth2/token",
  userInfoUrl: "https://discord.com/api/users/@me",
  defaultScopes: ["identify", "email"],
  mapProfile: (raw): NormalizedProfile => {
    const r = pick(raw);
    const avatar =
      r.avatar && r.id
        ? `https://cdn.discordapp.com/avatars/${r.id}/${r.avatar}.png`
        : undefined;
    return {
      id: String(r.id ?? ""),
      email: (r.email as string | undefined)?.toLowerCase() ?? null,
      emailVerified: r.verified === true,
      username: (r.global_name ?? r.username) as string | undefined,
      avatarUrl: avatar,
      raw,
    };
  },
});

const facebook: PresetFactory = () => ({
  id: "facebook",
  name: "Facebook",
  authorizationUrl: "https://www.facebook.com/v18.0/dialog/oauth",
  tokenUrl: "https://graph.facebook.com/v18.0/oauth/access_token",
  userInfoUrl: "https://graph.facebook.com/me?fields=id,name,email,picture",
  defaultScopes: ["email", "public_profile"],
  mapProfile: (raw): NormalizedProfile => {
    const r = pick(raw);
    return {
      id: String(r.id ?? ""),
      email: (r.email as string | undefined)?.toLowerCase() ?? null,
      name: r.name as string | undefined,
      avatarUrl: (pick(pick(r.picture).data).url) as string | undefined,
      raw,
    };
  },
});

const twitter: PresetFactory = () => ({
  id: "twitter",
  name: "Twitter/X",
  authorizationUrl: "https://twitter.com/i/oauth2/authorize",
  tokenUrl: "https://api.twitter.com/2/oauth2/token",
  userInfoUrl: "https://api.twitter.com/2/users/me?user.fields=profile_image_url",
  defaultScopes: ["tweet.read", "users.read"],
  pkce: true,
  tokenAuthStyle: "basic",
  mapProfile: (raw): NormalizedProfile => {
    const d = pick(pick(raw).data);
    return {
      id: String(d.id ?? ""),
      name: d.name as string | undefined,
      username: d.username as string | undefined,
      avatarUrl: d.profile_image_url as string | undefined,
      raw,
    };
  },
});

const linkedin: PresetFactory = () => ({
  id: "linkedin",
  name: "LinkedIn",
  authorizationUrl: "https://www.linkedin.com/oauth/v2/authorization",
  tokenUrl: "https://www.linkedin.com/oauth/v2/accessToken",
  userInfoUrl: "https://api.linkedin.com/v2/userinfo",
  defaultScopes: oidcScopes,
});

const slack: PresetFactory = () => ({
  id: "slack",
  name: "Slack",
  authorizationUrl: "https://slack.com/openid/connect/authorize",
  tokenUrl: "https://slack.com/api/openid.connect.token",
  userInfoUrl: "https://slack.com/api/openid.connect.userInfo",
  defaultScopes: ["openid", "email", "profile"],
});

const spotify: PresetFactory = () => ({
  id: "spotify",
  name: "Spotify",
  authorizationUrl: "https://accounts.spotify.com/authorize",
  tokenUrl: "https://accounts.spotify.com/api/token",
  userInfoUrl: "https://api.spotify.com/v1/me",
  tokenAuthStyle: "basic",
  defaultScopes: ["user-read-email", "user-read-private"],
  mapProfile: (raw): NormalizedProfile => {
    const r = pick(raw);
    return {
      id: String(r.id ?? ""),
      email: (r.email as string | undefined)?.toLowerCase() ?? null,
      name: r.display_name as string | undefined,
      avatarUrl: (pick((r.images as unknown[])?.[0]).url) as string | undefined,
      raw,
    };
  },
});

const twitch: PresetFactory = () => ({
  id: "twitch",
  name: "Twitch",
  authorizationUrl: "https://id.twitch.tv/oauth2/authorize",
  tokenUrl: "https://id.twitch.tv/oauth2/token",
  userInfoUrl: "https://id.twitch.tv/oauth2/userinfo",
  defaultScopes: ["openid", "user:read:email"],
});

const reddit: PresetFactory = () => ({
  id: "reddit",
  name: "Reddit",
  authorizationUrl: "https://www.reddit.com/api/v1/authorize",
  tokenUrl: "https://www.reddit.com/api/v1/access_token",
  userInfoUrl: "https://oauth.reddit.com/api/v1/me",
  tokenAuthStyle: "basic",
  defaultScopes: ["identity"],
  extraAuthParams: { duration: "temporary" },
  mapProfile: (raw): NormalizedProfile => {
    const r = pick(raw);
    return {
      id: String(r.id ?? ""),
      username: r.name as string | undefined,
      avatarUrl: (r.icon_img as string | undefined)?.split("?")[0],
      raw,
    };
  },
});

const tiktok: PresetFactory = () => ({
  id: "tiktok",
  name: "TikTok",
  authorizationUrl: "https://www.tiktok.com/v2/auth/authorize/",
  tokenUrl: "https://open.tiktokapis.com/v2/oauth/token/",
  userInfoUrl: "https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name,avatar_url",
  defaultScopes: ["user.info.basic"],
  mapProfile: (raw): NormalizedProfile => {
    const u = pick(pick(pick(raw).data).user);
    return {
      id: String(u.open_id ?? ""),
      name: u.display_name as string | undefined,
      avatarUrl: u.avatar_url as string | undefined,
      raw,
    };
  },
});

const snapchat: PresetFactory = () => ({
  id: "snapchat",
  name: "Snapchat",
  authorizationUrl: "https://accounts.snapchat.com/login/oauth2/authorize",
  tokenUrl: "https://accounts.snapchat.com/login/oauth2/access_token",
  userInfoUrl: "https://kit.snapchat.com/v1/me",
  defaultScopes: ["https://auth.snapchat.com/oauth2/api/user.display_name"],
});

const dropbox: PresetFactory = () => ({
  id: "dropbox",
  name: "Dropbox",
  authorizationUrl: "https://www.dropbox.com/oauth2/authorize",
  tokenUrl: "https://api.dropboxapi.com/oauth2/token",
  userInfoUrl: "https://api.dropboxapi.com/2/users/get_current_account",
  defaultScopes: ["account_info.read"],
  extraAuthParams: { token_access_type: "online" },
  mapProfile: (raw): NormalizedProfile => {
    const r = pick(raw);
    return {
      id: String(r.account_id ?? ""),
      email: (r.email as string | undefined)?.toLowerCase() ?? null,
      emailVerified: r.email_verified === true,
      name: (pick(r.name).display_name) as string | undefined,
      raw,
    };
  },
});

const box: PresetFactory = () => ({
  id: "box",
  name: "Box",
  authorizationUrl: "https://account.box.com/api/oauth2/authorize",
  tokenUrl: "https://api.box.com/oauth2/token",
  userInfoUrl: "https://api.box.com/2.0/users/me",
  defaultScopes: [],
  mapProfile: (raw): NormalizedProfile => {
    const r = pick(raw);
    return {
      id: String(r.id ?? ""),
      email: (r.login as string | undefined)?.toLowerCase() ?? null,
      name: r.name as string | undefined,
      avatarUrl: r.avatar_url as string | undefined,
      raw,
    };
  },
});

const zoom: PresetFactory = () => ({
  id: "zoom",
  name: "Zoom",
  authorizationUrl: "https://zoom.us/oauth/authorize",
  tokenUrl: "https://zoom.us/oauth/token",
  userInfoUrl: "https://api.zoom.us/v2/users/me",
  tokenAuthStyle: "basic",
  defaultScopes: ["user:read"],
  mapProfile: (raw): NormalizedProfile => {
    const r = pick(raw);
    return {
      id: String(r.id ?? ""),
      email: (r.email as string | undefined)?.toLowerCase() ?? null,
      emailVerified: r.verified === 1,
      name: `${r.first_name ?? ""} ${r.last_name ?? ""}`.trim() || undefined,
      avatarUrl: r.pic_url as string | undefined,
      raw,
    };
  },
});

const notion: PresetFactory = () => ({
  id: "notion",
  name: "Notion",
  authorizationUrl: "https://api.notion.com/v1/oauth/authorize",
  tokenUrl: "https://api.notion.com/v1/oauth/token",
  tokenAuthStyle: "basic",
  defaultScopes: [],
  extraAuthParams: { owner: "user" },
  // Notion returns the bot/user info in the token response itself.
  fetchProfile: async (tokens): Promise<NormalizedProfile> => {
    const owner = pick(pick((tokens as Record<string, unknown>).owner).user);
    const person = pick(owner.person);
    return {
      id: String(owner.id ?? (tokens as Record<string, unknown>).bot_id ?? ""),
      email: (person.email as string | undefined)?.toLowerCase() ?? null,
      name: owner.name as string | undefined,
      avatarUrl: owner.avatar_url as string | undefined,
      raw: tokens,
    };
  },
});

const figma: PresetFactory = () => ({
  id: "figma",
  name: "Figma",
  authorizationUrl: "https://www.figma.com/oauth",
  tokenUrl: "https://api.figma.com/v1/oauth/token",
  userInfoUrl: "https://api.figma.com/v1/me",
  defaultScopes: ["file_read"],
  mapProfile: (raw): NormalizedProfile => {
    const r = pick(raw);
    return {
      id: String(r.id ?? ""),
      email: (r.email as string | undefined)?.toLowerCase() ?? null,
      name: r.handle as string | undefined,
      avatarUrl: r.img_url as string | undefined,
      raw,
    };
  },
});

const salesforce: PresetFactory = () => ({
  id: "salesforce",
  name: "Salesforce",
  authorizationUrl: "https://login.salesforce.com/services/oauth2/authorize",
  tokenUrl: "https://login.salesforce.com/services/oauth2/token",
  userInfoUrl: "https://login.salesforce.com/services/oauth2/userinfo",
  defaultScopes: ["openid", "email", "profile"],
});

const hubspot: PresetFactory = () => ({
  id: "hubspot",
  name: "HubSpot",
  authorizationUrl: "https://app.hubspot.com/oauth/authorize",
  tokenUrl: "https://api.hubapi.com/oauth/v1/token",
  userInfoUrl: "https://api.hubapi.com/oauth/v1/access-tokens", // used with token in path in practice
  defaultScopes: ["oauth"],
  mapProfile: (raw): NormalizedProfile => {
    const r = pick(raw);
    return {
      id: String(r.user_id ?? r.user ?? ""),
      email: (r.user as string | undefined)?.toLowerCase() ?? null,
      raw,
    };
  },
});

const paypal: PresetFactory = () => ({
  id: "paypal",
  name: "PayPal",
  authorizationUrl: "https://www.paypal.com/signin/authorize",
  tokenUrl: "https://api-m.paypal.com/v1/oauth2/token",
  userInfoUrl: "https://api-m.paypal.com/v1/identity/oauth2/userinfo?schema=paypalv1.1",
  tokenAuthStyle: "basic",
  defaultScopes: ["openid", "email", "profile"],
});

const amazon: PresetFactory = () => ({
  id: "amazon",
  name: "Amazon",
  authorizationUrl: "https://www.amazon.com/ap/oa",
  tokenUrl: "https://api.amazon.com/auth/o2/token",
  userInfoUrl: "https://api.amazon.com/user/profile",
  defaultScopes: ["profile"],
  mapProfile: (raw): NormalizedProfile => {
    const r = pick(raw);
    return {
      id: String(r.user_id ?? ""),
      email: (r.email as string | undefined)?.toLowerCase() ?? null,
      name: r.name as string | undefined,
      raw,
    };
  },
});

const yahoo: PresetFactory = () => ({
  id: "yahoo",
  name: "Yahoo",
  authorizationUrl: "https://api.login.yahoo.com/oauth2/request_auth",
  tokenUrl: "https://api.login.yahoo.com/oauth2/get_token",
  userInfoUrl: "https://api.login.yahoo.com/openid/v1/userinfo",
  tokenAuthStyle: "basic",
  defaultScopes: ["openid", "email", "profile"],
});

const epicGames: PresetFactory = () => ({
  id: "epicgames",
  name: "Epic Games",
  authorizationUrl: "https://www.epicgames.com/id/authorize",
  tokenUrl: "https://api.epicgames.dev/epic/oauth/v1/token",
  userInfoUrl: "https://api.epicgames.dev/epic/oauth/v1/userInfo",
  tokenAuthStyle: "basic",
  defaultScopes: ["basic_profile"],
  mapProfile: (raw): NormalizedProfile => {
    const r = pick(raw);
    return { id: String(r.sub ?? ""), username: r.preferred_username as string | undefined, raw };
  },
});

const battlenet: PresetFactory = () => ({
  id: "battlenet",
  name: "Battle.net",
  authorizationUrl: "https://oauth.battle.net/authorize",
  tokenUrl: "https://oauth.battle.net/token",
  userInfoUrl: "https://oauth.battle.net/userinfo",
  tokenAuthStyle: "basic",
  defaultScopes: ["openid"],
  mapProfile: (raw): NormalizedProfile => {
    const r = pick(raw);
    return { id: String(r.id ?? r.sub ?? ""), username: r.battletag as string | undefined, raw };
  },
});

const roblox: PresetFactory = () => ({
  id: "roblox",
  name: "Roblox",
  authorizationUrl: "https://apis.roblox.com/oauth/v1/authorize",
  tokenUrl: "https://apis.roblox.com/oauth/v1/token",
  userInfoUrl: "https://apis.roblox.com/oauth/v1/userinfo",
  defaultScopes: ["openid", "profile"],
  pkce: true,
  mapProfile: (raw): NormalizedProfile => {
    const r = pick(raw);
    return {
      id: String(r.sub ?? ""),
      username: r.preferred_username as string | undefined,
      name: r.name as string | undefined,
      avatarUrl: r.picture as string | undefined,
      raw,
    };
  },
});

const patreon: PresetFactory = () => ({
  id: "patreon",
  name: "Patreon",
  authorizationUrl: "https://www.patreon.com/oauth2/authorize",
  tokenUrl: "https://www.patreon.com/api/oauth2/token",
  userInfoUrl: "https://www.patreon.com/api/oauth2/v2/identity?fields%5Buser%5D=email,full_name,image_url",
  defaultScopes: ["identity", "identity[email]"],
  mapProfile: (raw): NormalizedProfile => {
    const d = pick(pick(raw).data);
    const a = pick(d.attributes);
    return {
      id: String(d.id ?? ""),
      email: (a.email as string | undefined)?.toLowerCase() ?? null,
      name: a.full_name as string | undefined,
      avatarUrl: a.image_url as string | undefined,
      raw,
    };
  },
});

const strava: PresetFactory = () => ({
  id: "strava",
  name: "Strava",
  authorizationUrl: "https://www.strava.com/oauth/authorize",
  tokenUrl: "https://www.strava.com/oauth/token",
  defaultScopes: ["read"],
  // Strava returns the athlete in the token response.
  fetchProfile: async (tokens): Promise<NormalizedProfile> => {
    const athlete = pick((tokens as Record<string, unknown>).athlete);
    return {
      id: String(athlete.id ?? ""),
      name: `${athlete.firstname ?? ""} ${athlete.lastname ?? ""}`.trim() || undefined,
      username: athlete.username as string | undefined,
      avatarUrl: athlete.profile as string | undefined,
      raw: tokens,
    };
  },
});

const fitbit: PresetFactory = () => ({
  id: "fitbit",
  name: "Fitbit",
  authorizationUrl: "https://www.fitbit.com/oauth2/authorize",
  tokenUrl: "https://api.fitbit.com/oauth2/token",
  userInfoUrl: "https://api.fitbit.com/1/user/-/profile.json",
  tokenAuthStyle: "basic",
  pkce: true,
  defaultScopes: ["profile"],
  mapProfile: (raw): NormalizedProfile => {
    const u = pick(pick(raw).user);
    return {
      id: String(u.encodedId ?? ""),
      name: u.displayName as string | undefined,
      avatarUrl: u.avatar as string | undefined,
      raw,
    };
  },
});

const coinbase: PresetFactory = () => ({
  id: "coinbase",
  name: "Coinbase",
  authorizationUrl: "https://www.coinbase.com/oauth/authorize",
  tokenUrl: "https://api.coinbase.com/oauth/token",
  userInfoUrl: "https://api.coinbase.com/v2/user",
  defaultScopes: ["wallet:user:email", "wallet:user:read"],
  mapProfile: (raw): NormalizedProfile => {
    const d = pick(pick(raw).data);
    return {
      id: String(d.id ?? ""),
      email: (d.email as string | undefined)?.toLowerCase() ?? null,
      name: d.name as string | undefined,
      avatarUrl: d.avatar_url as string | undefined,
      raw,
    };
  },
});

const line: PresetFactory = () => ({
  id: "line",
  name: "LINE",
  authorizationUrl: "https://access.line.me/oauth2/v2.1/authorize",
  tokenUrl: "https://api.line.me/oauth2/v2.1/token",
  userInfoUrl: "https://api.line.me/v2/profile",
  defaultScopes: ["profile", "openid", "email"],
  mapProfile: (raw): NormalizedProfile => {
    const r = pick(raw);
    return {
      id: String(r.userId ?? ""),
      name: r.displayName as string | undefined,
      avatarUrl: r.pictureUrl as string | undefined,
      raw,
    };
  },
});

const wechat: PresetFactory = () => ({
  id: "wechat",
  name: "WeChat",
  authorizationUrl: "https://open.weixin.qq.com/connect/qrconnect",
  tokenUrl: "https://api.weixin.qq.com/sns/oauth2/access_token",
  userInfoUrl: "https://api.weixin.qq.com/sns/userinfo",
  userInfoAuth: "query",
  defaultScopes: ["snsapi_login"],
  mapProfile: (raw): NormalizedProfile => {
    const r = pick(raw);
    return {
      id: String(r.unionid ?? r.openid ?? ""),
      name: r.nickname as string | undefined,
      avatarUrl: r.headimgurl as string | undefined,
      raw,
    };
  },
});

const kakao: PresetFactory = () => ({
  id: "kakao",
  name: "Kakao",
  authorizationUrl: "https://kauth.kakao.com/oauth/authorize",
  tokenUrl: "https://kauth.kakao.com/oauth/token",
  userInfoUrl: "https://kapi.kakao.com/v2/user/me",
  defaultScopes: ["profile_nickname", "account_email"],
  mapProfile: (raw): NormalizedProfile => {
    const r = pick(raw);
    const account = pick(r.kakao_account);
    const profile = pick(account.profile);
    return {
      id: String(r.id ?? ""),
      email: (account.email as string | undefined)?.toLowerCase() ?? null,
      emailVerified: account.is_email_verified === true,
      name: profile.nickname as string | undefined,
      avatarUrl: profile.profile_image_url as string | undefined,
      raw,
    };
  },
});

const naver: PresetFactory = () => ({
  id: "naver",
  name: "Naver",
  authorizationUrl: "https://nid.naver.com/oauth2.0/authorize",
  tokenUrl: "https://nid.naver.com/oauth2.0/token",
  userInfoUrl: "https://openapi.naver.com/v1/nid/me",
  defaultScopes: [],
  mapProfile: (raw): NormalizedProfile => {
    const r = pick(pick(raw).response);
    return {
      id: String(r.id ?? ""),
      email: (r.email as string | undefined)?.toLowerCase() ?? null,
      name: r.name as string | undefined,
      avatarUrl: r.profile_image as string | undefined,
      raw,
    };
  },
});

const vk: PresetFactory = () => ({
  id: "vk",
  name: "VK",
  authorizationUrl: "https://oauth.vk.com/authorize",
  tokenUrl: "https://oauth.vk.com/access_token",
  userInfoUrl: "https://api.vk.com/method/users.get?v=5.131&fields=photo_200",
  defaultScopes: ["email"],
  // VK returns email in the token response and profile in a wrapped array.
  mapProfile: (raw, ctx): NormalizedProfile => {
    const arr = pick(raw).response as unknown[] | undefined;
    const u = pick(arr?.[0]);
    const email = (ctx.tokens as Record<string, unknown>).email as string | undefined;
    return {
      id: String(u.id ?? (ctx.tokens as Record<string, unknown>).user_id ?? ""),
      email: email?.toLowerCase() ?? null,
      name: `${u.first_name ?? ""} ${u.last_name ?? ""}`.trim() || undefined,
      avatarUrl: u.photo_200 as string | undefined,
      raw,
    };
  },
});

const mailru: PresetFactory = () => ({
  id: "mailru",
  name: "Mail.ru",
  authorizationUrl: "https://oauth.mail.ru/login",
  tokenUrl: "https://oauth.mail.ru/token",
  userInfoUrl: "https://oauth.mail.ru/userinfo",
  defaultScopes: ["userinfo"],
});

const instagram: PresetFactory = () => ({
  id: "instagram",
  name: "Instagram",
  authorizationUrl: "https://api.instagram.com/oauth/authorize",
  tokenUrl: "https://api.instagram.com/oauth/access_token",
  userInfoUrl: "https://graph.instagram.com/me?fields=id,username",
  defaultScopes: ["user_profile"],
  mapProfile: (raw): NormalizedProfile => {
    const r = pick(raw);
    return { id: String(r.id ?? ""), username: r.username as string | undefined, raw };
  },
});

const pinterest: PresetFactory = () => ({
  id: "pinterest",
  name: "Pinterest",
  authorizationUrl: "https://www.pinterest.com/oauth/",
  tokenUrl: "https://api.pinterest.com/v5/oauth/token",
  userInfoUrl: "https://api.pinterest.com/v5/user_account",
  tokenAuthStyle: "basic",
  defaultScopes: ["user_accounts:read"],
  mapProfile: (raw): NormalizedProfile => {
    const r = pick(raw);
    return {
      id: String(r.username ?? ""),
      username: r.username as string | undefined,
      avatarUrl: r.profile_image as string | undefined,
      raw,
    };
  },
});

const dribbble: PresetFactory = () => ({
  id: "dribbble",
  name: "Dribbble",
  authorizationUrl: "https://dribbble.com/oauth/authorize",
  tokenUrl: "https://dribbble.com/oauth/token",
  userInfoUrl: "https://api.dribbble.com/v2/user",
  defaultScopes: ["public"],
  mapProfile: (raw): NormalizedProfile => {
    const r = pick(raw);
    return {
      id: String(r.id ?? ""),
      email: (r.email as string | undefined)?.toLowerCase() ?? null,
      name: r.name as string | undefined,
      username: r.login as string | undefined,
      avatarUrl: r.avatar_url as string | undefined,
      raw,
    };
  },
});

const behance: PresetFactory = () => ({
  id: "behance",
  name: "Behance",
  authorizationUrl: "https://www.behance.net/v2/oauth/authenticate",
  tokenUrl: "https://www.behance.net/v2/oauth/token",
  userInfoUrl: "https://api.behance.net/v2/user",
  defaultScopes: ["Login"],
});

const zoho: PresetFactory = () => ({
  id: "zoho",
  name: "Zoho",
  authorizationUrl: "https://accounts.zoho.com/oauth/v2/auth",
  tokenUrl: "https://accounts.zoho.com/oauth/v2/token",
  userInfoUrl: "https://accounts.zoho.com/oauth/user/info",
  defaultScopes: ["AaaServer.profile.READ", "email"],
  extraAuthParams: { access_type: "online" },
  mapProfile: (raw): NormalizedProfile => {
    const r = pick(raw);
    return {
      id: String(r.ZUID ?? r.zuid ?? ""),
      email: (r.Email ?? r.email) ? String(r.Email ?? r.email).toLowerCase() : null,
      name: (r.Display_Name ?? r.First_Name) as string | undefined,
      raw,
    };
  },
});

const digitalocean: PresetFactory = () => ({
  id: "digitalocean",
  name: "DigitalOcean",
  authorizationUrl: "https://cloud.digitalocean.com/v1/oauth/authorize",
  tokenUrl: "https://cloud.digitalocean.com/v1/oauth/token",
  userInfoUrl: "https://api.digitalocean.com/v2/account",
  defaultScopes: ["read"],
  mapProfile: (raw): NormalizedProfile => {
    const a = pick(pick(raw).account);
    return {
      id: String(a.uuid ?? ""),
      email: (a.email as string | undefined)?.toLowerCase() ?? null,
      emailVerified: a.email_verified === true,
      raw,
    };
  },
});

/**
 * The preset registry. Keys are the stable provider slugs. Entries needing
 * per-instance params are also exported as builder functions above; their
 * registry entry uses a documented default.
 */
export const OAUTH_PRESETS: Record<string, PresetFactory> = {
  github,
  gitlab,
  bitbucket,
  discord,
  facebook,
  twitter,
  linkedin,
  slack,
  spotify,
  twitch,
  reddit,
  tiktok,
  snapchat,
  dropbox,
  box,
  zoom,
  notion,
  figma,
  salesforce,
  hubspot,
  paypal,
  amazon,
  yahoo,
  epicgames: epicGames,
  battlenet,
  roblox,
  patreon,
  strava,
  fitbit,
  coinbase,
  line,
  wechat,
  kakao,
  naver,
  vk,
  mailru,
  instagram,
  pinterest,
  dribbble,
  behance,
  zoho,
  digitalocean,
  // Builder-backed presets with documented defaults:
  microsoft: () => microsoftPreset(),
  azuread: () => azureAdPreset({ tenant: "common" }),
  apple: () => applePreset(),
  wordpress: () => wordpressPreset(),
  okta: () => oktaPreset({ domain: process.env.RADON_OKTA_DOMAIN ?? "example.okta.com" }),
  auth0: () => auth0Preset({ domain: process.env.RADON_AUTH0_DOMAIN ?? "example.us.auth0.com" }),
  shopify: () => shopifyPreset({ shop: process.env.RADON_SHOPIFY_SHOP ?? "example" }),
  steam: () => steamPreset({ apiKey: process.env.RADON_STEAM_API_KEY ?? "" }),
};

/** All supported preset ids (50). */
export const OAUTH_PROVIDER_IDS = Object.keys(OAUTH_PRESETS);

/** Look up a preset factory by id, or throw a helpful error. */
export function getPreset(id: string): OAuthPreset {
  const factory = OAUTH_PRESETS[id];
  if (!factory) {
    throw new OAuthError(
      `Unknown OAuth provider "${id}". Known providers: ${OAUTH_PROVIDER_IDS.join(", ")}. ` +
        `For anything else, pass a custom OAuthPreset to createOAuthProvider().`,
    );
  }
  return factory();
}
