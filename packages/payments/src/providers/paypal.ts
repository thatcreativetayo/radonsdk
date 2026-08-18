import { BaseProvider } from "../core/base-provider.js";
import { HttpClient } from "../core/http.js";
import { formatMinorUnits } from "../core/money.js";
import { WebhookSignatureError, InvalidConfigError } from "../errors.js";
import { bodyToString, header } from "../core/signature.js";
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
 * PayPal adapter — https://developer.paypal.com/api/rest/
 *
 * Charges use Orders v2 with `intent: CAPTURE`: `charge()` creates the order and
 * returns `requires_action` + the buyer-approval redirect URL. After the buyer
 * approves and returns, call `retrieveCharge(orderId)` — it captures an approved
 * order and reports `succeeded`. Refunds act on the *capture* id, so pass the
 * capture id (surfaced on the captured charge) as `chargeId`.
 *
 * Auth is OAuth2 client-credentials; the access token is cached until it nears
 * expiry. Webhook verification is an API round-trip (PayPal's documented
 * `verify-webhook-signature`), so `parseWebhook` is async.
 *
 * Credentials: `clientId`/`clientSecret` options or `RADON_PAYPAL_CLIENT_ID` /
 * `RADON_PAYPAL_CLIENT_SECRET`; `RADON_PAYPAL_WEBHOOK_ID` for webhook verify.
 */
export class PayPalProvider extends BaseProvider {
  readonly name = "paypal";
  readonly capabilities: ProviderCapabilities = {
    charge: true,
    refund: true,
    partialRefund: true,
    subscriptions: true,
    webhooks: true,
    redirect: true,
    crypto: false,
  };

  private token?: { value: string; expiresAt: number };

  private baseUrl(): string {
    return this.isTest ? "https://api-m.sandbox.paypal.com" : "https://api-m.paypal.com";
  }

  private async accessToken(): Promise<string> {
    const now = this.now().getTime();
    if (this.token && this.token.expiresAt > now + 60_000) return this.token.value;

    const clientId = this.credential("clientId");
    const secret = this.credential("clientSecret");
    const basic = Buffer.from(`${clientId}:${secret}`).toString("base64");

    const res = await this.http(this.baseUrl(), {
      Authorization: `Basic ${basic}`,
    }).request<{ access_token: string; expires_in: number }>("/v1/oauth2/token", {
      method: "POST",
      form: { grant_type: "client_credentials" },
    });
    this.token = { value: res.access_token, expiresAt: now + res.expires_in * 1000 };
    return res.access_token;
  }

  private async client(): Promise<HttpClient> {
    const token = await this.accessToken();
    return this.http(this.baseUrl(), { Authorization: `Bearer ${token}` });
  }

  async charge(input: ChargeInput): Promise<ChargeResult> {
    const client = await this.client();
    const headers: Record<string, string> = {};
    if (input.idempotencyKey) headers["PayPal-Request-Id"] = input.idempotencyKey;

    const order = await client.request<PayPalOrder>("/v2/checkout/orders", {
      method: "POST",
      headers,
      json: {
        intent: "CAPTURE",
        purchase_units: [
          {
            amount: {
              currency_code: input.amount.currency.toUpperCase(),
              value: formatMinorUnits(input.amount.amount, input.amount.currency),
            },
            description: input.description,
            custom_id: input.reference,
          },
        ],
        application_context: input.returnUrl
          ? { return_url: input.returnUrl, cancel_url: input.returnUrl }
          : undefined,
      },
    });
    return this.toChargeResult(order, input.amount.currency);
  }

  override async retrieveCharge(id: string): Promise<ChargeResult> {
    const client = await this.client();
    const order = await client.request<PayPalOrder>(`/v2/checkout/orders/${id}`);
    // Auto-capture an approved order so retrieveCharge confirms the payment.
    if (order.status === "APPROVED") {
      const captured = await client.request<PayPalOrder>(`/v2/checkout/orders/${id}/capture`, {
        method: "POST",
        json: {},
      });
      return this.toChargeResult(captured, currencyOf(captured));
    }
    return this.toChargeResult(order, currencyOf(order));
  }

