import { createHmac } from "node:crypto";
import { BaseProvider } from "../core/base-provider.js";
import { HttpClient } from "../core/http.js";
import { formatMinorUnits, toMinorUnits } from "../core/money.js";
import { InvalidConfigError, WebhookSignatureError } from "../errors.js";
import { bodyToString, header, safeEqual } from "../core/signature.js";
import type { BillingInterval } from "../core/types.js";
import type { ProviderCapabilities } from "../core/provider.js";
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
 * Mercado Pago adapter — https://www.mercadopago.com/developers
 *
 * Latin America's largest gateway (ARS, BRL, MXN, CLP, COP, PEN, UYU, USD).
 * Amounts are **decimal major units** (numbers), converted from Radon's minor
 * units via {@link formatMinorUnits}. `charge()` creates a Checkout Pro
 * *preference* and returns `requires_action` + the hosted `init_point` (the
 * `sandbox_init_point` in test mode). Subscriptions use `/preapproval`.
 *
 * Mode: Mercado Pago uses one access token whose environment is baked into the
 * key (TEST vs production credentials); the API host is the same. `mode: "test"`
 * selects the sandbox redirect URL.
 *
 * Webhooks are verified with the `x-signature` header (`ts=…,v1=…`): HMAC-SHA256
 * over the manifest `id:<data.id>;request-id:<x-request-id>;ts:<ts>;`. For a
 * `payment` notification the outcome isn't in the payload, so we fetch the
 * payment to learn succeeded/failed (like MP itself requires).
 *
 * Credentials: `accessToken`/`RADON_MERCADOPAGO_ACCESS_TOKEN`, webhook secret
 * `webhookSecret`/`RADON_MERCADOPAGO_WEBHOOK_SECRET`.
 */
export class MercadoPagoProvider extends BaseProvider {
  readonly name = "mercadopago";
  readonly capabilities: ProviderCapabilities = {
    charge: true,
    refund: true,
    partialRefund: true,
    subscriptions: true,
    webhooks: true,
    redirect: true,
    crypto: false,
    currencies: ["ARS", "BRL", "MXN", "CLP", "COP", "PEN", "UYU", "USD"],
  };

  private client(): HttpClient {
    return this.http("https://api.mercadopago.com", {
      Authorization: `Bearer ${this.credential("accessToken")}`,
    });
  }

  async charge(input: ChargeInput): Promise<ChargeResult> {
    const currency = input.amount.currency.toUpperCase();
    const unitPrice = Number(formatMinorUnits(input.amount.amount, currency));
    const res = await this.client().request<MpPreference>("/checkout/preferences", {
      method: "POST",
      json: {
        items: [
          {
            title: input.description ?? "Payment",
            quantity: 1,
            unit_price: unitPrice,
            currency_id: currency,
          },
        ],
        payer: input.customer?.email ? { email: input.customer.email } : undefined,
        external_reference: input.reference,
        back_urls: input.returnUrl ? { success: input.returnUrl, pending: input.returnUrl, failure: input.returnUrl } : undefined,
        metadata: input.metadata,
      },
    });
    const redirectUrl = this.isTest ? res.sandbox_init_point ?? res.init_point : res.init_point;
    return {
      id: res.id,
      status: "requires_action",
      amount: input.amount,
      provider: this.name,
      redirectUrl,
      metadata: { preferenceId: res.id, ...(input.metadata ?? {}) },
      raw: res,
      createdAt: this.now(),
    };
  }

  override async retrieveCharge(paymentId: string): Promise<ChargeResult> {
    const p = await this.client().request<MpPayment>(`/v1/payments/${encodeURIComponent(paymentId)}`);
    return this.paymentToResult(p);
  }

