import { BaseProvider } from "../core/base-provider.js";
import { HttpClient } from "../core/http.js";
import { InvalidConfigError, WebhookSignatureError } from "../errors.js";
import { bodyToString, header, hmac, safeEqual } from "../core/signature.js";
import type { ProviderCapabilities } from "../core/provider.js";
import type {
  ChargeInput,
  ChargeResult,
  ChargeStatus,
  NormalizedEvent,
  NormalizedEventType,
  RefundInput,
  RefundResult,
  WebhookRequest,
} from "../core/types.js";

/**
 * Checkout.com adapter — https://api-reference.checkout.com/
 *
 * Uses the unified Payments API. Amounts are integer minor units (matching
 * Radon's `Money`), except for full-value currencies which Checkout.com also
 * expects as whole numbers — our zero-decimal handling already produces that.
 * Charges auto-capture by default; a payment may return a redirect (3DS/APM) via
 * `_links.redirect`.
 *
 * Webhooks are signed with an HMAC-SHA256 hex digest of the raw body under the
 * signature key, in the `cko-signature` header.
 *
 * Credentials: `secretKey` option or `RADON_CHECKOUT_SECRET_KEY`; webhook
 * signature key: `webhookSecret` option or `RADON_CHECKOUT_WEBHOOK_SECRET`.
 * Subscriptions aren't a native Checkout.com primitive, so they're unsupported.
 */
export class CheckoutProvider extends BaseProvider {
  readonly name = "checkout";
  readonly capabilities: ProviderCapabilities = {
    charge: true,
    refund: true,
    partialRefund: true,
    subscriptions: false,
    webhooks: true,
    redirect: true,
    crypto: false,
  };

  private baseUrl(): string {
    return this.isTest ? "https://api.sandbox.checkout.com" : "https://api.checkout.com";
  }

  private client(): HttpClient {
    return this.http(this.baseUrl(), { Authorization: `Bearer ${this.credential("secretKey")}` });
  }

  async charge(input: ChargeInput): Promise<ChargeResult> {
    const source = input.paymentMethod?.token
      ? { type: "token", token: input.paymentMethod.token }
      : undefined;
    if (!source) {
      throw new InvalidConfigError(
        "Checkout.com charge requires a `paymentMethod.token` (a Frames/Checkout token).",
      );
    }
    const headers: Record<string, string> = {};
    if (input.idempotencyKey) headers["Cko-Idempotency-Key"] = input.idempotencyKey;

    const payment = await this.client().request<CheckoutPayment>("/payments", {
      method: "POST",
      headers,
      json: {
        source,
        amount: input.amount.amount,
        currency: input.amount.currency.toUpperCase(),
        reference: input.reference,
        description: input.description,
        success_url: input.returnUrl,
        failure_url: input.returnUrl,
        customer: input.customer?.email ? { email: input.customer.email, name: input.customer.name } : undefined,
        metadata: input.metadata,
      },
    });
    return this.toChargeResult(payment, input.amount.currency);
  }

  override async retrieveCharge(id: string): Promise<ChargeResult> {
    const payment = await this.client().request<CheckoutPayment>(`/payments/${id}`);
    return this.toChargeResult(payment, payment.currency ?? "USD");
  }

  async refund(input: RefundInput): Promise<RefundResult> {
    const refund = await this.client().request<{ action_id: string; reference?: string }>(
      `/payments/${input.chargeId}/refunds`,
      {
        method: "POST",
        json: { amount: input.amount?.amount, reference: input.reason },
      },
    );
    return {
      id: refund.action_id,
      chargeId: input.chargeId,
      status: "pending", // Checkout.com refunds settle async; confirmed via webhook.
      amount: input.amount ?? { amount: 0, currency: "USD" },
      provider: this.name,
      metadata: this.meta(input.metadata),
      raw: refund,
      createdAt: this.now(),
    };
  }

  parseWebhook(request: WebhookRequest, secret?: string): NormalizedEvent {
    const signingSecret = secret ?? this.webhookSecret();
    if (!signingSecret) throw new WebhookSignatureError(this.name, "No webhook signature key configured.");

    const raw = bodyToString(request.body);
    const provided = header(request.headers, "cko-signature");
    if (!provided) throw new WebhookSignatureError(this.name, "Missing cko-signature header.");
    const expected = hmac("sha256", signingSecret, raw);
    if (!safeEqual(expected, provided)) throw new WebhookSignatureError(this.name);

    const event = JSON.parse(raw) as CheckoutEvent;
    const data = event.data ?? {};
    return {
      type: mapCheckoutEvent(event.type),
      provider: this.name,
      id: event.id,
      objectId: data.id,
      amount:
        typeof data.amount === "number" && typeof data.currency === "string"
          ? { amount: data.amount, currency: data.currency.toUpperCase() }
          : undefined,
      providerEventType: event.type,
      occurredAt: event.created_on ? new Date(event.created_on) : this.now(),
      raw: event,
    };
  }

  private toChargeResult(payment: CheckoutPayment, currency: string): ChargeResult {
    return {
      id: payment.id,
      status: mapCheckoutStatus(payment.status),
      amount: { amount: payment.amount ?? 0, currency: (payment.currency ?? currency).toUpperCase() },
      provider: this.name,
      redirectUrl: payment._links?.redirect?.href,
      failureReason: payment.response_summary,
      metadata: (payment.metadata as Record<string, unknown>) ?? {},
      raw: payment,
      createdAt: payment.requested_on ? new Date(payment.requested_on) : this.now(),
    };
  }
}

function mapCheckoutStatus(status: string | undefined): ChargeStatus {
  switch (status) {
    case "Authorized":
    case "Captured":
    case "Paid":
      return "succeeded";
    case "Pending":
      return "requires_action";
    case "Declined":
    case "Expired":
      return "failed";
    case "Canceled":
    case "Voided":
      return "cancelled";
    default:
      return "pending";
  }
}

function mapCheckoutEvent(type: string): NormalizedEventType {
  switch (type) {
    case "payment_approved":
    case "payment_captured":
      return "payment.succeeded";
    case "payment_declined":
    case "payment_capture_declined":
      return "payment.failed";
    case "payment_refunded":
      return "refund.issued";
    case "dispute_received":
    case "dispute_canceled":
      return "dispute.opened";
    default:
      return "unknown";
  }
}

// ── Minimal Checkout.com shapes. ────────────────────────────────────────────
interface CheckoutPayment {
  id: string;
  status?: string;
  amount?: number;
  currency?: string;
  response_summary?: string;
  requested_on?: string;
  metadata?: unknown;
  _links?: { redirect?: { href: string } };
}
interface CheckoutEvent {
  id: string;
  type: string;
  created_on?: string;
  data?: { id?: string; amount?: number; currency?: string };
}
