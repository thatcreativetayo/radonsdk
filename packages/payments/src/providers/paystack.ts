import { BaseProvider } from "../core/base-provider.js";
import { HttpClient } from "../core/http.js";
import { InvalidConfigError, WebhookSignatureError } from "../errors.js";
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
 * Paystack adapter — https://paystack.com/docs/api/
 *
 * Africa-first (NGN, GHS, KES, ZAR, USD). Paystack amounts are integer minor
 * units (kobo, pesewas, cents) — matching Radon's `Money` 1:1. Charges are
 * redirect-based: `charge()` initializes a transaction and returns
 * `requires_action` + the `authorization_url`; confirm with `retrieveCharge(ref)`.
 *
 * Webhooks are signed with `x-paystack-signature`: HMAC-SHA512 hex of the raw
 * body under the secret key.
 *
 * Credentials: `secretKey`/`RADON_PAYSTACK_SECRET_KEY` (used for both API calls
 * and webhook verification, per Paystack's design).
 */
export class PaystackProvider extends BaseProvider {
  readonly name = "paystack";
  readonly capabilities: ProviderCapabilities = {
    charge: true,
    refund: true,
    partialRefund: true,
    subscriptions: true,
    webhooks: true,
    redirect: true,
    crypto: false,
    currencies: ["NGN", "GHS", "KES", "ZAR", "USD"],
  };

  private client(): HttpClient {
    return this.http("https://api.paystack.co", {
      Authorization: `Bearer ${this.credential("secretKey")}`,
    });
  }

  async charge(input: ChargeInput): Promise<ChargeResult> {
    if (!input.customer?.email) {
      throw new InvalidConfigError("Paystack charge requires `customer.email`.");
    }
    const reference = input.reference ?? input.idempotencyKey;
    const res = await this.client().request<PaystackResponse<PaystackInit>>("/transaction/initialize", {
      method: "POST",
      json: {
        email: input.customer.email,
        amount: input.amount.amount, // kobo / minor units
        currency: input.amount.currency.toUpperCase(),
        reference,
        callback_url: input.returnUrl,
        metadata: input.metadata,
      },
    });
    return {
      id: res.data.reference,
      status: "requires_action",
      amount: input.amount,
      provider: this.name,
      redirectUrl: res.data.authorization_url,
      metadata: { accessCode: res.data.access_code, ...(input.metadata ?? {}) },
      raw: res,
      createdAt: this.now(),
    };
  }

  override async retrieveCharge(reference: string): Promise<ChargeResult> {
    const res = await this.client().request<PaystackResponse<PaystackTxn>>(
      `/transaction/verify/${encodeURIComponent(reference)}`,
    );
    const t = res.data;
    return {
      id: t.reference,
      status: mapPaystackStatus(t.status),
      amount: { amount: t.amount, currency: (t.currency ?? "NGN").toUpperCase() },
      provider: this.name,
      failureReason: t.gateway_response,
      metadata: (t.metadata as Record<string, unknown>) ?? {},
      raw: res,
      createdAt: t.paidAt ? new Date(t.paidAt) : this.now(),
    };
  }

  async refund(input: RefundInput): Promise<RefundResult> {
    const res = await this.client().request<PaystackResponse<{ id: number; status: string }>>("/refund", {
      method: "POST",
      json: {
        transaction: input.chargeId,
        amount: input.amount?.amount,
        merchant_note: input.reason,
      },
    });
    return {
      id: String(res.data.id),
      chargeId: input.chargeId,
      status: res.data.status === "processed" ? "succeeded" : "pending",
      amount: input.amount ?? { amount: 0, currency: "NGN" },
      provider: this.name,
      metadata: this.meta(input.metadata),
      raw: res,
      createdAt: this.now(),
    };
  }

  override async createSubscription(input: SubscriptionInput): Promise<SubscriptionResult> {
    if (!input.planId) throw new InvalidConfigError("Paystack subscriptions require a `planId` (plan code).");
    if (!input.customer.email) throw new InvalidConfigError("Paystack subscriptions require `customer.email`.");
    const res = await this.client().request<PaystackResponse<{ subscription_code: string; status: string }>>(
      "/subscription",
      {
        method: "POST",
        json: {
          customer: input.customer.email,
          plan: input.planId,
          authorization: input.paymentMethod?.token, // authorization code from a prior charge
        },
      },
    );
    return {
      id: res.data.subscription_code,
      status: res.data.status === "active" ? "active" : "incomplete",
      provider: this.name,
      customer: input.customer,
      metadata: this.meta(input.metadata),
      raw: res,
      createdAt: this.now(),
    };
  }

  override async cancelSubscription(id: string, _options?: CancelSubscriptionOptions): Promise<void> {
    // Disable needs the subscription's email_token; fetch it first.
    const sub = await this.client().request<PaystackResponse<{ email_token: string }>>(
      `/subscription/${encodeURIComponent(id)}`,
    );
    await this.client().request("/subscription/disable", {
      method: "POST",
      json: { code: id, token: sub.data.email_token },
    });
  }

  parseWebhook(request: WebhookRequest, secret?: string): NormalizedEvent {
    const signingSecret = secret ?? this.optionalCredential("secretKey");
    if (!signingSecret) throw new WebhookSignatureError(this.name, "No secret key configured.");

    const raw = bodyToString(request.body);
    const provided = header(request.headers, "x-paystack-signature");
    if (!provided) throw new WebhookSignatureError(this.name, "Missing x-paystack-signature header.");
    const expected = hmac("sha512", signingSecret, raw);
    if (!safeEqual(expected, provided)) throw new WebhookSignatureError(this.name);

    const event = JSON.parse(raw) as PaystackEvent;
    const data = event.data ?? {};
    return {
      type: mapPaystackEvent(event.event),
      provider: this.name,
      id: String(data.id ?? data.reference ?? ""),
      objectId: data.reference ?? data.subscription_code,
      amount: typeof data.amount === "number" ? { amount: data.amount, currency: (data.currency ?? "NGN").toUpperCase() } : undefined,
      providerEventType: event.event,
      occurredAt: this.now(),
      raw: event,
    };
  }
}

function mapPaystackStatus(status: string | undefined): ChargeStatus {
  switch (status) {
    case "success":
      return "succeeded";
    case "failed":
      return "failed";
    case "abandoned":
      return "cancelled";
    default:
      return "pending";
  }
}

function mapPaystackEvent(event: string): NormalizedEventType {
  switch (event) {
    case "charge.success":
      return "payment.succeeded";
    case "charge.failed":
      return "payment.failed";
    case "refund.processed":
      return "refund.issued";
    case "subscription.create":
      return "subscription.created";
    case "subscription.disable":
    case "subscription.not_renew":
      return "subscription.cancelled";
    case "invoice.update":
    case "invoice.payment_failed":
      return "invoice.paid";
    case "charge.dispute.create":
      return "dispute.opened";
    default:
      return "unknown";
  }
}

// ── Minimal Paystack shapes. ────────────────────────────────────────────────
interface PaystackResponse<T> {
  status: boolean;
  message: string;
  data: T;
}
interface PaystackInit {
  authorization_url: string;
  access_code: string;
  reference: string;
}
interface PaystackTxn {
  reference: string;
  status: string;
  amount: number;
  currency?: string;
  gateway_response?: string;
  paidAt?: string;
  metadata?: unknown;
}
interface PaystackEvent {
  event: string;
  data?: { id?: number | string; reference?: string; subscription_code?: string; amount?: number; currency?: string };
}