  async refund(input: RefundInput): Promise<RefundResult> {
    // PayPal refunds act on a capture id.
    const client = await this.client();
    const refund = await client.request<{ id: string; status: string }>(
      `/v2/payments/captures/${input.chargeId}/refund`,
      {
        method: "POST",
        json: input.amount
          ? {
              amount: {
                value: formatMinorUnits(input.amount.amount, input.amount.currency),
                currency_code: input.amount.currency.toUpperCase(),
              },
            }
          : {},
      },
    );
    return {
      id: refund.id,
      chargeId: input.chargeId,
      status: refund.status === "COMPLETED" ? "succeeded" : refund.status === "PENDING" ? "pending" : "failed",
      amount: input.amount ?? { amount: 0, currency: "USD" },
      provider: this.name,
      metadata: this.meta(input.metadata),
      raw: refund,
      createdAt: this.now(),
    };
  }

  override async createSubscription(input: SubscriptionInput): Promise<SubscriptionResult> {
    if (!input.planId) {
      throw new InvalidConfigError(
        "PayPal subscriptions require a `planId` (a billing plan id created in PayPal).",
      );
    }
    const client = await this.client();
    const sub = await client.request<PayPalSubscription>("/v1/billing/subscriptions", {
      method: "POST",
      json: {
        plan_id: input.planId,
        subscriber: input.customer.email ? { email_address: input.customer.email } : undefined,
        application_context: { return_url: input.metadata?.["returnUrl"], brand_name: undefined },
      },
    });
    return {
      id: sub.id,
      status: mapSubStatus(sub.status),
      provider: this.name,
      customer: input.customer,
      redirectUrl: sub.links?.find((l) => l.rel === "approve")?.href,
      metadata: this.meta(input.metadata),
      raw: sub,
      createdAt: this.now(),
    };
  }

  override async cancelSubscription(id: string, _options?: CancelSubscriptionOptions): Promise<void> {
    const client = await this.client();
    await client.request(`/v1/billing/subscriptions/${id}/cancel`, {
      method: "POST",
      json: { reason: "Cancelled via Radon" },
    });
  }

  async parseWebhook(request: WebhookRequest, _secret?: string): Promise<NormalizedEvent> {
    const webhookId = this.credential("webhookId");
    const raw = bodyToString(request.body);
    const event = JSON.parse(raw) as PayPalWebhookEvent;

    const client = await this.client();
    const verification = await client.request<{ verification_status: string }>(
      "/v1/notifications/verify-webhook-signature",
      {
        method: "POST",
        json: {
          auth_algo: header(request.headers, "paypal-auth-algo"),
          cert_url: header(request.headers, "paypal-cert-url"),
          transmission_id: header(request.headers, "paypal-transmission-id"),
          transmission_sig: header(request.headers, "paypal-transmission-sig"),
          transmission_time: header(request.headers, "paypal-transmission-time"),
          webhook_id: webhookId,
          webhook_event: event,
        },
      },
    );
    if (verification.verification_status !== "SUCCESS") throw new WebhookSignatureError(this.name);

    const resource = event.resource ?? {};
    const amountObj = resource.amount ?? resource.seller_receivable_breakdown?.gross_amount;
    return {
      type: mapPayPalEvent(event.event_type),
      provider: this.name,
      id: event.id,
      objectId: resource.id,
      amount: amountObj?.value
        ? { amount: parseAmount(amountObj.value, amountObj.currency_code), currency: (amountObj.currency_code ?? "USD").toUpperCase() }
        : undefined,
      providerEventType: event.event_type,
      occurredAt: event.create_time ? new Date(event.create_time) : this.now(),
      raw: event,
    };
  }

