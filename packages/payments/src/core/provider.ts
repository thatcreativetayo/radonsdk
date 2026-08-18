import type { Mode } from "./types.js";
import type {
  ChargeInput,
  ChargeResult,
  NormalizedEvent,
  RefundInput,
  RefundResult,
  SubscriptionInput,
  SubscriptionResult,
  WebhookRequest,
} from "./types.js";

/**
 * What a provider can and can't do. Every adapter declares this statically so
 * callers (and the SDK facade) can introspect before calling — and so the "no
 * silent stubs" rule is enforceable: if `capabilities.subscriptions` is false,
 * `createSubscription` throws a typed `UnsupportedOperationError`, never a bare
 * `throw new Error("not implemented")`.
 */
export interface ProviderCapabilities {
  /** Can create charges. True for every provider (it's the reason they exist). */
  charge: boolean;
  /** Supports refunds via API (many crypto providers do not). */
  refund: boolean;
  /** Supports partial (amount-specified) refunds, not just full ones. */
  partialRefund: boolean;
  /** Supports recurring subscriptions. */
  subscriptions: boolean;
  /** Delivers signed webhooks Radon can verify & normalize. */
  webhooks: boolean;
  /** Charges are completed via a hosted redirect rather than a direct API charge. */
  redirect: boolean;
  /** Settles in crypto and returns native-asset amounts. */
  crypto: boolean;
  /** ISO-4217 codes (or crypto tickers) the adapter is known to handle. */
  currencies?: string[];
}

/**
 * Everything the registry hands an adapter at construction time. Adapters read
 * their credentials from `options` first, then fall back to `RADON_<SLUG>_*`
 * env vars — Radon never stores or manages provider secrets itself (same
 * philosophy as `@radonsdk/auth`). `mode` decides sandbox vs live endpoints and
 * keys; `fetch`/`now` are injectable for testing.
 */
export interface ProviderContext {
  mode: Mode;
  /** Provider-specific options from the app's `providers` config block. */
  options: Record<string, unknown>;
  /** Fetch implementation (defaults to global fetch). */
  fetch: typeof fetch;
  /** Clock, injectable for deterministic tests. */
  now: () => Date;
}

/** The shape of an adapter class the registry can construct. */
export interface ProviderConstructor {
  new (context: ProviderContext): PaymentProvider;
}

/**
 * THE interface. All 30 built-in adapters — and any bring-your-own provider —
 * implement exactly this. Provider-specific quirks are absorbed inside the
 * adapter; they never leak onto the public API.
 *
 * Required everywhere: `charge`, `refund`, `parseWebhook`, and the `name` /
 * `capabilities` descriptors. Subscription and charge-lifecycle methods
 * (`retrieveCharge`, `createSubscription`, `cancelSubscription`) are optional
 * because they're genuinely universal only for some providers — an adapter that
 * can't do them simply omits them, and the SDK facade raises a clear
 * `UnsupportedOperationError` naming the provider and operation.
 *
 * Design note (worth confirming): the original sketch had `verifyWebhook(payload,
 * signature)`. Real signature schemes need the raw body bytes plus several
 * headers (Stripe's `Stripe-Signature`, timestamps, per-endpoint secrets), so
 * this interface takes a `WebhookRequest` and both verifies AND normalizes in
 * one call — returning a `NormalizedEvent`. Verification can be async (PayPal
 * verifies via an API round-trip), hence `Promise<…>` is allowed.
 */
export interface PaymentProvider {
  /** Stable slug, e.g. "stripe", "paystack", "coinbase". Matches the config key. */
  readonly name: string;
  /** Static capability descriptor (see {@link ProviderCapabilities}). */
  readonly capabilities: ProviderCapabilities;

  /** Optional one-time async setup (validate creds, fetch an OAuth token). */
  init?(): Promise<void>;

  // ── charging ──────────────────────────────────────────────────────────────
  /** Create a charge. Returns immediately with a status; may require a redirect. */
  charge(input: ChargeInput): Promise<ChargeResult>;
  /** Look up a charge by id — used to confirm redirect/async flows. */
  retrieveCharge?(id: string): Promise<ChargeResult>;

  // ── refunds ─────────────────────────────────────────────────────────────
  /** Refund a charge fully or partially. */
  refund(input: RefundInput): Promise<RefundResult>;

  // ── subscriptions (optional — see `capabilities.subscriptions`) ───────────
  createSubscription?(input: SubscriptionInput): Promise<SubscriptionResult>;
  cancelSubscription?(id: string, options?: CancelSubscriptionOptions): Promise<void>;
  retrieveSubscription?(id: string): Promise<SubscriptionResult>;

  // ── webhooks ──────────────────────────────────────────────────────────────
  /**
   * Verify the signature on a raw webhook request and normalize it into a
   * {@link NormalizedEvent}. Throws {@link WebhookSignatureError} if the
   * signature doesn't verify — callers must treat a throw as "reject the
   * request". `secret` overrides the adapter's configured webhook secret.
   */
  parseWebhook(
    request: WebhookRequest,
    secret?: string,
  ): NormalizedEvent | Promise<NormalizedEvent>;
}

export interface CancelSubscriptionOptions {
  /** Cancel at the end of the current period instead of immediately. */
  atPeriodEnd?: boolean;
}
