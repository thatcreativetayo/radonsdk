import type { CryptoAmount, Money } from "./money.js";

/**
 * The shared vocabulary every provider adapter speaks. These types are the
 * public contract: a caller writes against `ChargeInput`/`ChargeResult` once and
 * the exact same code drives Stripe, Paystack, or Coinbase Commerce. Anything a
 * specific provider needs beyond this goes in `metadata` or `providerOptions` —
 * never as a new top-level method on the public API.
 */

/** Arbitrary consumer-defined data echoed back where the provider supports it. */
export type Metadata = Record<string, unknown>;

/** Test/sandbox vs live. One flag flips every configured provider at once. */
export type Mode = "test" | "live";

/** Minimal customer descriptor. Providers use what they support and ignore the rest. */
export interface Customer {
  /** Provider-agnostic id you use to correlate; passed through as metadata. */
  id?: string;
  email?: string;
  name?: string;
  /** E.164 phone, e.g. "+2348012345678". Required by some African providers. */
  phone?: string;
}

/** A single line item, used by BNPL providers (Klarna, Afterpay) that require an itemized cart. */
export interface LineItem {
  name: string;
  /** Quantity; defaults to 1 when omitted. */
  quantity?: number;
  /** Unit price in minor units of the charge currency. */
  unitAmount: number;
  /** Optional SKU / product reference. */
  sku?: string;
}

/**
 * How the money is captured. Not every provider supports every method; the
 * adapter maps this to the provider's own terms and throws
 * `UnsupportedOperationError` if the method is impossible there.
 */
export type PaymentMethodType =
  | "card"
  | "bank_transfer"
  | "bank_debit"       // ACH / SEPA / GoCardless-style direct debit
  | "wallet"           // Apple/Google Pay, Alipay, WeChat, Skrill wallet
  | "bnpl"             // Klarna, Afterpay
  | "crypto"
  | "redirect";        // generic hosted-checkout redirect

/**
 * A reference to a payment instrument. Radon never touches raw PANs — you pass
 * a provider-tokenized instrument (Stripe `pm_…`, Braintree nonce, etc.) via
 * `token`, or omit it entirely to use the hosted-redirect flow.
 */
export interface PaymentMethod {
  type: PaymentMethodType;
  /** A provider tokenized instrument id / nonce. Never a raw card number. */
  token?: string;
  /** For crypto: which asset the customer wants to pay in (e.g. "BTC"). */
  asset?: string;
}

// ─── charge ─────────────────────────────────────────────────────────────────

export interface ChargeInput {
  /** Amount to charge, as integer minor units + currency (see {@link Money}). */
  amount: Money;
  /** The instrument to charge. Omit to get a hosted-checkout redirect back. */
  paymentMethod?: PaymentMethod;
  customer?: Customer;
  /** Human-readable description shown on statements / dashboards where supported. */
  description?: string;
  /** Your own idempotency key; adapters forward it to providers that support one. */
  idempotencyKey?: string;
  /** Where to send the customer after a hosted/redirect flow completes. */
  returnUrl?: string;
  /** Itemized cart — required by BNPL providers, optional elsewhere. */
  lineItems?: LineItem[];
  /** Your own order/reference id, forwarded to providers that echo one back. */
  reference?: string;
  /**
   * A coupon code to apply *before* charging. The core coupon engine resolves
   * and validates it, then reduces `amount` — the provider only ever sees the
   * final discounted total. See {@link AppliedCoupon} on the result.
   */
  coupon?: string;
  metadata?: Metadata;
  /**
   * Escape hatch for provider-specific request fields that have no home in the
   * normalized shape. Merged into the outgoing request by the adapter. Using
   * this ties that call to one provider — documented, but discouraged.
   */
  providerOptions?: Record<string, unknown>;
}

/** Lifecycle status of a charge, normalized across every provider. */
export type ChargeStatus =
  | "succeeded"        // money captured
  | "pending"          // provider is processing (async settlement, bank debit)
  | "requires_action"  // needs the customer to do something (3DS, redirect, send crypto)
  | "failed"
  | "cancelled";

/** A coupon that was applied to a charge, echoed back for receipts/audit. */
export interface AppliedCoupon {
  code: string;
  /** Minor units removed from the original amount. */
  amountDiscounted: number;
  /** The amount that would have been charged without the coupon. */
  originalAmount: number;
}

