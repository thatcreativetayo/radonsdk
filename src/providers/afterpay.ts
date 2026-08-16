import { BaseProvider } from "../core/base-provider.js";
import { HttpClient, basicAuth } from "../core/http.js";
import { formatMinorUnits, toMinorUnits } from "../core/money.js";
import { InvalidConfigError, UnsupportedOperationError } from "../errors.js";
import type { ProviderCapabilities } from "../core/provider.js";
import type {
  ChargeInput,
  ChargeResult,
  ChargeStatus,
  NormalizedEvent,
  RefundInput,
  RefundResult,
  WebhookRequest,
} from "../core/types.js";

/**
 * Afterpay / Clearpay adapter — https://developers.afterpay.com/
 *
 * BNPL ("pay in 4"). Amounts are **decimal strings** + ISO currency (converted
 * from Radon's minor units via {@link formatMinorUnits}). The flow is two-step:
 *   1. `charge({ amount, customer, returnUrl })` creates a checkout and returns
 *      `requires_action` + `redirectCheckoutUrl`; the order token is the result id.
 *   2. After the consumer approves and Afterpay redirects back with the token,
 *      call `charge({ amount, providerOptions: { orderToken } })` to **capture**
 *      the (now-approved) checkout into a payment.
 * This keeps Afterpay's auth→capture model inside the single `charge()` method
 * rather than leaking a bespoke public method.
 *
 * Afterpay has no standard signed merchant webhook — settlement is confirmed via
 * the redirect + `retrieveCharge`/capture — so `webhooks: false` and
 * `parseWebhook` throws (honest, like Klarna).
 *
 * Credentials: `merchantId`/`RADON_AFTERPAY_MERCHANT_ID`,
 * `secretKey`/`RADON_AFTERPAY_SECRET_KEY`.
 */
export class AfterpayProvider extends BaseProvider {
  readonly name = "afterpay";
  readonly capabilities: ProviderCapabilities = {
    charge: true,
    refund: true,
    partialRefund: true,
    subscriptions: false,
    webhooks: false,
    redirect: true,
    crypto: false,
    currencies: ["USD", "AUD", "NZD", "CAD", "GBP", "EUR"],
  };

  private client(): HttpClient {
    const base = this.isTest
      ? "https://global-api-sandbox.afterpay.com"
      : "https://global-api.afterpay.com";
    return this.http(base, {
      Authorization: basicAuth(this.credential("merchantId"), this.credential("secretKey")),
      "User-Agent": "radon-payments",
    });
  }

  async charge(input: ChargeInput): Promise<ChargeResult> {
    const orderToken = input.providerOptions?.["orderToken"] as string | undefined;

    // Step 2: capture an already-approved checkout by its order token.
    if (orderToken) {
      const payment = await this.client().request<AfterpayPayment>("/v2/payments/capture", {
        method: "POST",
        json: { token: orderToken },
      });
      return this.toChargeResult(payment, input.amount.currency);
    }

    // Step 1: create the checkout → redirect the consumer to approve.
    if (!input.customer?.email) {
      throw new InvalidConfigError("Afterpay checkout requires `customer.email`.");
    }
    const currency = input.amount.currency.toUpperCase();
    const res = await this.client().request<AfterpayCheckout>("/v2/checkouts", {
      method: "POST",
      json: {
        amount: { amount: formatMinorUnits(input.amount.amount, currency), currency },
        consumer: { email: input.customer.email, givenNames: input.customer.name },
        merchant: {
          redirectConfirmUrl: input.returnUrl,
          redirectCancelUrl: (input.providerOptions?.["cancelUrl"] as string | undefined) ?? input.returnUrl,
        },
        merchantReference: input.reference,
      },
    });
    return {
      id: res.token,
      status: "requires_action",
      amount: input.amount,
      provider: this.name,
      redirectUrl: res.redirectCheckoutUrl,
      metadata: { token: res.token, expires: res.expires, ...(input.metadata ?? {}) },
      raw: res,
      createdAt: this.now(),
    };
  }

  override async retrieveCharge(id: string): Promise<ChargeResult> {
    const payment = await this.client().request<AfterpayPayment>(`/v2/payments/${encodeURIComponent(id)}`);
    return this.toChargeResult(payment, payment.totalAmount?.currency ?? "USD");
  }

  async refund(input: RefundInput): Promise<RefundResult> {
    const currency = input.amount?.currency ?? "USD";
    const res = await this.client().request<AfterpayRefund>(
      `/v2/payments/${encodeURIComponent(input.chargeId)}/refund`,
      {
        method: "POST",
        json: {
          amount: input.amount
            ? { amount: formatMinorUnits(input.amount.amount, currency), currency: currency.toUpperCase() }
            : undefined,
          merchantReference: input.reason,
        },
      },
    );
    return {
      id: String(res.refundId ?? res.paymentEventId ?? input.chargeId),
      chargeId: input.chargeId,
      status: "succeeded",
      amount: input.amount ?? { amount: 0, currency: currency.toUpperCase() },
      provider: this.name,
      metadata: this.meta(input.metadata),
      raw: res,
      createdAt: res.refundedAt ? new Date(res.refundedAt) : this.now(),
    };
  }

  parseWebhook(_request: WebhookRequest, _secret?: string): NormalizedEvent {
    throw new UnsupportedOperationError(
      this.name,
      "parseWebhook",
      "Afterpay has no standard signed merchant webhook; confirm orders via the redirect + retrieveCharge/capture.",
    );
  }

  private toChargeResult(payment: AfterpayPayment, currency: string): ChargeResult {
    const cur = (payment.totalAmount?.currency ?? currency).toUpperCase();
    const minor = payment.totalAmount ? toMinorUnits(Number(payment.totalAmount.amount), cur) : 0;
    return {
      id: payment.id ?? payment.token ?? "",
      status: mapAfterpayStatus(payment.status),
      amount: { amount: minor, currency: cur },
      provider: this.name,
      metadata: { orderToken: payment.token, orderId: payment.id },
      raw: payment,
      createdAt: payment.created ? new Date(payment.created) : this.now(),
    };
  }
}

function mapAfterpayStatus(status: string | undefined): ChargeStatus {
  switch ((status ?? "").toUpperCase()) {
    case "APPROVED":
    case "CAPTURED":
      return "succeeded";
    case "DECLINED":
    case "FAILED":
      return "failed";
    case "VOIDED":
    case "EXPIRED":
      return "cancelled";
    case "AUTH_APPROVED":
    case "PENDING":
    default:
      return "pending";
  }
}

// ── Minimal Afterpay shapes. ─────────────────────────────────────────────────
interface AfterpayMoney {
  amount: string;
  currency: string;
}
interface AfterpayCheckout {
  token: string;
  expires?: string;
  redirectCheckoutUrl?: string;
}
interface AfterpayPayment {
  id?: string;
  token?: string;
  status?: string;
  totalAmount?: AfterpayMoney;
  created?: string;
}
interface AfterpayRefund {
  refundId?: string | number;
  paymentEventId?: string;
  refundedAt?: string;
}
