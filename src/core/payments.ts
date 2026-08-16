import { InvalidConfigError, LicenseRequiredError, ProviderNotConfiguredError } from "../errors.js";
import { registerBuiltins } from "../builtins.js";
import { CouponEngine } from "../coupons/engine.js";
import { InMemoryCouponStore } from "../coupons/store.js";
import { HookRegistry } from "../hooks/registry.js";
import type { ChargeMiddleware, LifecycleHooks, Plugin } from "../hooks/registry.js";
import { WebhookRouter } from "../webhooks/router.js";
import { LicenseClient } from "../pro/license.js";
import { getFetch } from "./http.js";
import { getProviderLoader } from "./registry.js";
import { isProProvider } from "./tiers.js";
import type { CancelSubscriptionOptions, PaymentProvider, ProviderContext } from "./provider.js";
import type { RadonPaymentsConfig } from "./config.js";
import type {
  ChargeInput,
  ChargeResult,
  Mode,
  RefundInput,
  RefundResult,
  SubscriptionInput,
  SubscriptionResult,
} from "./types.js";

/** Options accepted by the operation methods to target a specific provider. */
export interface OperationOptions {
  /** Provider slug to use for this call; defaults to the configured default. */
  provider?: string;
}

/**
 * The top-level SDK — the primary public API of `@radonsdk/payments`.
 *
 * Configure the providers you use; call `charge()` / `refund()` /
 * `subscriptions.*` against a single unified shape. Switching providers is a
 * config change, never a code change. Coupons, hooks, and webhook normalization
 * are wired in automatically.
 *
 * @example
 * const payments = new RadonPayments({
 *   mode: "test",
 *   providers: { stripe: {}, paystack: {} }, // creds come from RADON_*_ env vars
 *   defaultProvider: "stripe",
 * });
 *
 * const charge = await payments.charge({
 *   amount: money(1999, "USD"),
 *   customer: { email: "ada@example.com" },
 * });
 *
 * // Same code, different provider:
 * await payments.charge({ amount: money(500000, "NGN") }, { provider: "paystack" });
 */
export class RadonPayments {
  /** The coupon engine (create/validate/apply/expire). */
  readonly coupons: CouponEngine;
  /** The single dev-facing webhook entry point. */
  readonly webhooks: WebhookRouter;

  private readonly config: RadonPaymentsConfig;
  private readonly mode: Mode;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;
  private readonly hooks: HookRegistry;

  /** Cache of instantiated providers, keyed by slug (lazy-loaded on first use). */
  private readonly instances = new Map<string, Promise<PaymentProvider>>();
  private readonly configuredSlugs: string[];

  /** Pro-license state. `_proConfigured` is true when any configured provider is Pro. */
  private readonly licenseClient?: LicenseClient;
  private readonly proConfigured: boolean;
  private licensed = false;

  constructor(config: RadonPaymentsConfig) {
    // Ensure the built-in adapters are registered before any provider resolves.
    // Custom registrations via registerProvider() still take precedence.
    registerBuiltins();

    this.config = config;
    this.mode = config.mode ?? "test";
    this.fetchImpl = getFetch(config.fetch);
    this.now = config.now ?? (() => new Date());
    this.hooks = new HookRegistry(config.onHookError);

    this.configuredSlugs = Object.keys(config.providers).map((s) => s.toLowerCase());
    if (this.configuredSlugs.length === 0) {
      throw new InvalidConfigError(
        "No providers configured. Add at least one to the `providers` config, e.g. { stripe: {} }.",
      );
    }

    // A Radon Pro license is required when any configured provider is Pro-gated.
    // Free providers (stripe/paystack/paypal/opay/bachs) never need one.
    this.proConfigured = this.configuredSlugs.some(isProProvider);
    const licenseKey = config.license?.key ?? config.licenseKey ?? process.env.RADON_LICENSE_KEY;
    if (this.proConfigured && licenseKey) {
      this.licenseClient = new LicenseClient({
        licenseKey,
        verifyUrl: config.license?.verifyUrl,
        watermark: config.license?.watermark,
        fetch: config.license?.fetch ?? config.fetch,
      });
    }

    this.coupons = new CouponEngine(config.couponStore ?? new InMemoryCouponStore(), this.now);
    this.webhooks = new WebhookRouter(
      (slug) => this.provider(slug),
      () => this.configuredSlugs,
      this.hooks,
    );
  }