export interface ChargeResult {
  /** The provider's id for this charge/transaction/payment intent. */
  id: string;
  status: ChargeStatus;
  /** The amount actually charged (post-coupon), as stored by the provider. */
  amount: Money;
  provider: string;
  /**
   * Present when `status === "requires_action"`: send the customer here to
   * finish (hosted checkout, 3DS challenge, or a crypto payment page).
   */
  redirectUrl?: string;
  /**
   * For crypto providers: the native asset amount the customer must send, plus
   * the fiat-equivalent that was quoted. Both are always returned so callers can
   * show "pay 0.0021 BTC (≈ $100.00)".
   */
  crypto?: {
    /** Native amount + asset the customer pays. */
    amount: CryptoAmount;
    /** The fiat price this crypto amount was quoted against. */
    fiatEquivalent: Money;
    /** On-chain address / Lightning invoice to pay, when the provider exposes one. */
    address?: string;
  };
  /** Coupon applied by the core engine, if any. */
  coupon?: AppliedCoupon;
  /** Provider's own status/decline reason, verbatim, when the charge didn't succeed. */
  failureReason?: string;
  metadata: Metadata;
  /** The untouched provider response, for fields Radon doesn't normalize. */
  raw: unknown;
  createdAt: Date;
}

// ─── subscriptions ──────────────────────────────────────────────────────────

export type BillingInterval = "day" | "week" | "month" | "year";

export interface SubscriptionInput {
  customer: Customer;
  /**
   * A provider-side plan/price id (Stripe `price_…`, Paystack plan code, …).
   * Preferred when the provider models plans as first-class objects.
   */
  planId?: string;
  /**
   * Inline plan definition, for providers that accept amount+interval directly
   * instead of a pre-created plan. Adapters use whichever their API needs.
   */
  plan?: {
    amount: Money;
    interval: BillingInterval;
    /** e.g. `interval: "month", intervalCount: 3` → quarterly. Default 1. */
    intervalCount?: number;
  };
  paymentMethod?: PaymentMethod;
  /** Free-trial length in days, where the provider supports trials. */
  trialDays?: number;
  coupon?: string;
  metadata?: Metadata;
  providerOptions?: Record<string, unknown>;
}

export type SubscriptionStatus =
  | "active"
  | "trialing"
  | "past_due"
  | "paused"
  | "cancelled"
  | "incomplete";

export interface SubscriptionResult {
  id: string;
  status: SubscriptionStatus;
  provider: string;
  customer: Customer;
  /** When set, the customer must visit here to authorize the first payment. */
  redirectUrl?: string;
  /** Start of the current billing period, when the provider reports it. */
  currentPeriodStart?: Date;
  /** End of the current billing period / next charge date, when reported. */
  currentPeriodEnd?: Date;
  metadata: Metadata;
  raw: unknown;
  createdAt: Date;
}

// ─── refunds ────────────────────────────────────────────────────────────────

export interface RefundInput {
  /** The charge/transaction id to refund (a {@link ChargeResult.id}). */
  chargeId: string;
  /**
   * Amount to refund. Omit for a full refund. Must be ≤ the original charge and
   * in the same currency.
   */
  amount?: Money;
  /** Optional reason, forwarded where the provider records one. */
  reason?: string;
  idempotencyKey?: string;
  metadata?: Metadata;
  providerOptions?: Record<string, unknown>;
}

export type RefundStatus = "succeeded" | "pending" | "failed";

export interface RefundResult {
  id: string;
  chargeId: string;
  status: RefundStatus;
  amount: Money;
  provider: string;
  metadata: Metadata;
  raw: unknown;
  createdAt: Date;
}

// ─── normalized webhook event ────────────────────────────────────────────────

/**
 * The one event vocabulary every provider's webhooks collapse into. A dev writes
 * a single `switch (event.type)` and it works no matter which providers are
 * live. Provider-specific event names are mapped inside the adapter's
 * `parseWebhook`; anything Radon doesn't model maps to `type: "unknown"` with the
 * original payload preserved in `raw`.
 */
export type NormalizedEventType =
  | "payment.succeeded"
  | "payment.failed"
  | "subscription.created"
  | "subscription.updated"
  | "subscription.cancelled"
  | "refund.issued"
  | "dispute.opened"
  | "invoice.paid"
  | "unknown";

export interface NormalizedEvent {
  /** The normalized event type — branch on this. */
  type: NormalizedEventType;
  /** Which provider delivered it. */
  provider: string;
  /** The provider's event id, for idempotent handling / dedupe. */
  id: string;
  /**
   * The primary object id this event concerns (charge id, subscription id,
   * refund id), when one applies.
   */
  objectId?: string;
  /** Normalized amount, when the event carries one (payments, refunds, invoices). */
  amount?: Money;
  /** The provider's original event name, e.g. "charge.succeeded", verbatim. */
  providerEventType: string;
  /** Event time as reported by the provider, when present (else receipt time). */
  occurredAt: Date;
  /** The full, untouched provider payload. */
  raw: unknown;
}

/**
 * A framework-agnostic view of an inbound webhook request. Adapters need the raw
 * body bytes/string (signatures are computed over the exact bytes, so a parsed
 * object won't do) and the headers. Radon ships helpers to build this from
 * Express/Fastify/Next requests, but the core only depends on this shape.
 */
export interface WebhookRequest {
  /** The raw request body EXACTLY as received — string or Buffer, never parsed. */
  body: string | Buffer;
  /** Header map with lowercase keys. */
  headers: Record<string, string | string[] | undefined>;
}
