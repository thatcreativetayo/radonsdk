import { BaseProvider } from "../core/base-provider.js";
import { HttpClient } from "../core/http.js";
import { basicAuth } from "../core/http.js";
import { WebhookSignatureError } from "../errors.js";
import { bodyToString, header, hmac, safeEqual } from "../core/signature.js";
import type { CancelSubscriptionOptions, ProviderCapabilities } from "../core/provider.js";
import type {
  ChargeInput,
  ChargeResult,
  NormalizedEvent,
  NormalizedEventType,
  RefundInput,
  RefundResult,
  SubscriptionInput,
  SubscriptionResult,
  WebhookRequest,
} from "../core/types.js";

/**
 * Razorpay adapter — https://razorpay.com/docs/api/
 *
 * Razorpay is order-first: there's no direct server-side card charge. `charge()`
 * creates an Order and returns `requires_action` with the order id and the
 * `keyId` in metadata — the client completes payment via Razorpay Checkout, and
 * you confirm with `retrieveCharge(paymentId)`. Amounts are integer minor units
 * (paise), matching Radon's `Money`.
 *
 * Webhooks are signed with an HMAC-SHA256 hex digest of the raw body under the
 * webhook secret, in `x-razorpay-signature`.
 *
 * Credentials: `keyId`/`RADON_RAZORPAY_KEY_ID`, `keySecret`/`RADON_RAZORPAY_KEY_SECRET`,
 * webhook secret `webhookSecret`/`RADON_RAZORPAY_WEBHOOK_SECRET`.
 */
export class RazorpayProvider extends BaseProvider {
  readonly name = "razorpay";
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
    return this.http("https://api.razorpay.com/v1", {
      Authorization: basicAuth(this.credential("keyId"), this.credential("keySecret")),
    });
  }

  async charge(input: ChargeInput): Promise<ChargeResult> {
    const order = await this.client().request<RazorpayOrder>("/orders", {
      method: "POST",
      json: {
        amount: input.amount.amount,
        currency: input.amount.currency.toUpperCase(),
        receipt: input.reference ?? input.idempotencyKey,
        notes: input.metadata,
      },
    });
    return {
      id: order.id,
      // The order still needs the customer to pay via Checkout.
      status: "requires_action",
      amount: { amount: order.amount, currency: order.currency.toUpperCase() },
      provider: this.name,
      metadata: { keyId: this.credential("keyId"), orderId: order.id, ...(input.metadata ?? {}) },
      raw: order,
      createdAt: order.created_at ? new Date(order.created_at * 1000) : this.now(),
    };
  }

  override async retrieveCharge(id: string): Promise<ChargeResult> {
    const payment = await this.client().request<RazorpayPayment>(`/payments/${id}`);
    return {
      id: payment.id,
      status: payment.status === "captured" ? "succeeded" : payment.status === "failed" ? "failed" : "pending",
      amount: { amount: payment.amount, currency: payment.currency.toUpperCase() },
      provider: this.name,
      failureReason: payment.error_description ?? undefined,
      metadata: {},
      raw: payment,
      createdAt: payment.created_at ? new Date(payment.created_at * 1000) : this.now(),
    };
  }

  async refund(input: RefundInput): Promise<RefundResult> {
    const refund = await this.client().request<RazorpayRefund>(`/payments/${input.chargeId}/refund`, {
      method: "POST",
      json: { amount: input.amount?.amount, notes: input.metadata },
    });
    return {
      id: refund.id,
      chargeId: input.chargeId,
      status: refund.status === "processed" ? "succeeded" : refund.status === "failed" ? "failed" : "pending",
      amount: input.amount ?? { amount: refund.amount ?? 0, currency: (refund.currency ?? "INR").toUpperCase() },
      provider: this.name,
      metadata: this.meta(input.metadata),
      raw: refund,
      createdAt: this.now(),
    };
  }

  override async createSubscription(input: SubscriptionInput): Promise<SubscriptionResult> {
    const sub = await this.client().request<RazorpaySubscription>("/subscriptions", {
      method: "POST",
      json: {
        plan_id: input.planId,
        total_count: input.metadata?.["totalCount"] ?? 120,
        quantity: 1,
        customer_notify: 1,
        notes: input.metadata,
      },
    });
    return {
      id: sub.id,
      status: mapSubStatus(sub.status),
      provider: this.name,
      customer: input.customer,
      redirectUrl: sub.short_url,
      currentPeriodEnd: sub.current_end ? new Date(sub.current_end * 1000) : undefined,
      metadata: this.meta(input.metadata),
      raw: sub,
      createdAt: this.now(),
    };
  }

  override async cancelSubscription(id: string, options?: CancelSubscriptionOptions): Promise<void> {
    await this.client().request(`/subscriptions/${id}/cancel`, {
      method: "POST",
      json: { cancel_at_cycle_end: options?.atPeriodEnd ? 1 : 0 },
    });
  }

  parseWebhook(request: WebhookRequest, secret?: string): NormalizedEvent {
    const signingSecret = secret ?? this.webhookSecret();
    if (!signingSecret) throw new WebhookSignatureError(this.name, "No webhook secret configured.");

    const raw = bodyToString(request.body);
    const provided = header(request.headers, "x-razorpay-signature");
    if (!provided) throw new WebhookSignatureError(this.name, "Missing x-razorpay-signature header.");
    const expected = hmac("sha256", signingSecret, raw);
    if (!safeEqual(expected, provided)) throw new WebhookSignatureError(this.name);

    const event = JSON.parse(raw) as RazorpayEvent;
    const paymentEntity = event.payload?.payment?.entity;
    const refundEntity = event.payload?.refund?.entity;
    const subEntity = event.payload?.subscription?.entity;
    const entity = paymentEntity ?? refundEntity ?? subEntity;
    return {
      type: mapRazorpayEvent(event.event),
      provider: this.name,
      id: `${event.event}:${entity?.id ?? ""}:${event.created_at ?? ""}`,
      objectId: entity?.id,
      amount:
        typeof paymentEntity?.amount === "number"
          ? { amount: paymentEntity.amount, currency: (paymentEntity.currency ?? "INR").toUpperCase() }
          : undefined,
      providerEventType: event.event,
      occurredAt: event.created_at ? new Date(event.created_at * 1000) : this.now(),
      raw: event,
    };
  }
}

