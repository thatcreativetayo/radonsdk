import { BaseProvider } from "../core/base-provider.js";
import { HttpClient } from "../core/http.js";
import { formatMinorUnits, toMinorUnits } from "../core/money.js";
import { InvalidConfigError } from "../errors.js";
import { bodyToString } from "../core/signature.js";
import type { BillingInterval } from "../core/types.js";
import type { CancelSubscriptionOptions, ProviderCapabilities } from "../core/provider.js";
import type {
  ChargeInput,
  ChargeResult,
  ChargeStatus,
  NormalizedEvent,
  RefundInput,
  RefundResult,
  SubscriptionInput,
  SubscriptionResult,
  WebhookRequest,
} from "../core/types.js";

/**
 * Mollie adapter — https://docs.mollie.com/reference/v2/
 *
 * Mollie is hosted-redirect first: `charge()` creates a payment and returns
 * `requires_action` + the checkout URL. Mollie's amounts are decimal strings in
 * major units (e.g. `"19.99"`), so we convert with {@link formatMinorUnits}.
 *
 * Webhooks carry NO signature — Mollie POSTs only the payment `id` and expects
 * you to fetch the payment to learn its real status. `parseWebhook` therefore
 * does a GET (async) and maps the fetched status; the fetch against Mollie's
 * authenticated API is itself the "verification".
 *
 * Subscriptions are per-customer: `createSubscription` needs `customer.id`
 * (a `cst_…`) and returns an id of the form `<customerId>:<subscriptionId>` so
 * `cancelSubscription` can address the right customer.
 *
 * Credentials: `apiKey` option or `RADON_MOLLIE_API_KEY` (test/live is decided
 * by the key prefix `test_…` / `live_…`).
 */
