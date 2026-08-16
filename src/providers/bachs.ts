import { createHmac } from "node:crypto";
import { BaseProvider } from "../core/base-provider.js";
import { HttpClient } from "../core/http.js";
import { formatMinorUnits, toMinorUnits } from "../core/money.js";
import { InvalidConfigError, WebhookSignatureError } from "../errors.js";
import { bodyToString, header, safeEqual } from "../core/signature.js";
import type { CancelSubscriptionOptions, ProviderCapabilities } from "../core/provider.js";
import type {
  ChargeInput,
  ChargeResult,
  ChargeStatus,
  NormalizedEvent,
  NormalizedEventType,
  RefundInput,
  RefundResult,
  SubscriptionInput,
  SubscriptionResult,
  WebhookRequest,
} from "../core/types.js";

/**
 * Bachs adapter — https://docs.bachs.io  (Free tier)
 *
 * Payments & billing for African-founded SaaS with global reach: hosted/overlay
 * checkout, subscriptions with trials/proration, and settlement in NGN/GHS/KES/
 * ZAR (plus USD/EUR/GBP). USDT/USDC are available as checkout *rails* — the money
 * still settles to fiat, so this adapter reports `crypto: false` (no native
 * crypto amount is returned; contrast with the Coinbase/OpenNode adapters).
 *
 * IMPORTANT — money units: unlike every other Radon adapter, Bachs uses
 * **decimal-string** amounts with an ISO-4217 currency ("29.00"), never minor
 * units. Radon stores minor units, so this adapter converts on the wire with
 * {@link formatMinorUnits} (out) and {@link toMinorUnits} (back).
 *
 * Sandbox vs live is a key-prefix swap (confirmed): `sk_sandbox_` keys hit
 * `sandbox-api.bachs.io`, `sk_live_` keys hit `api.bachs.io`. This maps onto
 * Radon's `mode` — the adapter picks the base URL from `mode` and rejects a key
 * whose prefix contradicts it.
 *
 * Subscriptions have no direct create endpoint (confirmed): a subscription is
 * created by completing a checkout for a recurring product. So
 * `createSubscription` opens a recurring checkout and returns its redirect.
 *
 * Metered/usage-based billing is intentionally NOT modeled: Bachs's public API
 * exposes no meter/usage-record endpoint, so there is nothing to call and the
 * core `ChargeInput`/`SubscriptionInput` types are left unchanged.
 *
 * Failed-payment recovery (retry-with-backoff) is handled server-side by Bachs
 * and surfaces through the `invoice.payment_failed` / `collection.failed`
 * webhook events, which flow into the normalized events and the existing
 * `onPaymentFailed` hook — no bespoke hook is needed.
 *
 * Credentials: `secretKey`/`RADON_BACHS_SECRET_KEY`, webhook signing secret
 * `webhookSecret`/`RADON_BACHS_WEBHOOK_SECRET`.
 */
export class BachsProvider extends BaseProvider {
  readonly name = "bachs";
  readonly capabilities: ProviderCapabilities = {
    charge: true,
    refund: true,
    partialRefund: true,
    subscriptions: true,
    webhooks: true,
    redirect: true,
    crypto: false, // USDT/USDC are checkout rails; settlement is fiat.
    currencies: ["NGN", "GHS", "KES", "ZAR", "USD", "EUR", "GBP"],
  };

  private client(): HttpClient {
    const key = this.credential("secretKey");
    this.assertKeyMatchesMode(key);
    const base = this.isTest ? "https://sandbox-api.bachs.io" : "https://api.bachs.io";
    return this.http(base, { Authorization: `Bearer ${key}` });
  }

  /** Bachs routes by key prefix; reject a key that contradicts the configured mode. */
  private assertKeyMatchesMode(key: string): void {
    if (this.isTest && key.startsWith("sk_live_")) {
      throw new InvalidConfigError(
        'Bachs is in test mode but a live key ("sk_live_…") was supplied. Use a "sk_sandbox_…" key or set mode: "live".',
      );
    }
    if (!this.isTest && key.startsWith("sk_sandbox_")) {
      throw new InvalidConfigError(
        'Bachs is in live mode but a sandbox key ("sk_sandbox_…") was supplied. Use a "sk_live_…" key or set mode: "test".',
      );
    }
  }

