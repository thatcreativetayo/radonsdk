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
 * Korapay adapter — https://docs.korapay.com/
 *
 * Africa-first (NGN, GHS, KES, USD). Amounts are **major units**. Charges use
 * the hosted checkout initialize flow (`/charges/initialize` → `checkout_url`);
 * confirm with `retrieveCharge(reference)`.
 *
 * Webhooks are signed with `x-korapay-signature`: an HMAC-SHA256 hex digest
 * computed over the JSON-encoded `data` object ONLY (Korapay's distinctive
 * scheme — not the whole body), under the secret key.
 *
 * Refunds are not exposed on Korapay's public API in a stable, documented form,
 * so `refund` is unsupported (declared in `capabilities`, and it throws a typed
 * error) rather than guessing an endpoint.
 *
 * Credentials: `secretKey`/`RADON_KORAPAY_SECRET_KEY` (also verifies webhooks).
 */
export class KorapayProvider extends BaseProvider {
  readonly name = "korapay";
  readonly capabilities: ProviderCapabilities = {
    charge: true,
    refund: false,
    partialRefund: false,
    subscriptions: false,
    webhooks: true,
    redirect: true,
    crypto: false,
    currencies: ["NGN", "GHS", "KES", "USD"],
  };

  private client(): HttpClient {
    return this.http("https://api.korapay.com/merchant/api/v1", {
      Authorization: `Bearer ${this.credential("secretKey")}`,
    });
  }

  async charge(input: ChargeInput): Promise<ChargeResult> {
    if (!input.customer?.email) throw new InvalidConfigError("Korapay charge requires `customer.email`.");
    const reference = input.reference ?? input.idempotencyKey ?? `radon-${this.now().getTime()}`;
    const res = await this.client().request<KoraResponse<{ checkout_url: string; reference: string }>>(
      "/charges/initialize",
      {
        method: "POST",
        json: {
          amount: Number(formatMinorUnits(input.amount.amount, input.amount.currency)), // major units
          currency: input.amount.currency.toUpperCase(),
          reference,
          redirect_url: input.returnUrl,
          customer: { email: input.customer.email, name: input.customer.name },
          merchant_bears_cost: true,
          metadata: input.metadata,
        },
      },
    );
    return {
      id: res.data.reference ?? reference,
      status: "requires_action",
      amount: input.amount,
      provider: this.name,
      redirectUrl: res.data.checkout_url,
      metadata: this.meta(input.metadata),
      raw: res,
      createdAt: this.now(),
    };
  }

  override async retrieveCharge(reference: string): Promise<ChargeResult> {
    const res = await this.client().request<KoraResponse<KoraTxn>>(
      `/charges/${encodeURIComponent(reference)}`,
    );
    const t = res.data;
    return {
      id: t.reference ?? reference,
      status: mapKoraStatus(t.status),
      amount: { amount: toMinorUnits(Number(t.amount), t.currency ?? "NGN"), currency: (t.currency ?? "NGN").toUpperCase() },
      provider: this.name,
      metadata: (t.metadata as Record<string, unknown>) ?? {},
      raw: res,
      createdAt: this.now(),
    };
  }

  async refund(_input: RefundInput): Promise<RefundResult> {
    throw new UnsupportedOperationError(
      this.name,
      "refund",
      "Korapay has no stable public refund API; process refunds from the Korapay dashboard.",
    );
  }

  parseWebhook(request: WebhookRequest, secret?: string): NormalizedEvent {
    const signingSecret = secret ?? this.optionalCredential("secretKey");
    if (!signingSecret) throw new WebhookSignatureError(this.name, "No secret key configured.");

    const raw = bodyToString(request.body);
    const provided = header(request.headers, "x-korapay-signature");
    if (!provided) throw new WebhookSignatureError(this.name, "Missing x-korapay-signature header.");

    // Korapay signs the JSON-encoded `data` object only, not the whole payload.
    const parsed = JSON.parse(raw) as KoraEvent;
    const signedPayload = JSON.stringify(parsed.data ?? {});
    const expected = hmac("sha256", signingSecret, signedPayload);
    if (!safeEqual(expected, provided)) throw new WebhookSignatureError(this.name);

    const data = parsed.data ?? {};
    return {
      type: mapKoraEvent(parsed.event, data.status),
      provider: this.name,
      id: data.reference ?? "",
      objectId: data.reference,
      amount: data.amount != null ? { amount: toMinorUnits(Number(data.amount), data.currency ?? "NGN"), currency: (data.currency ?? "NGN").toUpperCase() } : undefined,
      providerEventType: parsed.event ?? "unknown",
      occurredAt: this.now(),
      raw: parsed,
    };
  }
}

function mapKoraStatus(status: string | undefined): ChargeStatus {
  switch ((status ?? "").toLowerCase()) {
    case "success":
    case "successful":
      return "succeeded";
    case "failed":
      return "failed";
    case "expired":
      return "cancelled";
    default:
      return "pending";
  }
}

function mapKoraEvent(event: string | undefined, status: string | undefined): NormalizedEventType {
  switch (event) {
    case "charge.success":
      return "payment.succeeded";
    case "charge.failed":
      return "payment.failed";
    default:
      return (status ?? "").toLowerCase() === "success" ? "payment.succeeded" : "unknown";
  }
}

// ── Minimal Korapay shapes. ─────────────────────────────────────────────────
interface KoraResponse<T> {
  status: boolean;
  message: string;
  data: T;
}
interface KoraTxn {
  reference?: string;
  status?: string;
  amount?: number | string;
  currency?: string;
  metadata?: unknown;
}
interface KoraEvent {
  event?: string;
  data?: { reference?: string; status?: string; amount?: number | string; currency?: string };
}
