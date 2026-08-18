import type { Mode } from "./types.js";

/**
 * Per-provider options. Every field is optional here because credentials
 * default to `RADON_<SLUG>_*` environment variables — the library never asks
 * you to hand it secrets in code. Whatever you do put here is provider-specific
 * and validated by that adapter; unknown keys are ignored. Common reserved keys
 * (`bucket`, `region`, `endpoint`, `publicUrl`) are read uniformly by the
 * S3-compatible base and documented per adapter.
 */
export interface ProviderOptions {
  /** The bucket / container / storage-zone name this provider operates on. */
  bucket?: string;
  /** Region, where the provider is region-scoped (S3 family). */
  region?: string;
  /** Custom endpoint / base URL override (S3-compatible or self-hosted stores). */
  endpoint?: string;
  /** Base URL used to build public object URLs (a CDN domain, custom domain, …). */
  publicUrl?: string;
  [key: string]: unknown;
}

/**
 * Advanced Radon Pro license configuration. Most consumers just set the
 * top-level `licenseKey`; this is for overriding the verify endpoint or
 * injecting fetch in tests. Mirrors `@radonsdk/auth`'s `LicenseConfig`.
 */
export interface LicenseConfig {
  /** The license key (e.g. "radon_…"). Falls back to `licenseKey`, then RADON_LICENSE_KEY. */
  key?: string;
  /** Verify endpoint URL. Falls back to RADON_LICENSE_URL / the hosted service. */
  verifyUrl?: string;
  /** Print the "licensed to" console watermark on init. Default true. */
  watermark?: boolean;
  /** Injectable fetch (tests). */
  fetch?: typeof fetch;
}

export interface RadonStorageConfig {
  /**
   * Which providers to enable, keyed by provider slug (e.g. `s3`, `r2`, `local`,
   * `supabase`). The value is that provider's options; leave it `{}` to rely
   * entirely on `RADON_<SLUG>_*` env vars.
   */
  providers: Partial<Record<string, ProviderOptions>>;
  /**
   * `test` points providers that distinguish sandbox vs production at their test
   * endpoints; `live` uses production. Most object stores ignore it. Default `"test"`.
   */
  mode?: Mode;
  /**
   * The provider used when `upload()`/`getUrl()`/… are called without an
   * explicit one. Defaults to the sole configured provider, or the first if
   * several. Ignored when a `failover` chain is set.
   */
  defaultProvider?: string;
  /**
   * An ordered failover chain of provider slugs. When set, operations try each
   * provider in turn until one succeeds. **Pro feature** — requires a license.
   * Each slug must also appear in `providers`.
   */
  failover?: string[];
  /**
   * Radon Pro license key. Required if any configured provider is Pro (i.e. not
   * one of s3/r2/local), or if you use a Pro-only feature (resumable upload,
   * failover). Falls back to the `RADON_LICENSE_KEY` env var. Verified in
   * `await storage.init()`.
   */
  licenseKey?: string;
  /** Advanced license configuration (endpoint, watermark, injectable fetch). */
  license?: LicenseConfig;
  /** Injectable fetch (proxies, instrumentation, tests). Defaults to global fetch. */
  fetch?: typeof fetch;
  /** Injectable clock (tests, deterministic SigV4). Defaults to `() => new Date()`. */
  now?: () => Date;
}