  /** The provider used when a call doesn't name one. */
  get defaultProvider(): string {
    const explicit = this.config.defaultProvider?.toLowerCase();
    if (explicit) {
      if (!this.configuredSlugs.includes(explicit)) {
        throw new InvalidConfigError(
          `defaultProvider "${explicit}" is not in the configured providers (${this.configuredSlugs.join(", ")}).`,
        );
      }
      return explicit;
    }
    if (this.configuredSlugs.length === 1) return this.configuredSlugs[0]!;
    throw new InvalidConfigError(
      `Several providers are configured (${this.configuredSlugs.join(", ")}) but no \`defaultProvider\`. ` +
        `Set one, or pass { provider } to each call.`,
    );
  }

  /**
   * Verify the Pro license (if any Pro provider is configured), then eagerly
   * load and initialize every configured provider (validating credentials and
   * running each adapter's `init()`). Call this at boot to fail fast.
   *
   * Throws {@link LicenseRequiredError} if a Pro provider is configured without a
   * license key, or {@link LicenseInvalidError} if verification fails. Free-only
   * setups need no license and may skip `init()` entirely (providers load lazily).
   */
  async init(): Promise<void> {
    if (this.proConfigured) {
      if (!this.licenseClient) throw new LicenseRequiredError(this.firstProSlug());
      await this.licenseClient.verify(); // throws LicenseInvalidError on failure
      this.licensed = true;
    }
    await Promise.all(this.configuredSlugs.map((slug) => this.provider(slug)));
  }

  /** Whether the Pro tier is unlocked (a valid license was confirmed in init()). */
  get isLicensed(): boolean {
    return this.licensed;
  }

  /** The first configured Pro provider slug (for a clear error message). */
  private firstProSlug(): string {
    return this.configuredSlugs.find(isProProvider) ?? "pro";
  }

  /**
   * Get (lazy-load, construct, `init()`, and cache) a configured provider by
   * slug. The adapter module is only imported the first time it's needed. Pro
   * providers require a license verified via `init()` — see {@link isProProvider}.
   */
  provider(slug?: string): Promise<PaymentProvider> {
    const key = (slug ?? this.defaultProvider).toLowerCase();
    if (!this.configuredSlugs.includes(key)) throw new ProviderNotConfiguredError(key);
    // Gate: Pro providers only resolve once a license has been verified in init().
    if (isProProvider(key) && !this.licensed) throw new LicenseRequiredError(key);

    let existing = this.instances.get(key);
    if (existing) return existing;

    const created = this.loadProvider(key);
    this.instances.set(key, created);
    return created;
  }

  private async loadProvider(slug: string): Promise<PaymentProvider> {
    const loader = getProviderLoader(slug);
    const Ctor = await loader();
    const context: ProviderContext = {
      mode: this.mode,
      options: (this.config.providers[slug] ?? {}) as Record<string, unknown>,
      fetch: this.fetchImpl,
      now: this.now,
    };
    const instance = new Ctor(context);
    if (instance.init) await instance.init();
    return instance;
  }

  // ─── operations ─────────────────────────────────────────────────────────

  /**
   * Charge a customer. Runs registered charge middleware, applies a coupon (if
   * `input.coupon` is set) before the provider ever sees the amount, then fires
   * `onPaymentSucceeded` / `onPaymentFailed`.
   */
  async charge(input: ChargeInput, options: OperationOptions = {}): Promise<ChargeResult> {
    return this.hooks.runChargeMiddleware(input, (finalInput) =>
      this.coreCharge(finalInput, options),
    );
  }