  async charge(input: ChargeInput): Promise<ChargeResult> {
    const currency = input.amount.currency.toUpperCase();
    const amount = formatMinorUnits(input.amount.amount, currency); // decimal string, e.g. "1500.00"
    const opts = input.providerOptions ?? {};

    // Bachs checkout is product-based; for an arbitrary amount we use ad-hoc
    // pricing. Pass `providerOptions.product_cart` for catalog items instead.
    // VERIFY vs sandbox: exact ad-hoc price field on the checkout-session body.
    const res = await this.client().request<BachsCheckoutSession>("/v1/checkout/sessions", {
      method: "POST",
      headers: input.idempotencyKey ? { "Idempotency-Key": input.idempotencyKey } : undefined,
      json: {
        customer: input.customer
          ? { email: input.customer.email, name: input.customer.name }
          : undefined,
        product_cart: opts["product_cart"],
        // Ad-hoc one-off price when no catalog product is supplied.
        price: opts["product_cart"] ? undefined : { amount, currency },
        success_url: input.returnUrl,
        cancel_url: opts["cancelUrl"] as string | undefined,
        reference: input.reference,
        metadata: input.metadata,
      },
    });

    return {
      id: res.id,
      status: mapCheckoutStatus(res.status),
      amount: input.amount,
      provider: this.name,
      redirectUrl: res.checkout_url,
      metadata: { checkoutId: res.id, paymentId: res.payment_id, ...(input.metadata ?? {}) },
      raw: res,
      createdAt: res.created_at ? new Date(res.created_at) : this.now(),
    };
  }

  override async retrieveCharge(id: string): Promise<ChargeResult> {
    // Accept a payment id (pay_/pmt_) or a checkout-session id (chk_).
    const isCheckout = id.startsWith("chk_");
    const path = isCheckout
      ? `/v1/checkout/sessions/${encodeURIComponent(id)}`
      : `/v1/payments/${encodeURIComponent(id)}`;
    const res = await this.client().request<BachsCheckoutSession & BachsPayment>(path);

    const currency = (res.currency ?? "USD").toUpperCase();
    const amount = res.amount != null ? toMinorUnits(Number(res.amount), currency) : 0;
    return {
      id: res.id,
      status: isCheckout ? mapCheckoutStatus(res.status) : mapPaymentStatus(res.status),
      amount: { amount, currency },
      provider: this.name,
      redirectUrl: res.checkout_url,
      failureReason: res.failure_reason,
      metadata: { paymentId: res.payment_id ?? res.id },
      raw: res,
      createdAt: res.created_at ? new Date(res.created_at) : this.now(),
    };
  }

  async refund(input: RefundInput): Promise<RefundResult> {
    const res = await this.client().request<BachsRefund>("/v1/refunds", {
      method: "POST",
      headers: input.idempotencyKey ? { "Idempotency-Key": input.idempotencyKey } : undefined,
      json: {
        payment_id: input.chargeId,
        // Omit `amount` for a full refund; decimal string for a partial one.
        amount: input.amount
          ? formatMinorUnits(input.amount.amount, input.amount.currency)
          : undefined,
        reason: input.reason,
      },
    });
    const currency = (res.currency ?? input.amount?.currency ?? "USD").toUpperCase();
    return {
      id: res.id,
      chargeId: input.chargeId,
      status: mapRefundStatus(res.status),
      amount: input.amount ?? (res.amount != null ? { amount: toMinorUnits(Number(res.amount), currency), currency } : { amount: 0, currency }),
      provider: this.name,
      metadata: this.meta(input.metadata),
      raw: res,
      createdAt: res.created_at ? new Date(res.created_at) : this.now(),
    };
  }

