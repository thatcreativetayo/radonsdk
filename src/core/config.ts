import type { CouponStore } from "../coupons/store.js";
import type { NormalizedEvent } from "./types.js";
import type { Mode } from "./types.js";

/**
 * Per-provider options. Every field is optional here because credentials
 * default to `RADON_<SLUG>_*` environment variables — the library never asks you
 * to hand it secrets in code. Whatever you do put here is provider-specific and
 * validated by that adapter; unknown keys are ignored. The one reserved key is
 * `webhookSecret`, read uniformly by the webhook layer.
 */
export interface ProviderOptions {
  /** Secret used to verify this provider's webhook signatures. */
  webhookSecret?: string;
  [key: string]: unknown;
}

/** Handler invoked when a hook/event listener throws. */
export type HookErrorHandler = (error: unknown, hook: string) => void;

/** Handler for a normalized webhook event (see the hook system). */
export type EventHandler = (event: NormalizedEvent) => void | Promise<void>;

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

export interface RadonPaymentsConfig {
  /**
   * Which providers to enable, keyed by provider slug (e.g. `stripe`, `paystack`).
   * The value is that provider's options; leave it `{}` to rely entirely on
   * `RADON_<SLUG>_*` env vars.
   */
  providers: Partial<Record<string, ProviderOptions>>;
  /**
   * `test` points every configured provider at its sandbox keys/endpoints;
   * `live` uses production. One flag flips them all. Default `"test"`.
   */
  mode?: Mode;
  /**
   * The provider used when `charge()`/`refund()` are called without an explicit
   * one. Defaults to the sole configured provider, or the first if several.
   */
  defaultProvider?: string;
  /** Storage for the coupon engine. Defaults to an in-memory store. */
  couponStore?: CouponStore;
  /**
   * Radon Pro license key. Required if any configured provider is Pro (i.e. not
   * one of stripe/paystack/paypal/opay/bachs). Falls back to the
   * `RADON_LICENSE_KEY` env var. Verified in `await payments.init()`.
   */
  licenseKey?: string;
  /** Advanced license configuration (endpoint, watermark, injectable fetch). */
  license?: LicenseConfig;
  /** Injectable fetch (proxies, instrumentation, tests). Defaults to global fetch. */
  fetch?: typeof fetch;
  /** Injectable clock (tests). Defaults to `() => new Date()`. */
  now?: () => Date;
  /** Called when a hook/event handler throws. Defaults to `console.error`. */
  onHookError?: HookErrorHandler;
}