  async refund(input: RefundInput): Promise<RefundResult> {
    const res = await this.client().request<MpRefund>(
      `/v1/payments/${encodeURIComponent(input.chargeId)}/refunds`,
      {
        method: "POST",
        headers: { "X-Idempotency-Key": input.idempotencyKey ?? `radon-refund-${input.chargeId}` },
        json: input.amount ? { amount: Number(formatMinorUnits(input.amount.amount, input.amount.currency)) } : {},
      },
    );
    const currency = (res.currency_id ?? input.amount?.currency ?? "USD").toUpperCase();
    return {
      id: String(res.id),
      chargeId: input.chargeId,
      status: res.status === "approved" || res.status == null ? "succeeded" : "pending",
      amount: input.amount ?? (res.amount != null ? { amount: toMinorUnits(Number(res.amount), currency), currency } : { amount: 0, currency }),
      provider: this.name,
      metadata: this.meta(input.metadata),
      raw: res,
      createdAt: this.now(),
    };
  }

  override async createSubscription(input: SubscriptionInput): Promise<SubscriptionResult> {
    if (!input.plan) {
      throw new InvalidConfigError(
        "Mercado Pago subscriptions require an inline `plan` (amount + interval) to build the preapproval.",
      );
    }
    const currency = input.plan.amount.currency.toUpperCase();
    const { frequency, frequency_type } = mpFrequency(input.plan.interval, input.plan.intervalCount);
    const res = await this.client().request<MpPreapproval>("/preapproval", {
      method: "POST",
      json: {
        reason: (input.providerOptions?.["reason"] as string | undefined) ?? "Subscription",
        external_reference: (input.providerOptions?.["externalReference"] as string | undefined),
        payer_email: input.customer.email,
        auto_recurring: {
          frequency,
          frequency_type,
          transaction_amount: Number(formatMinorUnits(input.plan.amount.amount, currency)),
          currency_id: currency,
        },
        back_url: input.providerOptions?.["backUrl"] as string | undefined,
        status: "pending",
      },
    });
    return {
      id: res.id,
      status: res.status === "authorized" ? "active" : "incomplete",
      provider: this.name,
      customer: input.customer,
      redirectUrl: res.init_point,
      metadata: this.meta(input.metadata),
      raw: res,
      createdAt: this.now(),
    };
  }

  override async cancelSubscription(id: string): Promise<void> {
    await this.client().request(`/preapproval/${encodeURIComponent(id)}`, {
      method: "PUT",
      json: { status: "cancelled" },
    });
  }

  async parseWebhook(request: WebhookRequest, secret?: string): Promise<NormalizedEvent> {
    const signingSecret = secret ?? this.webhookSecret() ?? this.optionalCredential("webhookSecret");
    if (!signingSecret) throw new WebhookSignatureError(this.name, "No webhook secret configured.");

    const raw = bodyToString(request.body);
    const notification = JSON.parse(raw) as MpNotification;
    const dataId = String(notification.data?.id ?? "");

    // x-signature: "ts=<ts>,v1=<hex>"; manifest = id:<data.id>;request-id:<x-request-id>;ts:<ts>;
    const sigHeader = header(request.headers, "x-signature");
    const requestId = header(request.headers, "x-request-id") ?? "";
    const { ts, v1 } = parseXSignature(sigHeader);
    if (!ts || !v1) throw new WebhookSignatureError(this.name, "Missing or malformed x-signature.");

    const manifest = `id:${dataId.toLowerCase()};request-id:${requestId};ts:${ts};`;
    const expected = createHmac("sha256", signingSecret).update(manifest).digest("hex");
    if (!safeEqual(expected, v1)) throw new WebhookSignatureError(this.name);

    // For a payment notification the outcome isn't in the payload — fetch it.
    if ((notification.type ?? notification.topic) === "payment" && dataId) {
      try {
        const p = await this.client().request<MpPayment>(`/v1/payments/${encodeURIComponent(dataId)}`);
        const result = this.paymentToResult(p);
        return {
          type: paymentStatusToEvent(p.status),
          provider: this.name,
          id: String(notification.id ?? dataId),
          objectId: dataId,
          amount: result.amount,
          providerEventType: `payment.${p.status ?? "unknown"}`,
          occurredAt: this.now(),
          raw: notification,
        };
      } catch {
        // Fall through to a generic mapping if the fetch fails.
      }
    }

    return {
      type: topicToEvent(notification.type ?? notification.topic),
      provider: this.name,
      id: String(notification.id ?? dataId),
      objectId: dataId,
      providerEventType: notification.type ?? notification.topic ?? "unknown",
      occurredAt: this.now(),
      raw: notification,
    };
  }