  private async coreCharge(input: ChargeInput, options: OperationOptions): Promise<ChargeResult> {
    const provider = await this.provider(options.provider);

    let chargeInput = input;
    let applied: ChargeResult["coupon"];
    if (input.coupon) {
      const discount = await this.coupons.apply(
        input.coupon,
        input.amount,
        input.customer?.id ?? input.customer?.email,
      );
      chargeInput = {
        ...input,
        amount: { amount: discount.finalAmount, currency: discount.currency },
      };
      applied = {
        code: discount.coupon.code,
        amountDiscounted: discount.amountDiscounted,
        originalAmount: discount.originalAmount,
      };
    }

    const result = await provider.charge(chargeInput);
    if (applied) result.coupon = applied;

    if (result.status === "succeeded") {
      if (input.coupon && applied) {
        await this.coupons.redeem(
          applied.code,
          applied.amountDiscounted,
          input.customer?.id ?? input.customer?.email,
        );
      }
      await this.hooks.emit("onPaymentSucceeded", result);
    } else if (result.status === "failed") {
      await this.hooks.emit("onPaymentFailed", result);
    }
    return result;
  }

  /** Refund a charge (full or partial), then fire `onRefundIssued`. */
  async refund(input: RefundInput, options: OperationOptions = {}): Promise<RefundResult> {
    const provider = await this.provider(options.provider);
    const result = await provider.refund(input);
    if (result.status !== "failed") await this.hooks.emit("onRefundIssued", result);
    return result;
  }

  /** Look up a charge by id (for confirming redirect/async flows). */
  async retrieveCharge(id: string, options: OperationOptions = {}): Promise<ChargeResult> {
    const provider = await this.provider(options.provider);
    if (!provider.retrieveCharge) {
      throw new ProviderNotConfiguredError(`${provider.name}.retrieveCharge`);
    }
    return provider.retrieveCharge(id);
  }

  /** Subscription operations, namespaced. */
  readonly subscriptions = {
    create: async (
      input: SubscriptionInput,
      options: OperationOptions = {},
    ): Promise<SubscriptionResult> => {
      const provider = await this.provider(options.provider);
      if (!provider.createSubscription) {
        throw new ProviderNotConfiguredError(`${provider.name}.createSubscription`);
      }
      const result = await provider.createSubscription(input);
      await this.hooks.emit("onSubscriptionCreated", result);
      return result;
    },
    cancel: async (
      id: string,
      options: OperationOptions & CancelSubscriptionOptions = {},
    ): Promise<void> => {
      const provider = await this.provider(options.provider);
      if (!provider.cancelSubscription) {
        throw new ProviderNotConfiguredError(`${provider.name}.cancelSubscription`);
      }
      await provider.cancelSubscription(id, { atPeriodEnd: options.atPeriodEnd });
      await this.hooks.emit("onSubscriptionCancelled", id);
    },
    retrieve: async (
      id: string,
      options: OperationOptions = {},
    ): Promise<SubscriptionResult> => {
      const provider = await this.provider(options.provider);
      if (!provider.retrieveSubscription) {
        throw new ProviderNotConfiguredError(`${provider.name}.retrieveSubscription`);
      }
      return provider.retrieveSubscription(id);
    },
  };

  // ─── plugins / hooks ──────────────────────────────────────────────────────

  /** Install a plugin (a bundle of hooks + charge middleware). */
  use(plugin: Plugin): this {
    this.hooks.use(plugin);
    return this;
  }

  /** Register a single lifecycle hook. Returns an unsubscribe function. */
  on<E extends keyof LifecycleHooks>(
    event: E,
    handler: NonNullable<LifecycleHooks[E]>,
  ): () => void {
    return this.hooks.on(event, handler);
  }

  /** Add charge middleware directly (an around-style `(input, next) => …`). */
  useMiddleware(middleware: ChargeMiddleware): this {
    this.hooks.useMiddleware(middleware);
    return this;
  }
}

/** Convenience factory. Equivalent to `new RadonPayments(config)`. */
export function createPayments(config: RadonPaymentsConfig): RadonPayments {
  return new RadonPayments(config);
}