function mapSubStatus(status: string | undefined): SubscriptionResult["status"] {
  switch (status) {
    case "active":
    case "authenticated":
      return status === "active" ? "active" : "incomplete";
    case "created":
    case "pending":
      return status === "pending" ? "past_due" : "incomplete";
    case "halted":
      return "past_due";
    case "paused":
      return "paused";
    case "cancelled":
    case "completed":
    case "expired":
      return "cancelled";
    default:
      return "incomplete";
  }
}

function mapRazorpayEvent(event: string): NormalizedEventType {
  switch (event) {
    case "payment.captured":
    case "order.paid":
      return "payment.succeeded";
    case "payment.failed":
      return "payment.failed";
    case "refund.processed":
    case "refund.created":
      return "refund.issued";
    case "subscription.activated":
    case "subscription.authenticated":
      return "subscription.created";
    case "subscription.updated":
    case "subscription.charged":
      return event === "subscription.charged" ? "invoice.paid" : "subscription.updated";
    case "subscription.cancelled":
    case "subscription.completed":
      return "subscription.cancelled";
    default:
      return "unknown";
  }
}

// ── Minimal Razorpay shapes. ────────────────────────────────────────────────
interface RazorpayOrder {
  id: string;
  amount: number;
  currency: string;
  created_at?: number;
}
interface RazorpayPayment {
  id: string;
  status: string;
  amount: number;
  currency: string;
  error_description?: string | null;
  created_at?: number;
}
interface RazorpayRefund {
  id: string;
  status: string;
  amount?: number;
  currency?: string;
}
interface RazorpaySubscription {
  id: string;
  status: string;
  short_url?: string;
  current_end?: number;
}
interface RazorpayEvent {
  event: string;
  created_at?: number;
  payload?: {
    payment?: { entity?: { id?: string; amount?: number; currency?: string } };
    refund?: { entity?: { id?: string } };
    subscription?: { entity?: { id?: string } };
  };
}
