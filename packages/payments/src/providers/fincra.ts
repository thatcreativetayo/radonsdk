import { BaseProvider } from "../core/base-provider.js";
import { HttpClient } from "../core/http.js";
import { formatMinorUnits, toMinorUnits } from "../core/money.js";
import { InvalidConfigError, UnsupportedOperationError, WebhookSignatureError } from "../errors.js";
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
 * Fincra adapter — https://docs.fincra.com/
 *
 * Uses Fincra Checkout for hosted card/bank payments. Fincra expects decimal
 * major-unit amounts, so Radon's minor units are converted before requests and
 * restored on responses. Supported settlement/payment currencies include NGN,
 * GHS, KES, ZAR, USD, EUR, and GBP.
 *
 * Webhooks are authenticated with the `x-fincra-signature` HMAC-SHA512 digest
 * of the raw request body under the configured webhook secret.
 *
 * Credentials: `secretKey`/`RADON_FINCRA_SECRET_KEY`,
 * `businessId`/`RADON_FINCRA_BUSINESS_ID`, and
 * `webhookSecret`/`RADON_FINCRA_WEBHOOK_SECRET`.
 */
export class FincraProvider extends BaseProvider {
  readonly name = "fincra";
  readonly capabilities: ProviderCapabilities = {
    charge: true,
    refund: false,
    partialRefund: false,
    subscriptions: false,
    webhooks: true,
    redirect: true,
    crypto: false,
    currencies: ["NGN", "GHS", "KES", "ZAR", "USD", "EUR", "GBP"],
  };

  private client(): HttpClient {
    return this.http("https://api.fincra.com", {
      Authorization: `Bearer ${this.credential("secretKey")}`,
      "x-business-id": this.credential("businessId"),
    });
  }

  async charge(input: ChargeInput): Promise<ChargeResult> {
    if (!input.customer?.email) {
      throw new InvalidConfigError("Fincra charge requires `customer.email`.");
    }
    const reference = input.reference ?? input.idempotencyKey ?? `radon-${this.now().getTime()}`;
    const response = await this.client().request<FincraResponse<FincraCheckout>>("/checkout/payments", {
      method: "POST",
      json: {
        amount: Number(formatMinorUnits(input.amount.amount, input.amount.currency)),
        currency: input.amount.currency.toUpperCase(),
        reference,
        customer: {
          name: input.customer.name ?? input.customer.email,
          email: input.customer.email,
          phoneNumber: input.customer.phone,
        },
        redirectUrl: input.returnUrl,
        metadata: input.metadata,
      },
    });
    const checkout = response.data;
    return {
      id: checkout.reference ?? reference,
      status: "requires_action",
      amount: input.amount,
      provider: this.name,
      redirectUrl: checkout.checkoutUrl ?? checkout.paymentLink,
      metadata: this.meta(input.metadata),
      raw: response,
      createdAt: this.now(),
    };
  }

  override async retrieveCharge(reference: string): Promise<ChargeResult> {
    const response = await this.client().request<FincraResponse<FincraTransaction>>(
      `/checkout/payments/${encodeURIComponent(reference)}`,
    );
    const transaction = response.data;
    const currency = (transaction.currency ?? "NGN").toUpperCase();
    return {
      id: transaction.reference ?? reference,
      status: mapFincraStatus(transaction.status),
      amount: {
        amount: toMinorUnits(Number(transaction.amount ?? 0), currency),
        currency,
      },
      provider: this.name,
      failureReason: transaction.message,
      metadata: (transaction.metadata as Record<string, unknown>) ?? {},
      raw: response,
      createdAt: transaction.createdAt ? new Date(transaction.createdAt) : this.now(),
    };
  }

  async refund(_input: RefundInput): Promise<RefundResult> {
    throw new UnsupportedOperationError(
      this.name,
      "refund",
      "Fincra Checkout does not expose a stable public refund endpoint; process refunds in the dashboard.",
    );
  }

  parseWebhook(request: WebhookRequest, secret?: string): NormalizedEvent {
    const signingSecret = secret ?? this.webhookSecret();
    if (!signingSecret) {
      throw new WebhookSignatureError(this.name, "No webhook secret configured.");
    }
    const raw = bodyToString(request.body);
    const provided = header(request.headers, "x-fincra-signature");
    if (!provided) {
      throw new WebhookSignatureError(this.name, "Missing x-fincra-signature header.");
    }
    const expected = hmac("sha512", signingSecret, raw);
    if (!safeEqual(expected, provided)) throw new WebhookSignatureError(this.name);

    const webhook = JSON.parse(raw) as FincraWebhook;
    const data = webhook.data ?? {};
    const currency = (data.currency ?? "NGN").toUpperCase();
    return {
      type: mapFincraEvent(webhook.event, data.status),
      provider: this.name,
      id: webhook.eventId ?? data.reference ?? "",
      objectId: data.reference,
      amount:
        data.amount != null
          ? { amount: toMinorUnits(Number(data.amount), currency), currency }
          : undefined,
      providerEventType: webhook.event ?? "unknown",
      occurredAt: webhook.createdAt ? new Date(webhook.createdAt) : this.now(),
      raw: webhook,
    };
  }
}

function mapFincraStatus(status: string | undefined): ChargeStatus {
  switch ((status ?? "").toLowerCase()) {
    case "successful":
    case "success":
    case "completed":
      return "succeeded";
    case "failed":
      return "failed";
    case "cancelled":
    case "expired":
      return "cancelled";
    default:
      return "pending";
  }
}

function mapFincraEvent(event: string | undefined, status: string | undefined): NormalizedEventType {
  const normalized = (event ?? "").toLowerCase();
  if (normalized.includes("payment") || normalized.includes("checkout")) {
    return mapFincraStatus(status) === "succeeded" ? "payment.succeeded" : "payment.failed";
  }
  if (normalized.includes("refund")) return "refund.issued";
  return "unknown";
}

interface FincraResponse<T> {
  success?: boolean;
  message?: string;
  data: T;
}

interface FincraCheckout {
  reference?: string;
  checkoutUrl?: string;
  paymentLink?: string;
}

interface FincraTransaction {
  reference?: string;
  status?: string;
  amount?: number | string;
  currency?: string;
  message?: string;
  metadata?: unknown;
  createdAt?: string;
}

interface FincraWebhook {
  event?: string;
  eventId?: string;
  createdAt?: string;
  data?: {
    reference?: string;
    status?: string;
    amount?: number | string;
    currency?: string;
  };
}