  override async createSubscription(input: SubscriptionInput): Promise<SubscriptionResult> {
    // Bachs has no create-subscription endpoint; a subscription is created by
    // completing a checkout for a recurring product. `planId` is that product id.
    if (!input.planId) {
      throw new InvalidConfigError(
        "Bachs subscriptions require `planId` — the id of a recurring Bachs product. " +
          "The customer completes the returned checkout to start the subscription.",
      );
    }
    const res = await this.client().request<BachsCheckoutSession>("/v1/checkout/sessions", {
      method: "POST",
      json: {
        customer: { email: input.customer.email, name: input.customer.name },
        product_cart: [{ product_id: input.planId, quantity: 1 }],
        success_url: (input.providerOptions?.["successUrl"] as string | undefined),
        metadata: input.metadata,
      },
    });
    return {
      id: res.subscription_id ?? res.id,
      status: "incomplete", // becomes active once the customer completes checkout
      provider: this.name,
      customer: input.customer,
      redirectUrl: res.checkout_url,
      metadata: this.meta(input.metadata),
      raw: res,
      createdAt: res.created_at ? new Date(res.created_at) : this.now(),
    };
  }

  override async cancelSubscription(id: string, options?: CancelSubscriptionOptions): Promise<void> {
    await this.client().request(`/v1/subscriptions/${encodeURIComponent(id)}/cancel`, {
      method: "POST",
      json: { cancel_at_period_end: options?.atPeriodEnd ?? false },
    });
  }

  override async retrieveSubscription(id: string): Promise<SubscriptionResult> {
    const res = await this.client().request<BachsSubscription>(
      `/v1/subscriptions/${encodeURIComponent(id)}`,
    );
    return {
      id: res.id,
      status: mapSubscriptionStatus(res.status),
      provider: this.name,
      customer: { id: res.customer_id, email: res.customer_email },
      currentPeriodEnd: res.current_period_end ? new Date(res.current_period_end) : undefined,
      metadata: {},
      raw: res,
      createdAt: res.created_at ? new Date(res.created_at) : this.now(),
    };
  }

  parseWebhook(request: WebhookRequest, secret?: string): NormalizedEvent {
    const signingSecret = secret ?? this.webhookSecret() ?? this.optionalCredential("webhookSecret");
    if (!signingSecret) throw new WebhookSignatureError(this.name, "No webhook secret configured.");

    const raw = bodyToString(request.body);
    // Bachs signs `${timestamp}.${rawBody}` with HMAC-SHA256 and enforces a 300s
    // window; the event type is read from the signed body, not a header.
    // VERIFY vs sandbox: exact header name (assumed Stripe-style `bachs-signature: t=…,v1=…`).
    const sigHeader = header(request.headers, "bachs-signature") ?? header(request.headers, "x-bachs-signature");
    if (!sigHeader) throw new WebhookSignatureError(this.name, "Missing bachs-signature header.");

    const { timestamp, signature } = parseSignatureHeader(sigHeader, header(request.headers, "bachs-timestamp"));
    if (!timestamp || !signature) throw new WebhookSignatureError(this.name, "Malformed signature header.");

    // Replay protection: reject deliveries outside a 300-second tolerance window.
    const ageSec = Math.abs(this.now().getTime() / 1000 - Number(timestamp));
    if (!Number.isFinite(ageSec) || ageSec > 300) {
      throw new WebhookSignatureError(this.name, "Webhook timestamp outside the tolerance window.");
    }

    const expected = createHmac("sha256", signingSecret).update(`${timestamp}.${raw}`).digest("hex");
    if (!safeEqual(expected, signature)) throw new WebhookSignatureError(this.name);

    const event = JSON.parse(raw) as BachsWebhookEvent;
    const data = (event.data ?? {}) as BachsEventData;
    const currency = (data.currency ?? "USD").toUpperCase();
    return {
      type: mapBachsEvent(event.type),
      provider: this.name,
      id: event.id ?? "",
      objectId: data.id ?? data.reference ?? data.payment_id,
      amount: data.amount != null ? { amount: toMinorUnits(Number(data.amount), currency), currency } : undefined,
      providerEventType: event.type ?? "unknown",
      occurredAt: event.created_at ? new Date(event.created_at) : this.now(),
      raw: event,
    };
  }
}

