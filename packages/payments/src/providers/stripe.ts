import { BaseProvider } from "../core/base-provider.js";
import { HttpClient } from "../core/http.js";
import { WebhookSignatureError } from "../errors.js";
import { bodyToString, header, hmac, safeEqual } from "../core/signature.js";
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
 * Stripe adapter — https://docs.stripe.com/api
 *
 * Uses the PaymentIntents API for charges (the modern, 3DS/SCA-ready flow), the
 * Refunds API, and the Subscriptions API. Talks to the REST API directly with
 * `fetch` and form-encoded bodies (Stripe's wire format) — no `stripe` SDK
 * dependency. Stripe amounts are already integer minor units, so `Money.amount`
 * maps 1:1.
 *
 * Credentials: `secretKey` option or `RADON_STRIPE_SECRET_KEY`. Webhook secret:
 * `webhookSecret` option or `RADON_STRIPE_WEBHOOK_SECRET`. The `mode` flag is
 * informational here — Stripe decides test vs live from the key prefix
 * (`sk_test_…` vs `sk_live_…`).
 */
export class StripeProvider extends BaseProvider {
  readonly name = "stripe";
  readonly capabilities: ProviderCapabilities = {
    charge: true,
    refund: true,
    partialRefund: true,
    subscriptions: true,
    webhooks: true,
    redirect: true,
    crypto: false,
  };

  private client(): HttpClient {
    const key = this.credential("secretKey");
    return this.http("https://api.stripe.com/v1", {
      Authorization: `Bearer ${key}`,
    });
  }

  async charge(input: ChargeInput): Promise<ChargeResult> {
    const form: Record<string, string | number | boolean | undefined> = {
      amount: input.amount.amount,
      currency: input.amount.currency.toLowerCase(),
      description: input.description,
      "automatic_payment_methods[enabled]": input.paymentMethod?.token ? undefined : true,
      "automatic_payment_methods[allow_redirects]": input.paymentMethod?.token
        ? undefined
        : "always",
    };
    if (input.paymentMethod?.token) {
      form["payment_method"] = input.paymentMethod.token;
      form["confirm"] = true;
      if (input.returnUrl) form["return_url"] = input.returnUrl;
    }
    if (input.customer?.email) form["receipt_email"] = input.customer.email;
    this.applyMetadata(form, input.metadata);

    const headers: Record<string, string> = {};
    if (input.idempotencyKey) headers["Idempotency-Key"] = input.idempotencyKey;

    const intent = await this.client().request<StripePaymentIntent>("/payment_intents", {
      method: "POST",
      form,
      headers,
    });
    return this.toChargeResult(intent);
  }

  override async retrieveCharge(id: string): Promise<ChargeResult> {
    const intent = await this.client().request<StripePaymentIntent>(`/payment_intents/${id}`);
    return this.toChargeResult(intent);
  }

  async refund(input: RefundInput): Promise<RefundResult> {
    const form: Record<string, string | number | boolean | undefined> = {
      payment_intent: input.chargeId,
      amount: input.amount?.amount,
      reason: normalizeRefundReason(input.reason),
    };
    this.applyMetadata(form, input.metadata);
    const headers: Record<string, string> = {};
    if (input.idempotencyKey) headers["Idempotency-Key"] = input.idempotencyKey;

    const refund = await this.client().request<StripeRefund>("/refunds", {
      method: "POST",
      form,
      headers,
    });
    return {
      id: refund.id,
      chargeId: input.chargeId,
      status: refund.status === "succeeded" ? "succeeded" : refund.status === "failed" ? "failed" : "pending",
      amount: { amount: refund.amount, currency: refund.currency.toUpperCase() },
      provider: this.name,
      metadata: this.meta(input.metadata),
      raw: refund,
      createdAt: new Date(refund.created * 1000),
    };
  }

  override async createSubscription(input: SubscriptionInput): Promise<SubscriptionResult> {
    const customerId = await this.resolveCustomer(input);
    const form: Record<string, string | number | boolean | undefined> = {
      customer: customerId,
      "items[0][price]": input.planId,
      trial_period_days: input.trialDays,
      "payment_behavior": "default_incomplete",
      "expand[0]": "latest_invoice.payment_intent",
    };
    if (input.paymentMethod?.token) form["default_payment_method"] = input.paymentMethod.token;
    this.applyMetadata(form, input.metadata);

    const sub = await this.client().request<StripeSubscription>("/subscriptions", {
      method: "POST",
      form,
    });
    return this.toSubscriptionResult(sub, input);
  }

  override async cancelSubscription(id: string, options?: CancelSubscriptionOptions): Promise<void> {
    if (options?.atPeriodEnd) {
      await this.client().request(`/subscriptions/${id}`, {
        method: "POST",
        form: { cancel_at_period_end: true },
      });
    } else {
      await this.client().request(`/subscriptions/${id}`, { method: "DELETE" });
    }
  }

  override async retrieveSubscription(id: string): Promise<SubscriptionResult> {
    const sub = await this.client().request<StripeSubscription>(`/subscriptions/${id}`);
    return this.toSubscriptionResult(sub, { customer: {} });
  }

  parseWebhook(request: WebhookRequest, secret?: string): NormalizedEvent {
    const signingSecret = secret ?? this.webhookSecret();
    if (!signingSecret) throw new WebhookSignatureError(this.name, "No webhook secret configured.");

    const raw = bodyToString(request.body);
    const sigHeader = header(request.headers, "stripe-signature");
    if (!sigHeader) throw new WebhookSignatureError(this.name, "Missing Stripe-Signature header.");

    // Header form: "t=timestamp,v1=signature[,v1=signature…]".
    const parts = Object.fromEntries(
      sigHeader.split(",").map((kv) => {
        const [k, v] = kv.split("=");
        return [k?.trim(), v?.trim()];
      }),
    );
    const timestamp = parts["t"];
    const v1 = parts["v1"];
    if (!timestamp || !v1) throw new WebhookSignatureError(this.name, "Malformed Stripe-Signature header.");

    const expected = hmac("sha256", signingSecret, `${timestamp}.${raw}`);
    if (!safeEqual(expected, v1)) throw new WebhookSignatureError(this.name);

    const event = JSON.parse(raw) as StripeEvent;
    const object = event.data?.object ?? {};
    return {
      type: mapStripeEvent(event.type),
      provider: this.name,
      id: event.id,
      objectId: object.id,
      amount:
        typeof object.amount === "number" && typeof object.currency === "string"
          ? { amount: object.amount, currency: object.currency.toUpperCase() }
          : undefined,
      providerEventType: event.type,
      occurredAt: event.created ? new Date(event.created * 1000) : this.now(),
      raw: event,
    };
  }

  // ── helpers ─────────────────────────────────────────────────────────────

  private async resolveCustomer(input: SubscriptionInput): Promise<string> {
    if (input.customer.id?.startsWith("cus_")) return input.customer.id;
    const cust = await this.client().request<{ id: string }>("/customers", {
      method: "POST",
      form: { email: input.customer.email, name: input.customer.name },
    });
    return cust.id;
  }

  private toChargeResult(intent: StripePaymentIntent): ChargeResult {
    return {
      id: intent.id,
      status: mapIntentStatus(intent.status),
      amount: { amount: intent.amount, currency: intent.currency.toUpperCase() },
      provider: this.name,
      redirectUrl: intent.next_action?.redirect_to_url?.url,
      failureReason: intent.last_payment_error?.message,
      metadata: (intent.metadata as Record<string, unknown>) ?? {},
      raw: intent,
      createdAt: new Date((intent.created ?? Date.now() / 1000) * 1000),
    };
  }

  private toSubscriptionResult(sub: StripeSubscription, input: SubscriptionInput): SubscriptionResult {
    return {
      id: sub.id,
      status: mapSubscriptionStatus(sub.status),
      provider: this.name,
      customer: input.customer,
      currentPeriodStart: sub.current_period_start ? new Date(sub.current_period_start * 1000) : undefined,
      currentPeriodEnd: sub.current_period_end ? new Date(sub.current_period_end * 1000) : undefined,
      metadata: (sub.metadata as Record<string, unknown>) ?? {},
      raw: sub,
      createdAt: sub.created ? new Date(sub.created * 1000) : this.now(),
    };
  }

  private applyMetadata(
    form: Record<string, string | number | boolean | undefined>,
    metadata?: Record<string, unknown>,
  ): void {
    if (!metadata) return;
    for (const [k, v] of Object.entries(metadata)) {
      form[`metadata[${k}]`] = typeof v === "object" ? JSON.stringify(v) : (v as string | number | boolean);
    }
  }
}

function mapIntentStatus(status: string): ChargeStatus {
  switch (status) {
    case "succeeded":
      return "succeeded";
    case "processing":
      return "pending";
    case "requires_action":
    case "requires_confirmation":
    case "requires_payment_method":
      // requires_payment_method after a failed confirm means declined; but pre-confirm it just needs input.
      return status === "requires_payment_method" ? "requires_action" : "requires_action";
    case "canceled":
      return "cancelled";
    default:
      return "pending";
  }
}

function mapSubscriptionStatus(status: string): SubscriptionResult["status"] {
  switch (status) {
    case "active":
      return "active";
    case "trialing":
      return "trialing";
    case "past_due":
    case "unpaid":
      return "past_due";
    case "paused":
      return "paused";
    case "canceled":
      return "cancelled";
    default:
      return "incomplete";
  }
}

function mapStripeEvent(type: string): NormalizedEventType {
  switch (type) {
    case "payment_intent.succeeded":
    case "charge.succeeded":
      return "payment.succeeded";
    case "payment_intent.payment_failed":
    case "charge.failed":
      return "payment.failed";
    case "charge.refunded":
    case "refund.created":
    case "charge.refund.updated":
      return "refund.issued";
    case "customer.subscription.created":
      return "subscription.created";
    case "customer.subscription.updated":
      return "subscription.updated";
    case "customer.subscription.deleted":
      return "subscription.cancelled";
    case "charge.dispute.created":
      return "dispute.opened";
    case "invoice.paid":
    case "invoice.payment_succeeded":
      return "invoice.paid";
    default:
      return "unknown";
  }
}

function normalizeRefundReason(reason?: string): string | undefined {
  if (!reason) return undefined;
  const allowed = ["duplicate", "fraudulent", "requested_by_customer"];
  return allowed.includes(reason) ? reason : "requested_by_customer";
}

// ── Minimal shapes of the Stripe objects we read (not exhaustive). ──────────
interface StripePaymentIntent {
  id: string;
  amount: number;
  currency: string;
  status: string;
  created?: number;
  metadata?: Record<string, unknown>;
  next_action?: { redirect_to_url?: { url?: string } };
  last_payment_error?: { message?: string };
}
interface StripeRefund {
  id: string;
  amount: number;
  currency: string;
  status: string;
  created: number;
}
interface StripeSubscription {
  id: string;
  status: string;
  created?: number;
  current_period_start?: number;
  current_period_end?: number;
  metadata?: Record<string, unknown>;
}
interface StripeEvent {
  id: string;
  type: string;
  created?: number;
  data?: { object?: { id?: string; amount?: number; currency?: string } };
}
