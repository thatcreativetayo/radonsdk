import { BaseProvider } from "../core/base-provider.js";
import { HttpClient } from "../core/http.js";
import { formatMinorUnits, toMinorUnits } from "../core/money.js";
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
 * Coinbase Commerce adapter — https://docs.cdp.coinbase.com/commerce-onchain/
 *
 * Self-custody crypto checkout. You price a charge in fiat (`local_price`) and
 * Coinbase quotes the equivalent in each supported asset; the customer picks one
 * at the hosted checkout (`hosted_url`) and sends crypto to the shown address.
 * So `charge()` always returns `requires_action` + the redirect, and the result
 * carries the `crypto` block (native amount + fiat-equivalent) for a requested
 * or representative asset — the full per-asset table stays in `raw`/metadata.
 *
 * Crypto settlement is irreversible, so there is no refund API: `refund` is
 * declared unsupported and throws (rather than pretending).
 *
 * Webhooks are signed with `X-CC-Webhook-Signature`: HMAC-SHA256 hex of the raw
 * body under the webhook shared secret (distinct from the API key).
 *
 * Credentials: `apiKey`/`RADON_COINBASE_API_KEY`, webhook shared secret
 * `webhookSecret`/`RADON_COINBASE_WEBHOOK_SECRET`.
 */
export class CoinbaseCommerceProvider extends BaseProvider {
  readonly name = "coinbase";
  private static readonly API_VERSION = "2018-03-22";

  readonly capabilities: ProviderCapabilities = {
    charge: true,
    refund: false, // crypto settlement is irreversible
    partialRefund: false,
    subscriptions: false,
    webhooks: true,
    redirect: true,
    crypto: true,
    currencies: ["USD", "EUR", "GBP"], // fiat pricing currencies; settles in crypto
  };

  private client(): HttpClient {
    return this.http("https://api.commerce.coinbase.com", {
      "X-CC-Api-Key": this.credential("apiKey"),
      "X-CC-Version": CoinbaseCommerceProvider.API_VERSION,
    });
  }

  async charge(input: ChargeInput): Promise<ChargeResult> {
    const res = await this.client().request<{ data: CoinbaseCharge }>("/charges", {
      method: "POST",
      json: {
        name: input.description ?? "Payment",
        description: input.description ?? "Payment",
        pricing_type: "fixed_price",
        local_price: {
          amount: formatMinorUnits(input.amount.amount, input.amount.currency),
          currency: input.amount.currency.toUpperCase(),
        },
        redirect_url: input.returnUrl,
        metadata: { ...(input.metadata ?? {}), reference: input.reference },
      },
    });
    return this.toChargeResult(res.data, input.amount.currency, input.paymentMethod?.asset);
  }

  override async retrieveCharge(idOrCode: string): Promise<ChargeResult> {
    const res = await this.client().request<{ data: CoinbaseCharge }>(
      `/charges/${encodeURIComponent(idOrCode)}`,
    );
    const fiat = res.data.pricing?.local?.currency ?? "USD";
    return this.toChargeResult(res.data, fiat);
  }

  async refund(_input: RefundInput): Promise<RefundResult> {
    throw new UnsupportedOperationError(
      this.name,
      "refund",
      "Coinbase Commerce settles in crypto and has no refund API; refunds must be arranged off-platform.",
    );
  }

  parseWebhook(request: WebhookRequest, secret?: string): NormalizedEvent {
    const signingSecret = secret ?? this.webhookSecret() ?? this.optionalCredential("webhookSecret");
    if (!signingSecret) throw new WebhookSignatureError(this.name, "No webhook shared secret configured.");

    const raw = bodyToString(request.body);
    const provided = header(request.headers, "x-cc-webhook-signature");
    if (!provided) throw new WebhookSignatureError(this.name, "Missing X-CC-Webhook-Signature header.");
    const expected = hmac("sha256", signingSecret, raw);
    if (!safeEqual(expected, provided)) throw new WebhookSignatureError(this.name);

    const parsed = JSON.parse(raw) as { event?: CoinbaseEvent };
    const event = parsed.event;
    const charge = event?.data;
    const fiat = charge?.pricing?.local;
    return {
      type: mapCoinbaseEvent(event?.type),
      provider: this.name,
      id: event?.id ?? charge?.id ?? "",
      objectId: charge?.code ?? charge?.id,
      amount: fiat ? { amount: toMinorUnits(Number(fiat.amount), fiat.currency), currency: fiat.currency.toUpperCase() } : undefined,
      providerEventType: event?.type ?? "unknown",
      occurredAt: event?.created_at ? new Date(event.created_at) : this.now(),
      raw: parsed,
    };
  }