/** Parse a Stripe-style `t=<ts>,v1=<hex>` header, or fall back to a separate timestamp header + bare signature. */
function parseSignatureHeader(
  sigHeader: string,
  timestampHeader: string | undefined,
): { timestamp?: string; signature?: string } {
  if (sigHeader.includes("t=") || sigHeader.includes("v1=")) {
    let timestamp: string | undefined;
    let signature: string | undefined;
    for (const part of sigHeader.split(",")) {
      const [k, v] = part.split("=");
      if (k?.trim() === "t") timestamp = v?.trim();
      if (k?.trim() === "v1") signature = v?.trim();
    }
    return { timestamp, signature };
  }
  // Fallback: bare hex signature in the header, timestamp in its own header.
  return { timestamp: timestampHeader, signature: sigHeader.trim() };
}

function mapCheckoutStatus(status: string | undefined): ChargeStatus {
  switch ((status ?? "").toLowerCase()) {
    case "complete":
    case "completed":
    case "paid":
      return "succeeded";
    case "expired":
      return "cancelled";
    case "open":
    case "pending":
    default:
      return "requires_action";
  }
}

function mapPaymentStatus(status: string | undefined): ChargeStatus {
  switch ((status ?? "").toLowerCase()) {
    case "succeeded":
    case "paid":
    case "complete":
    case "completed":
      return "succeeded";
    case "failed":
      return "failed";
    case "pending":
    case "processing":
      return "pending";
    case "canceled":
    case "cancelled":
      return "cancelled";
    default:
      return "pending";
  }
}

function mapRefundStatus(status: string | undefined): RefundResult["status"] {
  switch ((status ?? "").toLowerCase()) {
    case "paid":
    case "succeeded":
    case "completed":
      return "succeeded";
    case "failed":
      return "failed";
    default:
      return "pending";
  }
}

function mapSubscriptionStatus(status: string | undefined): SubscriptionResult["status"] {
  switch ((status ?? "").toLowerCase()) {
    case "active":
      return "active";
    case "trialing":
      return "trialing";
    case "past_due":
      return "past_due";
    case "paused":
      return "paused";
    case "canceled":
    case "cancelled":
      return "cancelled";
    default:
      return "incomplete";
  }
}

function mapBachsEvent(type: string | undefined): NormalizedEventType {
  switch (type) {
    case "collection.succeeded":
      return "payment.succeeded";
    case "collection.failed":
      return "payment.failed";
    case "customer.subscription.created":
      return "subscription.created";
    case "customer.subscription.updated":
      return "subscription.updated";
    case "customer.subscription.deleted":
      return "subscription.cancelled";
    case "refund.paid":
      return "refund.issued";
    case "dispute.created":
      return "dispute.opened";
    case "invoice.paid":
      return "invoice.paid";
    default:
      return "unknown";
  }
}

// ── Minimal Bachs shapes. ────────────────────────────────────────────────────
interface BachsCheckoutSession {
  id: string;
  checkout_url?: string;
  status?: string;
  payment_id?: string;
  subscription_id?: string;
  created_at?: string;
}
interface BachsPayment {
  id: string;
  status?: string;
  amount?: number | string;
  currency?: string;
  failure_reason?: string;
  payment_id?: string;
  created_at?: string;
}
interface BachsRefund {
  id: string;
  status?: string;
  amount?: number | string;
  currency?: string;
  created_at?: string;
}
interface BachsSubscription {
  id: string;
  status?: string;
  customer_id?: string;
  customer_email?: string;
  current_period_end?: string;
  created_at?: string;
}
interface BachsEventData {
  id?: string;
  reference?: string;
  payment_id?: string;
  amount?: number | string;
  currency?: string;
}
interface BachsWebhookEvent {
  id?: string;
  type?: string;
  created_at?: string;
  data?: BachsEventData;
}
