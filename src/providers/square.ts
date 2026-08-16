import { randomUUID } from "node:crypto";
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

const SQUARE_VERSION = "2024-08-21";

/**
 * Square adapter — https://developer.squareup.com/reference/square
 *
 * Uses the Payments + Refunds APIs. Amounts are integer minor units in
 * `amount_money` (matching Radon's `Money`). A `source_id` (a card nonce/token
 * from the Web Payments SDK) is required to charge server-side.
 *
 * Webhook signatures are a base64 HMAC-SHA256 over `notificationUrl + rawBody`,
 * so the *exact* public URL Square posts to must be configured
 * (`notificationUrl` option or `RADON_SQUARE_NOTIFICATION_URL`).
 *
 * Credentials: `accessToken`/`RADON_SQUARE_ACCESS_TOKEN`,
 * `locationId`/`RADON_SQUARE_LOCATION_ID`, signature key
 * `webhookSecret`/`RADON_SQUARE_WEBHOOK_SECRET`.
 */
export class SquareProvider extends BaseProvider {
  readonly name = "square";
  readonly capabilities: ProviderCapabilities = {
    charge: true,
    refund: true,
    partialRefund: true,
    subscriptions: false,
    webhooks: true,
    redirect: false,
    crypto: false,
  };

  private baseUrl(): string {
    return this.isTest ? "https://connect.squareupsandbox.com" : "https://connect.squareup.com";
  }

  private client(): HttpClient {
    return this.http(this.baseUrl(), {
      Authorization: `Bearer ${this.credential("accessToken")}`,
      "Square-Version": SQUARE_VERSION,
    });
  }

  async charge(input: ChargeInput): Promise<ChargeResult> {
    if (!input.paymentMethod?.token) {
      throw new InvalidConfigError("Square charge requires a `paymentMethod.token` (a source_id nonce).");
    }
    const res = await this.client().request<{ payment: SquarePayment }>("/v2/payments", {
      method: "POST",
      json: {
        source_id: input.paymentMethod.token,
        idempotency_key: input.idempotencyKey ?? randomUUID(),
        amount_money: { amount: input.amount.amount, currency: input.amount.currency.toUpperCase() },
        location_id: this.optionalCredential("locationId"),
        reference_id: input.reference,
        note: input.description,
        buyer_email_address: input.customer?.email,
      },
    });
    return this.toChargeResult(res.payment, input.amount.currency);
  }

  override async retrieveCharge(id: string): Promise<ChargeResult> {
    const res = await this.client().request<{ payment: SquarePayment }>(`/v2/payments/${id}`);
    return this.toChargeResult(res.payment, res.payment.amount_money?.currency ?? "USD");
  }

  async refund(input: RefundInput): Promise<RefundResult> {
    if (!input.amount) {
      throw new InvalidConfigError("Square refunds require an explicit `amount` (no implicit full refund).");
    }
    const res = await this.client().request<{ refund: SquareRefund }>("/v2/refunds", {
      method: "POST",
      json: {
        idempotency_key: input.idempotencyKey ?? randomUUID(),
        payment_id: input.chargeId,
        amount_money: { amount: input.amount.amount, currency: input.amount.currency.toUpperCase() },
        reason: input.reason,
      },
    });
    return {
      id: res.refund.id,
      chargeId: input.chargeId,
      status: res.refund.status === "COMPLETED" ? "succeeded" : res.refund.status === "FAILED" ? "failed" : "pending",
      amount: input.amount,
      provider: this.name,
      metadata: this.meta(input.metadata),
      raw: res.refund,
      createdAt: this.now(),
    };
  }

  parseWebhook(request: WebhookRequest, secret?: string): NormalizedEvent {
    const signingSecret = secret ?? this.webhookSecret();
    if (!signingSecret) throw new WebhookSignatureError(this.name, "No webhook signature key configured.");
    const notificationUrl = this.optionalCredential("notificationUrl");
    if (!notificationUrl) {
      throw new WebhookSignatureError(
        this.name,
        "Square signature is computed over notificationUrl + body; set the `notificationUrl` option.",
      );
    }

    const raw = bodyToString(request.body);
    const provided = header(request.headers, "x-square-hmacsha256-signature");
    if (!provided) throw new WebhookSignatureError(this.name, "Missing x-square-hmacsha256-signature header.");
    const expected = hmac("sha256", signingSecret, notificationUrl + raw, "base64");
    if (!safeEqual(expected, provided)) throw new WebhookSignatureError(this.name);

    const event = JSON.parse(raw) as SquareEvent;
    const object = event.data?.object ?? {};
    const payment = object.payment;
    return {
      type: mapSquareEvent(event.type),
      provider: this.name,
      id: event.event_id ?? event.data?.id ?? "",
      objectId: payment?.id ?? object.id,
      amount: payment?.amount_money
        ? { amount: payment.amount_money.amount, currency: payment.amount_money.currency.toUpperCase() }
        : undefined,
      providerEventType: event.type,
      occurredAt: event.created_at ? new Date(event.created_at) : this.now(),
      raw: event,
    };
  }

  private toChargeResult(payment: SquarePayment, currency: string): ChargeResult {
    return {
      id: payment.id,
      status: mapSquareStatus(payment.status),
      amount: {
        amount: payment.amount_money?.amount ?? 0,
        currency: (payment.amount_money?.currency ?? currency).toUpperCase(),
      },
      provider: this.name,
      metadata: {},
      raw: payment,
      createdAt: payment.created_at ? new Date(payment.created_at) : this.now(),
    };
  }
}

function mapSquareStatus(status: string | undefined): ChargeStatus {
  switch (status) {
    case "COMPLETED":
    case "APPROVED":
      return status === "APPROVED" ? "pending" : "succeeded";
    case "FAILED":
      return "failed";
    case "CANCELED":
      return "cancelled";
    default:
      return "pending";
  }
}

function mapSquareEvent(type: string): NormalizedEventType {
  switch (type) {
    case "payment.updated":
    case "payment.created":
      return "payment.succeeded";
    case "refund.updated":
    case "refund.created":
      return "refund.issued";
    case "dispute.created":
      return "dispute.opened";
    case "invoice.payment_made":
      return "invoice.paid";
    default:
      return "unknown";
  }
}

// ── Minimal Square shapes. ──────────────────────────────────────────────────
interface SquareMoney {
  amount: number;
  currency: string;
}
interface SquarePayment {
  id: string;
  status?: string;
  amount_money?: SquareMoney;
  created_at?: string;
}
interface SquareRefund {
  id: string;
  status?: string;
}
interface SquareEvent {
  event_id?: string;
  type: string;
  created_at?: string;
  data?: { id?: string; object?: { id?: string; payment?: SquarePayment } };
}