  /** Map a Coinbase charge into a normalized ChargeResult, selecting one asset for the `crypto` block. */
  private toChargeResult(charge: CoinbaseCharge, fiatCurrency: string, preferredAsset?: string): ChargeResult {
    const localFiat = charge.pricing?.local;
    const fiatMoney = localFiat
      ? { amount: toMinorUnits(Number(localFiat.amount), localFiat.currency), currency: localFiat.currency.toUpperCase() }
      : { amount: 0, currency: fiatCurrency.toUpperCase() };

    const crypto = selectCryptoQuote(charge, preferredAsset, fiatMoney);

    return {
      id: charge.code ?? charge.id,
      status: mapCoinbaseStatus(latestStatus(charge)),
      amount: fiatMoney,
      provider: this.name,
      redirectUrl: charge.hosted_url,
      crypto,
      metadata: { chargeId: charge.id, code: charge.code, addresses: charge.addresses, pricing: charge.pricing },
      raw: charge,
      createdAt: charge.created_at ? new Date(charge.created_at) : this.now(),
    };
  }
}

/** Pick the requested asset (or the first crypto quote) and pair it with its address. */
function selectCryptoQuote(
  charge: CoinbaseCharge,
  preferredAsset: string | undefined,
  fiatEquivalent: { amount: number; currency: string },
): ChargeResult["crypto"] {
  const pricing = charge.pricing ?? {};
  // Every pricing key except "local" is a crypto asset quote, e.g. { bitcoin: { amount, currency } }.
  const entries = Object.entries(pricing).filter(([k]) => k !== "local");
  if (entries.length === 0) return undefined;

  const wanted = preferredAsset?.toUpperCase();
  const chosen =
    entries.find(([, v]) => v.currency?.toUpperCase() === wanted) ??
    entries.find(([k]) => k.toUpperCase() === wanted) ??
    entries[0]!;

  const [assetKey, quote] = chosen;
  const cryptoAmount: CryptoAmount = { amount: quote.amount, asset: (quote.currency ?? assetKey).toUpperCase() };
  const address = charge.addresses?.[assetKey] ?? charge.addresses?.[cryptoAmount.asset.toLowerCase()];
  return { amount: cryptoAmount, fiatEquivalent, address };
}

/** The most recent status from a charge's timeline (falls back to "NEW"). */
function latestStatus(charge: CoinbaseCharge): string {
  const timeline = charge.timeline;
  if (Array.isArray(timeline) && timeline.length) return timeline[timeline.length - 1]!.status;
  return "NEW";
}

function mapCoinbaseStatus(status: string | undefined): ChargeStatus {
  switch ((status ?? "").toUpperCase()) {
    case "COMPLETED":
    case "CONFIRMED":
    case "RESOLVED":
      return "succeeded";
    case "EXPIRED":
    case "CANCELED":
      return "cancelled";
    case "UNRESOLVED":
    case "PENDING":
      return "pending";
    case "NEW":
    default:
      return "requires_action";
  }
}

function mapCoinbaseEvent(type: string | undefined): NormalizedEventType {
  switch (type) {
    case "charge:confirmed":
    case "charge:resolved":
      return "payment.succeeded";
    case "charge:failed":
      return "payment.failed";
    default:
      return "unknown"; // charge:created, charge:pending, charge:delayed → no normalized equivalent
  }
}

// ── Minimal Coinbase Commerce shapes. ───────────────────────────────────────
interface CoinbasePrice {
  amount: string;
  currency: string;
}
interface CoinbaseCharge {
  id: string;
  code?: string;
  hosted_url?: string;
  pricing?: Record<string, CoinbasePrice>; // { local, bitcoin, ethereum, usdc, ... }
  addresses?: Record<string, string>;
  timeline?: Array<{ time?: string; status: string }>;
  created_at?: string;
}
interface CoinbaseEvent {
  id: string;
  type: string;
  api_version?: string;
  created_at?: string;
  data: CoinbaseCharge;
}
