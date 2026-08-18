import { BaseProvider } from "../core/base-provider.js";
import { HttpClient } from "../core/http.js";
import { basicAuth } from "../core/http.js";
import { InvalidConfigError, UnsupportedOperationError } from "../errors.js";
import type { ProviderCapabilities } from "../core/provider.js";
import type {
  ChargeInput,
  ChargeResult,
  LineItem,
  NormalizedEvent,
  RefundInput,
  RefundResult,
  WebhookRequest,
} from "../core/types.js";

/**
 * Klarna adapter (BNPL) — https://docs.klarna.com/
 *
 * Klarna is redirect/widget-based. `charge()` creates a Payments session and an
 * HPP (Hosted Payment Page) session, returning `requires_action` + the HPP
 * `redirect_url`. Amounts and line items are integer minor units (matching
 * `Money`); if no `lineItems` are supplied a single line is synthesized from the
 * total. Refunds act on the Order Management order id (`chargeId`).
 *
 * Klarna has no standardized signed webhook, so `capabilities.webhooks` is false
 * and `parseWebhook` throws — use the confirmation redirect + Order Management
 * instead. Regions: set `region` to `eu` (default), `na`, or `oc`.
 *
 * Credentials: `username`/`RADON_KLARNA_USERNAME`, `password`/`RADON_KLARNA_PASSWORD`.
 */
export class KlarnaProvider extends BaseProvider {
  readonly name = "klarna";
  readonly capabilities: ProviderCapabilities = {
    charge: true,
    refund: true,
    partialRefund: true,
    subscriptions: false,
    webhooks: false,
    redirect: true,
    crypto: false,
  };

  private baseUrl(): string {
    const region = (this.optionalCredential("region") ?? "eu").toLowerCase();
    const host =
      region === "na"
        ? this.isTest
          ? "api-na.playground.klarna.com"
          : "api-na.klarna.com"
        : region === "oc"
          ? this.isTest
            ? "api-oc.playground.klarna.com"
            : "api-oc.klarna.com"
          : this.isTest
            ? "api.playground.klarna.com"
            : "api.klarna.com";
    return `https://${host}`;
  }

  private client(): HttpClient {
    return this.http(this.baseUrl(), {
      Authorization: basicAuth(this.credential("username"), this.credential("password")),
    });
  }

  async charge(input: ChargeInput): Promise<ChargeResult> {
    if (!input.returnUrl) {
      throw new InvalidConfigError("Klarna charge requires a `returnUrl` (its flow is redirect-based).");
    }
    const currency = input.amount.currency.toUpperCase();
    const country = (input.providerOptions?.["country"] as string) ?? countryForCurrency(currency);
    const orderLines = buildOrderLines(input, currency);

    // 1) Payments session.
    const session = await this.client().request<{ session_id: string }>("/payments/v1/sessions", {
      method: "POST",
      json: {
        purchase_country: country,
        purchase_currency: currency,
        locale: (input.providerOptions?.["locale"] as string) ?? "en-US",
        order_amount: input.amount.amount,
        order_lines: orderLines,
      },
    });

    // 2) HPP session → redirect URL.
    const hpp = await this.client().request<HppSession>("/hpp/v1/sessions", {
      method: "POST",
      json: {
        payment_session_url: `${this.baseUrl()}/payments/v1/sessions/${session.session_id}`,
        merchant_urls: {
          success: input.returnUrl,
          cancel: input.returnUrl,
          back: input.returnUrl,
          failure: input.returnUrl,
          error: input.returnUrl,
        },
      },
    });

    return {
      id: hpp.session_id,
      status: "requires_action",
      amount: input.amount,
      provider: this.name,
      redirectUrl: hpp.redirect_url ?? hpp.distribution_url,
      metadata: { paymentSessionId: session.session_id, ...(input.metadata ?? {}) },
      raw: { session, hpp },
      createdAt: this.now(),
    };
  }

  async refund(input: RefundInput): Promise<RefundResult> {
    // chargeId is a Klarna Order Management order id.
    await this.client().request(`/ordermanagement/v1/orders/${input.chargeId}/refunds`, {
      method: "POST",
      json: {
        refunded_amount: input.amount?.amount,
        description: input.reason,
      },
    });
    return {
      id: `refund_${input.chargeId}`,
      chargeId: input.chargeId,
      status: "succeeded",
      amount: input.amount ?? { amount: 0, currency: "EUR" },
      provider: this.name,
      metadata: this.meta(input.metadata),
      raw: { ok: true },
      createdAt: this.now(),
    };
  }

  parseWebhook(_request: WebhookRequest, _secret?: string): NormalizedEvent {
    throw new UnsupportedOperationError(
      this.name,
      "parseWebhook",
      "Klarna has no standardized signed webhook — use the confirmation redirect and the Order Management API.",
    );
  }
}

function buildOrderLines(input: ChargeInput, _currency: string): OrderLine[] {
  if (input.lineItems?.length) {
    return input.lineItems.map((li: LineItem) => {
      const qty = li.quantity ?? 1;
      const total = li.unitAmount * qty;
      return {
        name: li.name,
        quantity: qty,
        unit_price: li.unitAmount,
        total_amount: total,
        tax_rate: 0,
        total_tax_amount: 0,
        reference: li.sku,
      };
    });
  }
  return [
    {
      name: input.description ?? "Order",
      quantity: 1,
      unit_price: input.amount.amount,
      total_amount: input.amount.amount,
      tax_rate: 0,
      total_tax_amount: 0,
    },
  ];
}

/** Rough purchase_country default from currency; override via providerOptions.country. */
function countryForCurrency(currency: string): string {
  const map: Record<string, string> = {
    USD: "US", GBP: "GB", EUR: "DE", SEK: "SE", NOK: "NO", DKK: "DK",
    AUD: "AU", NZD: "NZ", CAD: "CA", CHF: "CH", PLN: "PL",
  };
  return map[currency] ?? "US";
}

// ── Minimal Klarna shapes. ──────────────────────────────────────────────────
interface OrderLine {
  name: string;
  quantity: number;
  unit_price: number;
  total_amount: number;
  tax_rate: number;
  total_tax_amount: number;
  reference?: string;
}
interface HppSession {
  session_id: string;
  redirect_url?: string;
  distribution_url?: string;
}
