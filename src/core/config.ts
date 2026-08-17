import type { TemplateStore } from "../templates/store.js";
import type { EmailEvent } from "./types.js";

/**
 * Per-provider options. Every field is optional here because credentials default
 * to `RADON_<SLUG>_*` environment variables — the library never asks you to hand
 * it secrets in code. Whatever you do put here is provider-specific and validated
 * by that adapter; unknown keys are ignored. The one reserved key is
 * `webhookSecret`, read uniformly by the webhook layer.
 */
export interface ProviderOptions {
  /** Secret used to verify this provider's delivery-webhook signatures. */
  webhookSecret?: string;
  [key: string]: unknown;
}

/** Handler invoked when a hook/event listener throws. */
export type HookErrorHandler = (error: unknown, hook: string) => void;

/** Handler for a normalized webhook event (see the hook system). */
export type EventHandler = (event: EmailEvent) => void | Promise<void>;

/**
 * Advanced Radon Pro license configuration. Most consumers just set the
 * top-level `licenseKey`; this is for overriding the verify endpoint or injecting
 * fetch in tests. Mirrors `@radonsdk/auth`'s and `@radonsdk/payments`'s
 * `LicenseConfig`.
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

export interface RadonEmailConfig {
  /**
   * Which providers to enable, keyed by provider slug (e.g. `resend`, `termii`).
   * The value is that provider's options; leave it `{}` to rely entirely on
   * `RADON_<SLUG>_*` env vars.
   */
  providers: Partial<Record<string, ProviderOptions>>;
  /**
   * The provider used when `send()`/`sendBatch()` are called without an explicit
   * one. Defaults to the sole configured provider, or must be set if several.
   */
  defaultProvider?: string;
  /**
   * A default From address applied to every message that doesn't set its own,
   * e.g. "Acme <hello@acme.com>". Individual messages and provider options can
   * still override it.
   */
  defaultFrom?: string;
  /**
   * Storage for the Pro template store. Defaults to an in-memory store. Managing
   * templates (register/update/delete) is a Pro feature; see `email.templates`.
   */
  templateStore?: TemplateStore;
  /**
   * Radon Pro license key. Required if any configured provider is Pro OR any Pro
   * feature (batch, template management, webhook normalization) is used. Falls
   * back to the `RADON_LICENSE_KEY` env var. Verified in `await email.init()`.
   */
  licenseKey?: string;
  /** Advanced license configuration (endpoint, watermark, injectable fetch). */
  license?: LicenseConfig;
  /** Injectable fetch (proxies, instrumentation, tests). Defaults to global fetch. */
  fetch?: typeof fetch;
  /** Injectable clock (tests). Defaults to `() => new Date()`. */
  now?: () => Date;
  /** Called when a hook/event handler throws. Defaults to `console.error`. */
  onEventError?: HookErrorHandler;
}