  private paymentToResult(p: MpPayment): ChargeResult {
    const currency = (p.currency_id ?? "USD").toUpperCase();
    return {
      id: String(p.id),
      status: mapMpStatus(p.status),
      amount: { amount: toMinorUnits(Number(p.transaction_amount ?? 0), currency), currency },
      provider: this.name,
      failureReason: p.status_detail,
      metadata: { status: p.status, statusDetail: p.status_detail },
      raw: p,
      createdAt: p.date_created ? new Date(p.date_created) : this.now(),
    };
  }
}

/** Parse Mercado Pago's `x-signature: ts=…,v1=…` header. */
function parseXSignature(headerValue: string | undefined): { ts?: string; v1?: string } {
  if (!headerValue) return {};
  let ts: string | undefined;
  let v1: string | undefined;
  for (const part of headerValue.split(",")) {
    const [k, v] = part.split("=");
    if (k?.trim() === "ts") ts = v?.trim();
    if (k?.trim() === "v1") v1 = v?.trim();
  }
  return { ts, v1 };
}

/** Map a Radon billing interval to Mercado Pago's frequency + frequency_type. */
function mpFrequency(interval: BillingInterval, count = 1): { frequency: number; frequency_type: "days" | "months" } {
  switch (interval) {
    case "day":
      return { frequency: count, frequency_type: "days" };
    case "week":
      return { frequency: 7 * count, frequency_type: "days" };
    case "year":
      return { frequency: 12 * count, frequency_type: "months" };
    case "month":
    default:
      return { frequency: count, frequency_type: "months" };
  }
}

function mapMpStatus(status: string | undefined): ChargeStatus {
  switch (status) {
    case "approved":
    case "authorized":
      return "succeeded";
    case "rejected":
      return "failed";
    case "cancelled":
    case "refunded":
    case "charged_back":
      return "cancelled";
    case "in_process":
    case "pending":
    default:
      return "pending";
  }
}

function paymentStatusToEvent(status: string | undefined): NormalizedEventType {
  switch (status) {
    case "approved":
    case "authorized":
      return "payment.succeeded";
    case "rejected":
    case "cancelled":
      return "payment.failed";
    case "refunded":
    case "charged_back":
      return "refund.issued";
    default:
      return "unknown";
  }
}

function topicToEvent(topic: string | undefined): NormalizedEventType {
  switch (topic) {
    case "payment":
      return "payment.succeeded"; // best-effort when the payment couldn't be fetched
    case "subscription_preapproval":
      return "subscription.updated";
    default:
      return "unknown";
  }
}

// ── Minimal Mercado Pago shapes. ─────────────────────────────────────────────
interface MpPreference {
  id: string;
  init_point?: string;
  sandbox_init_point?: string;
}
interface MpPayment {
  id: number | string;
  status?: string;
  status_detail?: string;
  transaction_amount?: number;
  currency_id?: string;
  date_created?: string;
}
interface MpRefund {
  id: number | string;
  status?: string;
  amount?: number;
  currency_id?: string;
}
interface MpPreapproval {
  id: string;
  status?: string;
  init_point?: string;
}
interface MpNotification {
  id?: number | string;
  type?: string;
  topic?: string;
  action?: string;
  data?: { id?: string | number };
}
