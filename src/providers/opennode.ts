import { BaseProvider } from "../core/base-provider.js";
import { HttpClient } from "../core/http.js";
import { formatMinorUnits, toMinorUnits } from "../core/money.js";
import { UnsupportedOperationError, WebhookSignatureError } from "../errors.js";
import { header, hmac, safeEqual } from "../core/signature.js";
import { bodyToString } from "../core/signature.js";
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

const SATS_PER_BTC = 100_000_000;

/**
 * OpenNode adapter — https://developers.opennode.com/
 *
 * Bitcoin & Lightning checkout. You price in fiat and OpenNode returns a hosted
 * checkout plus the on-chain address and a Lightning (BOLT11) invoice; the
 * result's `crypto` block carries the BTC amount (converted from the response's
 * satoshis) and the address/invoice to pay. `charge()` returns `requires_action`.
 *
 * Webhooks use OpenNode's distinctive scheme: the POST body is form-encoded and
 * carries `hashed_order`, an HMAC-SHA256 hex digest of the **charge id** (not the
 * body) keyed with your API key. We recompute and constant-time compare.
 *
 * Bitcoin settlement is irreversible; `refund` is unsupported and throws.
 *
 * Credentials: `apiKey`/`RADON_OPENNODE_API_KEY` (used for both the
 * `Authorization` header and webhook verification).
 */
export class OpenNodeProvider extends BaseProvider {
  readonly name = "opennode";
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
    const base = this.isTest ? "https://dev-api.opennode.com" : "https://api.opennode.com";
    // OpenNode uses the raw API key as the Authorization value (no "Bearer" prefix).
    return this.http(base, { Authorization: this.credential("apiKey") });
  }

  async charge(input: ChargeInput): Promise<ChargeResult> {
    const res = await this.client().request<{ data: OpenNodeCharge }>("/v1/charges", {
      method: "POST",
      json: {
        amount: Number(formatMinorUnits(input.amount.amount, input.amount.currency)),
        currency: input.amount.currency.toUpperCase(),
        order_id: input.reference ?? input.idempotencyKey,
        description: input.description,
        callback_url: this.options["callbackUrl"] as string | undefined,
        success_url: input.returnUrl,
      },
    });
    return this.toChargeResult(res.data, input.amount);
  }

  override async retrieveCharge(id: string): Promise<ChargeResult> {
    const res = await this.client().request<{ data: OpenNodeCharge }>(`/v1/charge/${encodeURIComponent(id)}`);
    return this.toChargeResult(res.data);
  }

  async refund(_input: RefundInput): Promise<RefundResult> {
    throw new UnsupportedOperationError(
      this.name,
      "refund",
      "OpenNode settles in Bitcoin; there is no general refund API (only overpayment returns to a supplied address).",
    );
  }

  parseWebhook(request: WebhookRequest, secret?: string): NormalizedEvent {
    const apiKey = secret ?? this.optionalCredential("apiKey");
    if (!apiKey) throw new WebhookSignatureError(this.name, "No API key configured for webhook verification.");

    const raw = bodyToString(request.body);
    const payload = parseWebhookBody(raw, header(request.headers, "content-type"));

    const id = payload["id"];
    const provided = payload["hashed_order"];
    if (!id || !provided) throw new WebhookSignatureError(this.name, "Missing id/hashed_order in callback.");
    // OpenNode signs the charge id itself, keyed with the API key.
    const expected = hmac("sha256", apiKey, id);
    if (!safeEqual(expected, provided)) throw new WebhookSignatureError(this.name);

    const currency = (payload["currency"] ?? "USD").toUpperCase();
    const fiatValue = payload["fiat_value"] ?? payload["price"];
    return {
      type: mapOpenNodeEvent(payload["status"]),
      provider: this.name,
      id,
      objectId: payload["order_id"] ?? id,
      amount: fiatValue != null ? { amount: toMinorUnits(Number(fiatValue), currency), currency } : undefined,
      providerEventType: payload["status"] ?? "unknown",
      occurredAt: this.now(),
      raw: payload,
    };
  }

  private toChargeResult(c: OpenNodeCharge, requested?: ChargeInput["amount"]): ChargeResult {
    const currency = (c.currency ?? requested?.currency ?? "USD").toUpperCase();
    const fiatMinor = c.fiat_value != null ? toMinorUnits(Number(c.fiat_value), currency) : requested?.amount ?? 0;
    const fiatEquivalent = { amount: fiatMinor, currency };

    // Response `amount` is in satoshis; express the native BTC amount as a decimal string.
    const btc = c.amount != null ? (Number(c.amount) / SATS_PER_BTC).toFixed(8) : undefined;
    const address = c.chain_invoice?.address ?? c.lightning_invoice?.payreq;
    const crypto: ChargeResult["crypto"] = btc
      ? { amount: { amount: btc, asset: "BTC" } satisfies CryptoAmount, fiatEquivalent, address }
      : undefined;

    return {
      id: c.id,
      status: mapOpenNodeStatus(c.status),
      amount: fiatEquivalent,
      provider: this.name,
      redirectUrl: c.hosted_checkout_url,
      crypto,
      metadata: {
        lightningInvoice: c.lightning_invoice?.payreq,
        chainAddress: c.chain_invoice?.address,
        orderId: c.order_id,
      },
      raw: c,
      createdAt: c.created_at ? new Date(Number(c.created_at) * 1000 || Date.parse(String(c.created_at))) : this.now(),
    };
  }
}

/** Parse a webhook body that may be form-encoded (OpenNode's default) or JSON. */
function parseWebhookBody(raw: string, contentType?: string): Record<string, string> {
  if (contentType?.includes("application/json") || raw.trimStart().startsWith("{")) {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    const flat: Record<string, string> = {};
    for (const [k, v] of Object.entries(obj)) flat[k] = v == null ? "" : String(v);
    return flat;
  }
  return Object.fromEntries(new URLSearchParams(raw));
}

function mapOpenNodeStatus(status: string | undefined): ChargeStatus {
  switch ((status ?? "").toLowerCase()) {
    case "paid":
      return "succeeded";
    case "processing":
    case "underpaid":
      return "pending";
    case "expired":
      return "cancelled";
    case "refunded":
      return "failed";
    case "unpaid":
    default:
      return "requires_action";
  }
}

function mapOpenNodeEvent(status: string | undefined): NormalizedEventType {
  switch ((status ?? "").toLowerCase()) {
    case "paid":
      return "payment.succeeded";
    case "expired":
      return "payment.failed";
    case "refunded":
      return "refund.issued";
    default:
      return "unknown";
  }
}

// ── Minimal OpenNode shapes. ────────────────────────────────────────────────
interface OpenNodeCharge {
  id: string;
  status?: string;
  amount?: number | string; // satoshis
  fiat_value?: number | string;
  currency?: string;
  order_id?: string;
  hosted_checkout_url?: string;
  lightning_invoice?: { payreq?: string; expires_at?: number };
  chain_invoice?: { address?: string };
  created_at?: number | string;
}
