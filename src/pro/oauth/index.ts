import type { RadonEngine } from "../../engine/radon.js";
import {
  OAuthProvider,
  type OAuthPreset,
  type OAuthProviderOptions,
} from "./engine.js";
import { getPreset } from "./presets.js";

export {
  OAuthProvider,
  type OAuthPreset,
  type OAuthProviderOptions,
  type NormalizedProfile,
  type AuthUrlInput,
  type AuthUrlResult,
  type OAuthCallbackInput,
  type OAuthCallbackResult,
  type TokenResponse,
  type TokenAuthStyle,
  decodeJwtPayload,
  defaultMapProfile,
} from "./engine.js";

export {
  OAUTH_PRESETS,
  OAUTH_PROVIDER_IDS,
  getPreset,
  microsoftPreset,
  azureAdPreset,
  applePreset,
  shopifyPreset,
  oktaPreset,
  auth0Preset,
  wordpressPreset,
  steamPreset,
} from "./presets.js";

/** Options for {@link createOAuthProvider} — everything except the preset/engine. */
export interface CreateOAuthOptions
  extends Omit<OAuthProviderOptions, "preset" | "engine"> {
  engine: RadonEngine;
}

/**
 * Create an OAuth provider from a built-in preset id (e.g. `"github"`) or a
 * fully custom {@link OAuthPreset}. This is the one-liner entry point used by
 * both the SDK and consumers adding a provider that isn't in the built-in 50.
 *
 * @example
 * // Built-in preset:
 * const github = createOAuthProvider("github", { engine, clientId, clientSecret, redirectUri });
 *
 * @example
 * // Any provider not on the list — supply your own preset:
 * const custom = createOAuthProvider(
 *   { id: "acme", name: "Acme", authorizationUrl, tokenUrl, userInfoUrl, defaultScopes: ["email"] },
 *   { engine, clientId, clientSecret, redirectUri },
 * );
 */
export function createOAuthProvider(
  presetOrId: string | OAuthPreset,
  options: CreateOAuthOptions,
): OAuthProvider {
  const preset = typeof presetOrId === "string" ? getPreset(presetOrId) : presetOrId;
  return new OAuthProvider({ ...options, preset });
}