  private toChargeResult(order: PayPalOrder, currency: string): ChargeResult {
    const capture = order.purchase_units?.[0]?.payments?.captures?.[0];
    const approveLink = order.links?.find((l) => l.rel === "approve" || l.rel === "payer-action");
    const amountObj = order.purchase_units?.[0]?.amount;
    return {
      // When captured, the id callers refund against is the capture id.
      id: capture?.id ?? order.id,
      status: mapOrderStatus(order.status),
      amount: amountObj
        ? { amount: parseAmount(amountObj.value, amountObj.currency_code), currency: (amountObj.currency_code ?? currency).toUpperCase() }
        : { amount: 0, currency: currency.toUpperCase() },
      provider: this.name,
      redirectUrl: approveLink?.href,
      metadata: {},
      raw: order,
      createdAt: this.now(),
    };
  }
}

function currencyOf(order: PayPalOrder): string {
  return order.purchase_units?.[0]?.amount?.currency_code ?? "USD";
}

/** PayPal sends decimal-string amounts; convert to integer minor units. */
function parseAmount(value: string | undefined, currency: string | undefined): number {
  if (!value) return 0;
  const digits = currency ? decimalsFor(currency) : 2;
  return Math.round(parseFloat(value) * 10 ** digits);
}
function decimalsFor(currency: string): number {
  const zero = ["JPY", "HUF", "TWD"];
  return zero.includes(currency.toUpperCase()) ? 0 : 2;
}

function mapOrderStatus(status: string): ChargeStatus {
  switch (status) {
    case "COMPLETED":
      return "succeeded";
    case "APPROVED":
    case "CREATED":
    case "PAYER_ACTION_REQUIRED":
      return "requires_action";
    case "VOIDED":
      return "cancelled";
    default:
      return "pending";
  }
}

function mapSubStatus(status: string): SubscriptionResult["status"] {
  switch (status) {
    case "ACTIVE":
      return "active";
    case "APPROVAL_PENDING":
    case "APPROVED":
      return "incomplete";
    case "SUSPENDED":
      return "paused";
    case "CANCELLED":
    case "EXPIRED":
      return "cancelled";
    default:
      return "incomplete";
  }
}

function mapPayPalEvent(type: string): NormalizedEventType {
  switch (type) {
    case "PAYMENT.CAPTURE.COMPLETED":
    case "CHECKOUT.ORDER.COMPLETED":
      return "payment.succeeded";
    case "PAYMENT.CAPTURE.DENIED":
    case "PAYMENT.CAPTURE.DECLINED":
      return "payment.failed";
    case "PAYMENT.CAPTURE.REFUNDED":
      return "refund.issued";
    case "BILLING.SUBSCRIPTION.CREATED":
    case "BILLING.SUBSCRIPTION.ACTIVATED":
      return "subscription.created";
    case "BILLING.SUBSCRIPTION.UPDATED":
      return "subscription.updated";
    case "BILLING.SUBSCRIPTION.CANCELLED":
    case "BILLING.SUBSCRIPTION.EXPIRED":
      return "subscription.cancelled";
    case "CUSTOMER.DISPUTE.CREATED":
      return "dispute.opened";
    case "INVOICING.INVOICE.PAID":
      return "invoice.paid";
    default:
      return "unknown";
  }
}

// ── Minimal PayPal object shapes. ───────────────────────────────────────────
interface PayPalAmount {
  value?: string;
  currency_code?: string;
}
interface PayPalCapture {
  id: string;
  status?: string;
  amount?: PayPalAmount;
}
interface PayPalOrder {
  id: string;
  status: string;
  links?: Array<{ rel: string; href: string }>;
  purchase_units?: Array<{
    amount?: PayPalAmount;
    payments?: { captures?: PayPalCapture[] };
  }>;
}
interface PayPalSubscription {
  id: string;
  status: string;
  links?: Array<{ rel: string; href: string }>;
}
interface PayPalWebhookEvent {
  id: string;
  event_type: string;
  create_time?: string;
  resource?: {
    id?: string;
    amount?: PayPalAmount;
    seller_receivable_breakdown?: { gross_amount?: PayPalAmount };
  };
}
