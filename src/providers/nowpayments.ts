import { BaseProvider } from "../core/base-provider.js";
import { HttpClient } from "../core/http.js";
import { toMinorUnits, formatMinorUnits } from "../core/money.js";
import { UnsupportedOperationError, WebhookSignatureError } from "../errors.js";
import { bodyToString, header, hmac, safeEqual } from "../core/signature.js";
import type { CryptoAmount } from "../core/money.js";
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
 * NOWPayments adapter — https://documenter.getpostman.com/view/7907941/S1a32n38
 *
 * Multi-asset crypto gateway. Two flows, chosen by whether the caller names an
 * asset:
 *   - `paymentMethod.asset` set → POST /payment for that `pay_currency`, which
 *     returns a concrete `pay_address` + `pay_amount`; the result's `crypto`
 *     block carries the native amount to send and the address.
 *   - no asset → POST /invoice for a hosted page where the customer picks the
 *     asset; the result carries `redirectUrl` (invoice_url).
 *
 * IPN webhooks are signed with `x-nowpayments-sig`: an HMAC-SHA512 hex digest
 * over the JSON payload **with its keys sorted alphabetically** (NOWPayments'
 * distinctive scheme — the raw body will NOT verify), keyed with the IPN secret.
 *
 * Crypto is irreversible; refunds aren't exposed as a first-class API here, so
 * `refund` is unsupported and throws.
 *
 * Credentials: `apiKey`/`RADON_NOWPAYMENTS_API_KEY`, IPN secret
 * `ipnSecret`/`RADON_NOWPAYMENTS_IPN_SECRET`.
 */
export class NowPaymentsProvider extends BaseProvider {
  readonly name = "nowpayments";
  readonly capabilities: ProviderCapabilities = {
    charge: true,
    refund: false,
    partialRefund: false,
    subscriptions: false,
    webhooks: true,
    redirect: true,
    crypto: true,
    currencies: ["USD", "EUR", "GBP"],
  };

  private client(): HttpClient {
    const base = this.isTest ? "https://api-sandbox.nowpayments.io/v1" : "https://api.nowpayments.io/v1";
    return this.http(base, { "x-api-key": this.credential("apiKey") });
  }

  async charge(input: ChargeInput): Promise<ChargeResult> {
    const priceAmount = Number(formatMinorUnits(input.amount.amount, input.amount.currency));
    const orderId = input.reference ?? input.idempotencyKey ?? `radon-${this.now().getTime()}`;
    const asset = input.paymentMethod?.asset;

    if (asset) {
      // Direct payment in a specific asset — returns an address + native amount.
      const p = await this.client().request<NowPayment>("/payment", {
        method: "POST",
        json: {
          price_amount: priceAmount,
          price_currency: input.amount.currency.toLowerCase(),
          pay_currency: asset.toLowerCase(),
          order_id: orderId,
          order_description: input.description,
          ipn_callback_url: this.options["ipnCallbackUrl"] as string | undefined,
        },
      });
      return this.paymentToResult(p, input.amount.currency);
    }

    // Hosted invoice — customer chooses the asset on NOWPayments' page.
    const inv = await this.client().request<NowInvoice>("/invoice", {
      method: "POST",
      json: {
        price_amount: priceAmount,
        price_currency: input.amount.currency.toLowerCase(),
        order_id: orderId,
        order_description: input.description,
        ipn_callback_url: this.options["ipnCallbackUrl"] as string | undefined,
        success_url: input.returnUrl,
      },
    });
    return {
      id: String(inv.id),
      status: "requires_action",
      amount: input.amount,
      provider: this.name,
      redirectUrl: inv.invoice_url,
      metadata: { orderId },
      raw: inv,
      createdAt: this.now(),
    };
  }

  override async retrieveCharge(paymentId: string): Promise<ChargeResult> {
    const p = await this.client().request<NowPayment>(`/payment/${encodeURIComponent(paymentId)}`);
    return this.paymentToResult(p, (p.price_currency ?? "USD").toUpperCase());
  }

