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

const GC_VERSION = "2015-07-06";

/**
 * GoCardless adapter — https://developer.gocardless.com/api-reference/
 *
 * GoCardless is bank debit (ACH/SEPA/BACS): a "charge" collects against an
 * existing mandate, so `paymentMethod.token` must be a mandate id (`MD…`). Bank
 * debits settle over days, so a fresh charge reports `pending`; the terminal
 * outcome arrives via webhook. Amounts are integer minor units.
 *
 * Webhooks are signed with `Webhook-Signature`: an HMAC-SHA256 hex digest of the
 * raw body under the endpoint secret. The body carries a batch of events.
 *
 * Credentials: `accessToken`/`RADON_GOCARDLESS_ACCESS_TOKEN`, webhook secret
 * `webhookSecret`/`RADON_GOCARDLESS_WEBHOOK_SECRET`.
 */
export class GoCardlessProvider extends BaseProvider {
  readonly name = "gocardless";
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
    return this.isTest ? "https://api-sandbox.gocardless.com" : "https://api.gocardless.com";
  }

  private client(): HttpClient {
    return this.http(this.baseUrl(), {
      Authorization: `Bearer ${this.credential("accessToken")}`,
      "GoCardless-Version": GC_VERSION,
    });
  }

  async charge(input: ChargeInput): Promise<ChargeResult> {
    const mandate = input.paymentMethod?.token;
    if (!mandate) {
      throw new InvalidConfigError("GoCardless charge requires a `paymentMethod.token` (a mandate id, `MD…`).");
    }
    const res = await this.client().request<{ payments: GcPayment }>("/payments", {
      method: "POST",
      headers: input.idempotencyKey ? { "Idempotency-Key": input.idempotencyKey } : {},
      json: {
        payments: {
          amount: input.amount.amount,
          currency: input.amount.currency.toUpperCase(),
          links: { mandate },
          description: input.description,
          metadata: sanitizeMetadata(input.metadata),
        },
      },
    });
    return this.toChargeResult(res.payments);
  }

  override async retrieveCharge(id: string): Promise<ChargeResult> {
    const res = await this.client().request<{ payments: GcPayment }>(`/payments/${id}`);
    return this.toChargeResult(res.payments);
  }

  async refund(input: RefundInput): Promise<RefundResult> {
    if (!input.amount) {
      throw new InvalidConfigError("GoCardless refunds require an explicit `amount`.");
    }
    const res = await this.client().request<{ refunds: { id: string } }>("/refunds", {
      method: "POST",
      json: {
        refunds: {
          amount: input.amount.amount,
          total_amount_confirmation: input.amount.amount,
          links: { payment: input.chargeId },
          metadata: sanitizeMetadata(input.metadata),
        },
      },
    });
    return {
      id: res.refunds.id,
      chargeId: input.chargeId,
      status: "pending", // confirmed via webhook once the bank processes it
      amount: input.amount,
      provider: this.name,
      metadata: this.meta(input.metadata),
      raw: res,
      createdAt: this.now(),
    };
  }

  parseWebhook(request: WebhookRequest, secret?: string): NormalizedEvent {
    const signingSecret = secret ?? this.webhookSecret();
    if (!signingSecret) throw new WebhookSignatureError(this.name, "No webhook secret configured.");

    const raw = bodyToString(request.body);
    const provided = header(request.headers, "webhook-signature");
    if (!provided) throw new WebhookSignatureError(this.name, "Missing Webhook-Signature header.");
    const expected = hmac("sha256", signingSecret, raw);
    if (!safeEqual(expected, provided)) throw new WebhookSignatureError(this.name);

    // A GoCardless webhook is a batch; we normalize the first event and keep the
    // whole batch in `raw` so a handler can iterate if it needs to.
    const body = JSON.parse(raw) as { events?: GcEvent[] };
    const first = body.events?.[0];
    return {
      type: mapGcEvent(first?.resource_type, first?.action),
      provider: this.name,
      id: first?.id ?? "",
      objectId: first?.links?.payment ?? first?.links?.refund ?? first?.links?.subscription,
      providerEventType: `${first?.resource_type ?? "?"}.${first?.action ?? "?"}`,
      occurredAt: first?.created_at ? new Date(first.created_at) : this.now(),
      raw: body,
    };
  }

  private toChargeResult(payment: GcPayment): ChargeResult {
    return {
      id: payment.id,
      status: mapGcStatus(payment.status),
      amount: { amount: payment.amount, currency: payment.currency.toUpperCase() },
      provider: this.name,
      metadata: (payment.metadata as Record<string, unknown>) ?? {},
      raw: payment,
      createdAt: payment.created_at ? new Date(payment.created_at) : this.now(),
    };
  }
}

function mapGcStatus(status: string): ChargeStatus {
  switch (status) {
    case "confirmed":
    case "paid_out":
      return "succeeded";
    case "pending_customer_approval":
    case "pending_submission":
    case "submitted":
      return "pending";
    case "cancelled":
      return "cancelled";
    case "failed":
    case "charged_back":
      return "failed";
    default:
      return "pending";
  }
}

function mapGcEvent(resourceType: string | undefined, action: string | undefined): NormalizedEventType {
  if (resourceType === "payments") {
    if (action === "confirmed" || action === "paid_out") return "payment.succeeded";
    if (action === "failed" || action === "charged_back" || action === "cancelled") return "payment.failed";
  }
  if (resourceType === "refunds" && (action === "created" || action === "paid")) return "refund.issued";
  if (resourceType === "subscriptions") {
    if (action === "created") return "subscription.created";
    if (action === "cancelled" || action === "finished") return "subscription.cancelled";
  }
  return "unknown";
}

/** GoCardless metadata values must be strings ≤ 500 chars. */
function sanitizeMetadata(metadata: Record<string, unknown> | undefined): Record<string, string> | undefined {
  if (!metadata) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(metadata)) {
    out[k] = String(typeof v === "object" ? JSON.stringify(v) : v).slice(0, 500);
  }
  return out;
}

// ── Minimal GoCardless shapes. ──────────────────────────────────────────────
interface GcPayment {
  id: string;
  status: string;
  amount: number;
  currency: string;
  created_at?: string;
  metadata?: unknown;
}
interface GcEvent {
  id: string;
  resource_type?: string;
  action?: string;
  created_at?: string;
  links?: { payment?: string; refund?: string; subscription?: string };
}
