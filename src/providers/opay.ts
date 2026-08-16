import { createHmac } from "node:crypto";
import { BaseProvider } from "../core/base-provider.js";
import { HttpClient } from "../core/http.js";
import { InvalidConfigError, WebhookSignatureError } from "../errors.js";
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
 * OPay adapter (Cashier / International Checkout) — https://documentation.opaycheckout.com/
 *
 * Africa-first (NGN and OPay's other markets). OPay amounts are integer **minor
 * units** (kobo for NGN) inside an `{ total, currency }` object — matching
 * Radon's `Money` 1:1. Charges are redirect-based: `charge()` creates a cashier
 * payment and returns `requires_action` + the hosted `cashierUrl`; confirm with
 * `retrieveCharge(reference)`.
 *
 * OPay uses **two** auth schemes on the same account (confirmed against the
 * Payment Authentication docs):
 *   - **Create Payment** → Public Key auth: `Authorization: Bearer <publicKey>`.
 *     No payload signing.
 *   - **Status / Refund** → Signature auth: `Authorization: Bearer <signature>`,
 *     where the signature is an HMAC-SHA512 hex digest of the exact JSON request
 *     body, keyed with the secret key.
 * Both also send a `MerchantId` header.
 *
 * Webhooks (callbacks) carry a `sha512` field that — despite the name — is an
 * **HMAC-SHA3-512** hex digest (keyed with the secret key) over a fixed-order
 * sign-content string, compared case-insensitively. See {@link parseWebhook}.
 *
 * Credentials: `publicKey`/`RADON_OPAY_PUBLIC_KEY`, `secretKey`/
 * `RADON_OPAY_SECRET_KEY`, `merchantId`/`RADON_OPAY_MERCHANT_ID`. Optional
 * `country` (defaults to "NG") in provider options.
 */
export class OpayProvider extends BaseProvider {
  readonly name = "opay";
  readonly capabilities: ProviderCapabilities = {
    charge: true,
    refund: true,
    partialRefund: true,
    subscriptions: false,
    webhooks: true,
    redirect: true,
    crypto: false,
    currencies: ["NGN", "EGP", "KES", "GHS", "PKR", "USD"],
  };

  private baseUrl(): string {
    return this.isTest
      ? "https://testapi.opaycheckout.com"
      : "https://liveapi.opaycheckout.com";
  }

  private country(): string {
    const c = this.options["country"];
    return typeof c === "string" && c ? c.toUpperCase() : "NG";
  }

  /** Client for the create-payment call: public-key Bearer auth. */
  private publicKeyClient(): HttpClient {
    return this.http(this.baseUrl(), {
      Authorization: `Bearer ${this.credential("publicKey")}`,
      MerchantId: this.credential("merchantId"),
    });
  }

  /**
   * POST a signature-authenticated request. The signature is an HMAC-SHA512 hex
   * digest of the *exact* JSON bytes we send, so we pre-serialize the body and
   * hand the raw string to the client — guaranteeing signed bytes === sent bytes.
   */
  private async signedPost<T>(path: string, payload: unknown): Promise<T> {
    const raw = JSON.stringify(payload);
    const signature = hmac("sha512", this.credential("secretKey"), raw);
    const client = this.http(this.baseUrl(), {
      Authorization: `Bearer ${signature}`,
      MerchantId: this.credential("merchantId"),
      "Content-Type": "application/json",
    });
    return client.request<T>(path, { method: "POST", body: raw });
  }

  async charge(input: ChargeInput): Promise<ChargeResult> {
    const reference = input.reference ?? input.idempotencyKey ?? `radon-${this.now().getTime()}`;
    const res = await this.publicKeyClient().request<OpayResponse<OpayCreate>>(
      "/api/v1/international/payment/create",
      {
        method: "POST",
        json: {
          country: this.country(),
          reference,
          amount: {
            total: input.amount.amount, // integer minor units (kobo)
            currency: input.amount.currency.toUpperCase(),
          },
          returnUrl: input.returnUrl,
          callbackUrl: (this.options["callbackUrl"] as string) ?? input.returnUrl,
          product: {
            name: input.description ?? "Payment",
            description: input.description ?? "Payment",
          },
          payMethod: this.options["payMethod"] as string | undefined,
          expireAt: this.options["expireAt"] as number | undefined,
          userInfo: input.customer
            ? {
                userEmail: input.customer.email,
                userName: input.customer.name,
                userMobile: input.customer.phone,
                userId: input.customer.id,
              }
            : undefined,
        },
      },
    );
    assertOk(res);
    return {
      id: res.data.reference ?? reference,
      status: "requires_action",
      amount: input.amount,
      provider: this.name,
      redirectUrl: res.data.cashierUrl,
      metadata: { orderNo: res.data.orderNo, ...(input.metadata ?? {}) },
      raw: res,
      createdAt: this.now(),
    };
  }

  override async retrieveCharge(reference: string): Promise<ChargeResult> {
    const res = await this.signedPost<OpayResponse<OpayStatus>>(
      "/api/v1/international/payment/status",
      { country: this.country(), reference },
    );
    assertOk(res);
    const d = res.data;
    const currency = (d.amount?.currency ?? "NGN").toUpperCase();
    return {
      id: d.reference ?? reference,
      status: mapOpayStatus(d.status),
      amount: { amount: Number(d.amount?.total ?? 0), currency },
      provider: this.name,
      failureReason: d.displayedFailure,
      metadata: { orderNo: d.orderNo },
      raw: res,
      createdAt: this.now(),
    };
  }

  async refund(input: RefundInput): Promise<RefundResult> {
    const res = await this.signedPost<OpayResponse<OpayRefund>>(
      "/api/v1/international/cashier/refund",
      {
        country: this.country(),
        reference: input.chargeId,
        refundAmount: input.amount
          ? { total: input.amount.amount, currency: input.amount.currency.toUpperCase() }
          : undefined,
        reason: input.reason,
      },
    );
    assertOk(res);
    return {
      id: res.data.refundId ?? res.data.orderNo ?? input.chargeId,
      chargeId: input.chargeId,
      status: mapOpayRefundStatus(res.data.status),
      amount: input.amount ?? { amount: 0, currency: "NGN" },
      provider: this.name,
      metadata: this.meta(input.metadata),
      raw: res,
      createdAt: this.now(),
    };
  }

  parseWebhook(request: WebhookRequest, secret?: string): NormalizedEvent {
    const signingSecret = secret ?? this.optionalCredential("secretKey");
    if (!signingSecret) throw new WebhookSignatureError(this.name, "No secret key configured.");

    const raw = bodyToString(request.body);
    const envelope = JSON.parse(raw) as OpayCallback;
    // Callbacks arrive either flat or wrapped in a `payload` object.
    const p = envelope.payload ?? (envelope as unknown as OpayCallbackPayload);
    const provided = p.sha512 ?? envelope.sha512 ?? header(request.headers, "authorization");
    if (!provided) throw new WebhookSignatureError(this.name, "Missing callback signature.");

    // OPay signs a fixed-order, JSON-like string; `Refunded` is an unquoted t/f
    // and a null token becomes "". The digest is HMAC-SHA3-512 (not plain SHA512),
    // hex-encoded, compared case-insensitively.
    const signContent =
      `{Amount:"${p.amount ?? ""}",Currency:"${p.currency ?? ""}",Reference:"${p.reference ?? ""}",` +
      `Refunded:${p.refunded ? "t" : "f"},Status:"${p.status ?? ""}",Timestamp:"${p.timestamp ?? ""}",` +
      `Token:"${p.token ?? ""}",TransactionID:"${p.transactionId ?? ""}"}`;
    const expected = createHmac("sha3-512", signingSecret).update(signContent).digest("hex");
    if (!safeEqual(expected.toLowerCase(), String(provided).toLowerCase())) {
      throw new WebhookSignatureError(this.name);
    }

    const currency = (p.currency ?? "NGN").toUpperCase();
    return {
      type: mapOpayEvent(p.status, p.refunded),
      provider: this.name,
      id: p.transactionId ?? p.reference ?? "",
      objectId: p.reference,
      amount: p.amount != null ? { amount: Number(p.amount), currency } : undefined,
      providerEventType: p.status ?? "unknown",
      occurredAt: this.now(),
      raw: envelope,
    };
  }
}

/** OPay returns `code: "00000"` on success; anything else is an error. */
function assertOk(res: OpayResponse<unknown>): void {
  if (res.code !== "00000") {
    throw new InvalidConfigError(`OPay error ${res.code}: ${res.message ?? "unknown"}`);
  }
}

function mapOpayStatus(status: string | undefined): ChargeStatus {
  switch ((status ?? "").toUpperCase()) {
    case "SUCCESS":
      return "succeeded";
    case "FAIL":
    case "FAILED":
      return "failed";
    case "CLOSE":
      return "cancelled";
    case "INITIAL":
    case "PENDING":
      return "pending";
    default:
      return "pending";
  }
}

function mapOpayRefundStatus(status: string | undefined): RefundResult["status"] {
  switch ((status ?? "").toUpperCase()) {
    case "SUCCESS":
      return "succeeded";
    case "FAIL":
    case "FAILED":
      return "failed";
    default:
      return "pending";
  }
}

function mapOpayEvent(status: string | undefined, refunded: boolean | undefined): NormalizedEventType {
  if (refunded) return "refund.issued";
  switch ((status ?? "").toUpperCase()) {
    case "SUCCESS":
      return "payment.succeeded";
    case "FAIL":
    case "FAILED":
      return "payment.failed";
    default:
      return "unknown";
  }
}

// ── Minimal OPay shapes. ─────────────────────────────────────────────────────
interface OpayResponse<T> {
  code: string;
  message?: string;
  data: T;
}
interface OpayCreate {
  reference?: string;
  orderNo?: string;
  cashierUrl?: string;
  status?: string;
}
interface OpayStatus {
  reference?: string;
  orderNo?: string;
  status?: string;
  displayedFailure?: string;
  amount?: { total?: number | string; currency?: string };
}
interface OpayRefund {
  refundId?: string;
  orderNo?: string;
  status?: string;
}
interface OpayCallbackPayload {
  reference?: string;
  transactionId?: string;
  status?: string;
  amount?: number | string;
  currency?: string;
  refunded?: boolean;
  timestamp?: string;
  token?: string;
  sha512?: string;
}
interface OpayCallback {
  payload?: OpayCallbackPayload;
  sha512?: string;
  type?: string;
}
