import { createHash } from "node:crypto";
import { BaseProvider } from "../core/base-provider.js";
import { HttpClient, safeText } from "../core/http.js";
import { NetworkError, ProviderApiError, WebhookSignatureError } from "../errors.js";
import { bodyToString, header, safeEqual } from "../core/signature.js";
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
 * PayU adapter (Global / CEE REST API) — https://developers.payu.com/
 *
 * PayU ships several regional APIs; this targets the modern REST "Global
 * Payments" API (`secure.payu.com`) used across CEE and internationally. Auth is
 * OAuth2 client-credentials (token cached until expiry). `charge()` creates an
 * order and returns `requires_action` + the hosted `redirectUri`.
 *
 * Amounts are **integer minor units as strings** (e.g. "1000" = 10.00 PLN) —
 * which is exactly Radon's `Money.amount` stringified, so no unit conversion is
 * needed here.
 *
 * The create-order endpoint responds `302 Found` with a JSON body by design, so
 * that one call is made with `fetch(..., { redirect: "manual" })` and the body is
 * read directly (the shared HttpClient treats non-2xx as errors).
 *
 * Webhooks (notifications) carry an `OpenPayU-Signature` header; the signature is
 * `MD5(rawBody + secondKey)` (PayU's scheme — not an HMAC). We recompute and
 * constant-time compare.
 *
 * Credentials: `posId`/`RADON_PAYU_POS_ID` (also the OAuth client_id and
 * merchantPosId), `clientSecret`/`RADON_PAYU_CLIENT_SECRET`, and the MD5 webhook
 * key `secondKey`/`RADON_PAYU_SECOND_KEY`.
 */
export class PayUProvider extends BaseProvider {
  readonly name = "payu";
  readonly capabilities: ProviderCapabilities = {
    charge: true,
    refund: true,
    partialRefund: true,
    subscriptions: false,
    webhooks: true,
    redirect: true,
    crypto: false,
    currencies: ["PLN", "EUR", "USD", "GBP", "CZK", "HUF", "RON", "BGN"],
  };

  /** Cached OAuth token (valid until `tokenExpiresAt`). */
  private token?: string;
  private tokenExpiresAt = 0;

  private baseUrl(): string {
    return this.isTest ? "https://secure.snd.payu.com" : "https://secure.payu.com";
  }

  /** Fetch (and cache) an OAuth2 client-credentials bearer token. */
  private async accessToken(): Promise<string> {
    if (this.token && Date.now() < this.tokenExpiresAt) return this.token;
    const client = new HttpClient(this.name, this.baseUrl(), this.fetchImpl);
    const res = await client.request<{ access_token: string; expires_in?: number }>(
      "/pl/standard/user/oauth/authorize",
      {
        method: "POST",
        form: {
          grant_type: "client_credentials",
          client_id: this.credential("posId"),
          client_secret: this.credential("clientSecret"),
        },
      },
    );
    this.token = res.access_token;
    // Refresh a minute before the reported expiry.
    this.tokenExpiresAt = Date.now() + (res.expires_in ?? 3600) * 1000 - 60_000;
    return this.token;
  }

  private async authedClient(): Promise<HttpClient> {
    const token = await this.accessToken();
    return this.http(this.baseUrl(), { Authorization: `Bearer ${token}` });
  }

  async charge(input: ChargeInput): Promise<ChargeResult> {
    const token = await this.accessToken();
    const currency = input.amount.currency.toUpperCase();
    const total = String(input.amount.amount); // minor units, as a string
    const opts = input.providerOptions ?? {};

    const body = {
      notifyUrl: opts["notifyUrl"] as string | undefined,
      continueUrl: input.returnUrl,
      customerIp: (opts["customerIp"] as string | undefined) ?? "127.0.0.1",
      merchantPosId: this.credential("posId"),
      description: input.description ?? "Payment",
      currencyCode: currency,
      totalAmount: total,
      extOrderId: input.reference ?? input.idempotencyKey,
      buyer: input.customer?.email
        ? { email: input.customer.email, firstName: input.customer.name }
        : undefined,
      products: [{ name: input.description ?? "Payment", unitPrice: total, quantity: "1" }],
    };

    // PayU returns 302 + JSON here; do NOT follow the redirect.
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl()}/api/v2_1/orders`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        redirect: "manual",
      });
    } catch (err) {
      throw new NetworkError(this.name, err);
    }
    const text = await safeText(res);
    const parsed = text ? (JSON.parse(text) as PayUOrderResponse) : undefined;
    const statusCode = parsed?.status?.statusCode;
    // SUCCESS (with a redirect) is the happy path; anything else is an error.
    if (!parsed || (statusCode && statusCode !== "SUCCESS")) {
      throw new ProviderApiError(this.name, parsed?.status?.codeLiteral ?? `HTTP ${res.status}: ${text.slice(0, 300)}`, {
        status: res.status,
        providerCode: statusCode,
        raw: parsed ?? text,
      });
    }

    return {
      id: parsed.orderId ?? body.extOrderId ?? "",
      status: "requires_action",
      amount: input.amount,
      provider: this.name,
      redirectUrl: parsed.redirectUri,
      metadata: { orderId: parsed.orderId, extOrderId: parsed.extOrderId ?? body.extOrderId, ...(input.metadata ?? {}) },
      raw: parsed,
      createdAt: this.now(),
    };
  }

  override async retrieveCharge(orderId: string): Promise<ChargeResult> {
    const client = await this.authedClient();
    const res = await client.request<{ orders?: PayUOrder[] }>(
      `/api/v2_1/orders/${encodeURIComponent(orderId)}`,
    );
    const order = res.orders?.[0];
    const currency = (order?.currencyCode ?? "PLN").toUpperCase();
    return {
      id: order?.orderId ?? orderId,
      status: mapPayUStatus(order?.status),
      amount: { amount: Number(order?.totalAmount ?? 0), currency },
      provider: this.name,
      metadata: { extOrderId: order?.extOrderId },
      raw: res,
      createdAt: this.now(),
    };
  }

  async refund(input: RefundInput): Promise<RefundResult> {
    const client = await this.authedClient();
    const res = await client.request<PayURefundResponse>(
      `/api/v2_1/orders/${encodeURIComponent(input.chargeId)}/refunds`,
      {
        method: "POST",
        json: {
          refund: {
            description: input.reason ?? "Refund",
            // Omit amount for a full refund; minor-unit string for a partial one.
            amount: input.amount ? String(input.amount.amount) : undefined,
          },
        },
      },
    );
    return {
      id: String(res.refund?.refundId ?? res.orderId ?? input.chargeId),
      chargeId: input.chargeId,
      status: res.status?.statusCode === "SUCCESS" ? "pending" : "failed", // PayU refunds settle async
      amount: input.amount ?? { amount: 0, currency: "PLN" },
      provider: this.name,
      metadata: this.meta(input.metadata),
      raw: res,
      createdAt: this.now(),
    };
  }

  parseWebhook(request: WebhookRequest, secret?: string): NormalizedEvent {
    const secondKey = secret ?? this.optionalCredential("secondKey");
    if (!secondKey) throw new WebhookSignatureError(this.name, "No secondKey (MD5 signature key) configured.");

    const raw = bodyToString(request.body);
    const sigHeader = header(request.headers, "openpayu-signature") ?? header(request.headers, "x-openpayu-signature");
    const provided = parseOpenPayuSignature(sigHeader);
    if (!provided) throw new WebhookSignatureError(this.name, "Missing OpenPayU-Signature header.");

    // PayU signs MD5(rawBody + secondKey) — a plain hash, not an HMAC.
    const expected = createHash("md5").update(raw + secondKey).digest("hex");
    if (!safeEqual(expected.toLowerCase(), provided.toLowerCase())) throw new WebhookSignatureError(this.name);

    const parsed = JSON.parse(raw) as { order?: PayUOrder };
    const order = parsed.order ?? {};
    const currency = (order.currencyCode ?? "PLN").toUpperCase();
    return {
      type: mapPayUEvent(order.status),
      provider: this.name,
      id: order.orderId ?? "",
      objectId: order.extOrderId ?? order.orderId,
      amount: order.totalAmount != null ? { amount: Number(order.totalAmount), currency } : undefined,
      providerEventType: order.status ?? "unknown",
      occurredAt: this.now(),
      raw: parsed,
    };
  }
}

/** Extract the `signature=<md5>` value from an `OpenPayU-Signature` header. */
function parseOpenPayuSignature(headerValue: string | undefined): string | undefined {
  if (!headerValue) return undefined;
  for (const part of headerValue.split(";")) {
    const [k, v] = part.split("=");
    if (k?.trim() === "signature") return v?.trim();
  }
  return undefined;
}

function mapPayUStatus(status: string | undefined): ChargeStatus {
  switch ((status ?? "").toUpperCase()) {
    case "COMPLETED":
      return "succeeded";
    case "CANCELED":
    case "REJECTED":
      return "cancelled";
    case "NEW":
    case "PENDING":
    case "WAITING_FOR_CONFIRMATION":
    default:
      return "pending";
  }
}

function mapPayUEvent(status: string | undefined): NormalizedEventType {
  switch ((status ?? "").toUpperCase()) {
    case "COMPLETED":
      return "payment.succeeded";
    case "CANCELED":
    case "REJECTED":
      return "payment.failed";
    default:
      return "unknown";
  }
}

// ── Minimal PayU shapes. ─────────────────────────────────────────────────────
interface PayUOrderResponse {
  status?: { statusCode?: string; codeLiteral?: string };
  redirectUri?: string;
  orderId?: string;
  extOrderId?: string;
}
interface PayUOrder {
  orderId?: string;
  extOrderId?: string;
  status?: string;
  currencyCode?: string;
  totalAmount?: number | string;
}
interface PayURefundResponse {
  orderId?: string;
  status?: { statusCode?: string };
  refund?: { refundId?: string };
}
