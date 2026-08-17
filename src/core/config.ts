import type { ModelProvider } from "./provider.js";

/**
 * Per-provider options. Every field is optional because credentials default to
 * `RADON_<SLUG>_*` environment variables — the library never asks you to hand it
 * secrets in code. Whatever you do put here is provider-specific and validated by
 * that adapter; unknown keys are ignored. The reserved keys below are read
 * uniformly by {@link BaseProvider}.
 */
export interface ProviderOptions {
  /** API key/token. Falls back to `RADON_<SLUG>_API_KEY`. */
  apiKey?: string;
  /** Override the provider's base URL (self-hosted gateways, proxies, Azure, …). */
  baseUrl?: string;
  /** Default model for this provider, overriding the adapter's built-in default. */
  defaultModel?: string;
  /** Default embedding model for this provider. */
  defaultEmbeddingModel?: string;
  [key: string]: unknown;
}

/**
 * Advanced Radon Pro license configuration. Most consumers just set the
 * top-level `licenseKey`; this is for overriding the verify endpoint or injecting
 * fetch in tests. Mirrors the other Radon SDKs' `LicenseConfig`.
 */
export interface LicenseConfig {
  /** The license key. Falls back to `licenseKey`, then RADON_LICENSE_KEY. */
  key?: string;
  /** Verify endpoint URL. Falls back to RADON_LICENSE_URL / the hosted service. */
  verifyUrl?: string;
  /** Print the "licensed to" console watermark on init. Default true. */
  watermark?: boolean;
  /** Injectable fetch (tests). */
  fetch?: typeof fetch;
}

export interface RadonAIConfig {
  /**
   * Which providers to enable, keyed by provider slug (e.g. `openai`, `anthropic`,
   * `groq`). The value is that provider's options; leave it `{}` to rely entirely
   * on `RADON_<SLUG>_*` env vars.
   */
  providers: Partial<Record<string, ProviderOptions>>;
  /**
   * The provider used when `chat()`/`stream()`/`embed()` are called without an
   * explicit one. Defaults to the sole configured provider, or the first if
   * several.
   */
  defaultProvider?: string;
  /**
   * Radon Pro license key. Required if any configured provider is Pro (i.e. not
   * one of openai/anthropic/groq), or to use a Pro *feature* (embeddings, vision,
   * structured output, fallback chains) on any provider. Falls back to the
   * `RADON_LICENSE_KEY` env var. Verified in `await ai.init()`.
   */
  licenseKey?: string;
  /** Advanced license configuration (endpoint, watermark, injectable fetch). */
  license?: LicenseConfig;
  /** Injectable fetch (proxies, instrumentation, tests). Defaults to global fetch. */
  fetch?: typeof fetch;
  /** Injectable clock (tests). Defaults to `() => new Date()`. */
  now?: () => Date;
}

/** A bring-your-own provider registered directly on a facade instance (optional). */
export type ProviderRegistration = () => Promise<{ new (ctx: never): ModelProvider }>;