export class MollieProvider extends BaseProvider {
  readonly name = "mollie";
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
    return this.http("https://api.mollie.com/v2", {
      Authorization: `Bearer ${this.credential("apiKey")}`,
    });
  }

  async charge(input: ChargeInput): Promise<ChargeResult> {
    if (!input.returnUrl) {
      throw new InvalidConfigError("Mollie requires a `returnUrl` on charge (its flow is redirect-based).");
    }
    const payment = await this.client().request<MolliePayment>("/payments", {
      method: "POST",
      json: {
        amount: {
          currency: input.amount.currency.toUpperCase(),
          value: formatMinorUnits(input.amount.amount, input.amount.currency),
        },
        description: input.description ?? "Payment",
        redirectUrl: input.returnUrl,
        metadata: input.metadata,
      },
    });
    return this.toChargeResult(payment);
  }

  override async retrieveCharge(id: string): Promise<ChargeResult> {
    const payment = await this.client().request<MolliePayment>(`/payments/${id}`);
    return this.toChargeResult(payment);
  }

  async refund(input: RefundInput): Promise<RefundResult> {
    const payment = await this.client().request<MolliePayment>(`/payments/${input.chargeId}`);
    const currency = input.amount?.currency ?? payment.amount.currency;
    const refund = await this.client().request<MollieRefund>(`/payments/${input.chargeId}/refunds`, {
      method: "POST",
      json: input.amount
        ? { amount: { currency: currency.toUpperCase(), value: formatMinorUnits(input.amount.amount, currency) } }
        : { amount: payment.amount },
    });
    return {
      id: refund.id,
      chargeId: input.chargeId,
      status: refund.status === "refunded" ? "succeeded" : refund.status === "failed" ? "failed" : "pending",
      amount: {
        amount: toMinorUnits(parseFloat(refund.amount.value), refund.amount.currency),
        currency: refund.amount.currency.toUpperCase(),
      },
      provider: this.name,
      metadata: this.meta(input.metadata),
      raw: refund,
      createdAt: this.now(),
    };
  }

  override async createSubscription(input: SubscriptionInput): Promise<SubscriptionResult> {
    const customerId = input.customer.id;
    if (!customerId) {
      throw new InvalidConfigError("Mollie subscriptions require `customer.id` (a Mollie `cst_…` id).");
    }
    if (!input.plan) {
      throw new InvalidConfigError("Mollie subscriptions require an inline `plan` (amount + interval).");
    }
    const sub = await this.client().request<MollieSubscription>(`/customers/${customerId}/subscriptions`, {
      method: "POST",
      json: {
        amount: {
          currency: input.plan.amount.currency.toUpperCase(),
          value: formatMinorUnits(input.plan.amount.amount, input.plan.amount.currency),
        },
        interval: mollieInterval(input.plan.interval, input.plan.intervalCount ?? 1),
        description: input.metadata?.["description"] ?? `Subscription ${customerId}`,
        metadata: input.metadata,
      },
    });
    return {
      id: `${customerId}:${sub.id}`,
      status: sub.status === "active" ? "active" : sub.status === "canceled" ? "cancelled" : "incomplete",
      provider: this.name,
      customer: input.customer,
      currentPeriodEnd: sub.nextPaymentDate ? new Date(sub.nextPaymentDate) : undefined,
      metadata: this.meta(input.metadata),
      raw: sub,
      createdAt: this.now(),
    };
  }

  override async cancelSubscription(id: string, _options?: CancelSubscriptionOptions): Promise<void> {
    const [customerId, subId] = id.includes(":") ? id.split(":") : [undefined, id];
    if (!customerId) {
      throw new InvalidConfigError(
        'Mollie cancelSubscription needs the composite id "<customerId>:<subscriptionId>" returned by createSubscription.',
      );
    }
    await this.client().request(`/customers/${customerId}/subscriptions/${subId}`, { method: "DELETE" });
  }

  async parseWebhook(request: WebhookRequest, _secret?: string): Promise<NormalizedEvent> {
    // Mollie webhooks are unsigned; the body is `id=tr_...`. Fetch to verify.
    const raw = bodyToString(request.body);
    const id = new URLSearchParams(raw).get("id") ?? "";
    const payment = await this.client().request<MolliePayment>(`/payments/${id}`);
    const status = payment.status;
    return {
      type:
        status === "paid"
          ? "payment.succeeded"
          : status === "failed" || status === "expired" || status === "canceled"
            ? "payment.failed"
            : "unknown",
      provider: this.name,
      id,
      objectId: payment.id,
      amount: {
        amount: toMinorUnits(parseFloat(payment.amount.value), payment.amount.currency),
        currency: payment.amount.currency.toUpperCase(),
      },
      providerEventType: `payment.${status}`,
      occurredAt: this.now(),
      raw: payment,
    };
  }

  private toChargeResult(payment: MolliePayment): ChargeResult {
    return {
      id: payment.id,
      status: mapMollieStatus(payment.status),
      amount: {
        amount: toMinorUnits(parseFloat(payment.amount.value), payment.amount.currency),
        currency: payment.amount.currency.toUpperCase(),
      },
      provider: this.name,
      redirectUrl: payment._links?.checkout?.href,
      metadata: (payment.metadata as Record<string, unknown>) ?? {},
      raw: payment,
      createdAt: payment.createdAt ? new Date(payment.createdAt) : this.now(),
    };
  }
}

function mapMollieStatus(status: string): ChargeStatus {
  switch (status) {
    case "paid":
      return "succeeded";
    case "open":
    case "pending":
      return status === "open" ? "requires_action" : "pending";
    case "authorized":
      return "pending";
    case "canceled":
      return "cancelled";
    case "failed":
    case "expired":
      return "failed";
    default:
      return "pending";
  }
}

function mollieInterval(interval: BillingInterval, count: number): string {
  const unit = interval === "day" ? "days" : interval === "week" ? "weeks" : interval === "year" ? "months" : "months";
  const n = interval === "year" ? count * 12 : count;
  return `${n} ${unit}`;
}

// ── Minimal Mollie shapes. ──────────────────────────────────────────────────
interface MollieAmount {
  currency: string;
  value: string;
}
interface MolliePayment {
  id: string;
  status: string;
  amount: MollieAmount;
  createdAt?: string;
  metadata?: unknown;
  _links?: { checkout?: { href: string } };
}
interface MollieRefund {
  id: string;
  status: string;
  amount: MollieAmount;
}
interface MollieSubscription {
  id: string;
  status: string;
  nextPaymentDate?: string;
}