  async refund(_input: RefundInput): Promise<RefundResult> {
    throw new UnsupportedOperationError(
      this.name,
      "refund",
      "NOWPayments settles in crypto; refunds are handled manually and are not exposed as a stable API here.",
    );
  }

  parseWebhook(request: WebhookRequest, secret?: string): NormalizedEvent {
    const ipnSecret = secret ?? this.optionalCredential("ipnSecret");
    if (!ipnSecret) throw new WebhookSignatureError(this.name, "No IPN secret configured.");

    const raw = bodyToString(request.body);
    const provided = header(request.headers, "x-nowpayments-sig");
    if (!provided) throw new WebhookSignatureError(this.name, "Missing x-nowpayments-sig header.");

    // NOWPayments signs the payload with its keys sorted, NOT the raw bytes.
    const payload = JSON.parse(raw) as NowPayment;
    const sortedJson = JSON.stringify(sortKeysDeep(payload));
    const expected = hmac("sha512", ipnSecret, sortedJson);
    if (!safeEqual(expected, provided)) throw new WebhookSignatureError(this.name);

    const fiat = payload.price_currency
      ? { amount: toMinorUnits(Number(payload.price_amount ?? 0), payload.price_currency), currency: payload.price_currency.toUpperCase() }
      : undefined;
    return {
      type: mapNowStatusToEvent(payload.payment_status),
      provider: this.name,
      id: String(payload.payment_id ?? ""),
      objectId: payload.order_id ?? String(payload.payment_id ?? ""),
      amount: fiat,
      providerEventType: payload.payment_status ?? "unknown",
      occurredAt: this.now(),
      raw: payload,
    };
  }

  private paymentToResult(p: NowPayment, fiatCurrency: string): ChargeResult {
    const currency = (p.price_currency ?? fiatCurrency).toUpperCase();
    const fiatEquivalent = { amount: toMinorUnits(Number(p.price_amount ?? 0), currency), currency };
    const crypto: ChargeResult["crypto"] = p.pay_amount != null && p.pay_currency
      ? {
          amount: { amount: String(p.pay_amount), asset: p.pay_currency.toUpperCase() } satisfies CryptoAmount,
          fiatEquivalent,
          address: p.pay_address,
        }
      : undefined;
    return {
      id: String(p.payment_id ?? ""),
      status: mapNowStatus(p.payment_status),
      amount: fiatEquivalent,
      provider: this.name,
      crypto,
      metadata: { orderId: p.order_id, payAddress: p.pay_address },
      raw: p,
      createdAt: this.now(),
    };
  }
}

/** Recursively sort object keys so the re-encoded JSON matches NOWPayments' signing input. */
function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = sortKeysDeep((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

function mapNowStatus(status: string | undefined): ChargeStatus {
  switch ((status ?? "").toLowerCase()) {
    case "finished":
    case "confirmed":
      return "succeeded";
    case "partially_paid":
    case "confirming":
    case "sending":
    case "waiting":
      return "requires_action";
    case "failed":
    case "refunded":
      return "failed";
    case "expired":
      return "cancelled";
    default:
      return "pending";
  }
}

function mapNowStatusToEvent(status: string | undefined): NormalizedEventType {
  switch ((status ?? "").toLowerCase()) {
    case "finished":
    case "confirmed":
      return "payment.succeeded";
    case "failed":
    case "expired":
      return "payment.failed";
    case "refunded":
      return "refund.issued";
    default:
      return "unknown";
  }
}

// ── Minimal NOWPayments shapes. ─────────────────────────────────────────────
interface NowPayment {
  payment_id?: number | string;
  payment_status?: string;
  pay_address?: string;
  price_amount?: number | string;
  price_currency?: string;
  pay_amount?: number | string;
  pay_currency?: string;
  order_id?: string;
  order_description?: string;
}
interface NowInvoice {
  id: number | string;
  invoice_url?: string;
  order_id?: string;
}
