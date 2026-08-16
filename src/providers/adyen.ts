import { createHmac } from "node:crypto";
import { BaseProvider } from "../core/base-provider.js";
import { HttpClient } from "../core/http.js";
import { InvalidConfigError, WebhookSignatureError } from "../errors.js";
import { bodyToString, safeEqual } from "../core/signature.js";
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
 * Adyen adapter — https://docs.adyen.com/api-explorer/Checkout
 *
 * Uses the Checkout API (`/payments`, `/payments/{pspReference}/refunds`).
 * Amounts are integer minor units in `amount.value` (matching Radon's `Money`).
 * A charge may return `RedirectShopper` with an action URL.
 *
 * Webhook notifications ("AdyenNotification") are verified with Adyen's HMAC:
 * a colon-joined string of specific fields is HMAC-SHA256'd under the hex-decoded
 * HMAC key and base64-compared against `additionalData.hmacSignature`. The dev
 * hands us one item; Radon verifies and normalizes it.
 *
 * Credentials: `apiKey`/`RADON_ADYEN_API_KEY`,
 * `merchantAccount`/`RADON_ADYEN_MERCHANT_ACCOUNT`, HMAC key
 * `hmacKey`/`RADON_ADYEN_HMAC_KEY`. Live also needs `liveEndpointPrefix`.
 * Subscriptions map to Adyen tokenization, not a simple primitive → unsupported.
 */
export class AdyenProvider extends BaseProvider {
  readonly name = "adyen";
  readonly capabilities: ProviderCapabilities = {
    charge: true,
    refund: true,
    partialRefund: true,
    subscriptions: false,
    webhooks: true,
    redirect: true,
    crypto: false,
  };

  private baseUrl(): string {
    if (this.isTest) return "https://checkout-test.adyen.com/v71";
    const prefix = this.optionalCredential("liveEndpointPrefix");
    if (!prefix) {
      throw new InvalidConfigError(
        "Adyen live mode needs a `liveEndpointPrefix` option (your live checkout URL prefix).",
      );
    }
    return `https://${prefix}-checkout-live.adyenpayments.com/checkout/v71`;
  }

  private client(): HttpClient {
    return this.http(this.baseUrl(), { "X-API-Key": this.credential("apiKey") });
  }

  async charge(input: ChargeInput): Promise<ChargeResult> {
    if (!input.paymentMethod?.token) {
      throw new InvalidConfigError(
        "Adyen charge requires a `paymentMethod.token` (a serialized Adyen paymentMethod / state.data).",
      );
    }
    const res = await this.client().request<AdyenPaymentResponse>("/payments", {
      method: "POST",
      json: {
        amount: { value: input.amount.amount, currency: input.amount.currency.toUpperCase() },
        paymentMethod: parseMaybeJson(input.paymentMethod.token),
        reference: input.reference ?? input.idempotencyKey ?? `radon-${this.now().getTime()}`,
        merchantAccount: this.credential("merchantAccount"),
        returnUrl: input.returnUrl,
        shopperEmail: input.customer?.email,
        metadata: input.metadata,
      },
    });
    return this.toChargeResult(res, input.amount);
  }

  async refund(input: RefundInput): Promise<RefundResult> {
    const res = await this.client().request<{ pspReference: string; status?: string }>(
      `/payments/${input.chargeId}/refunds`,
      {
        method: "POST",
        json: {
          merchantAccount: this.credential("merchantAccount"),
          amount: input.amount
            ? { value: input.amount.amount, currency: input.amount.currency.toUpperCase() }
            : undefined,
          reference: input.reason,
        },
      },
    );
    return {
      id: res.pspReference,
      chargeId: input.chargeId,
      status: "pending", // Adyen refunds settle async; confirmed via REFUND webhook.
      amount: input.amount ?? { amount: 0, currency: "EUR" },
      provider: this.name,
      metadata: this.meta(input.metadata),
      raw: res,
      createdAt: this.now(),
    };
  }

  parseWebhook(request: WebhookRequest, secret?: string): NormalizedEvent {
    const hmacKey = secret ?? this.optionalCredential("hmacKey");
    if (!hmacKey) throw new WebhookSignatureError(this.name, "No Adyen HMAC key configured.");

    const raw = bodyToString(request.body);
    const parsed = JSON.parse(raw) as AdyenNotification;
    const item = parsed.notificationItems?.[0]?.NotificationRequestItem;
    if (!item) throw new WebhookSignatureError(this.name, "No notification item in payload.");

    const provided = item.additionalData?.hmacSignature;
    if (!provided) throw new WebhookSignatureError(this.name, "Missing hmacSignature in notification.");
    const expected = computeAdyenHmac(item, hmacKey);
    if (!safeEqual(expected, provided)) throw new WebhookSignatureError(this.name);

    return {
      type: mapAdyenEvent(item.eventCode, item.success === "true"),
      provider: this.name,
      id: item.pspReference,
      objectId: item.pspReference,
      amount: item.amount
        ? { amount: item.amount.value, currency: item.amount.currency.toUpperCase() }
        : undefined,
      providerEventType: item.eventCode,
      occurredAt: item.eventDate ? new Date(item.eventDate) : this.now(),
      raw: parsed,
    };
  }

  private toChargeResult(res: AdyenPaymentResponse, amount: ChargeInput["amount"]): ChargeResult {
    return {
      id: res.pspReference ?? res.resultCode,
      status: mapResultCode(res.resultCode),
      amount,
      provider: this.name,
      redirectUrl: res.action?.url,
      failureReason: res.refusalReason,
      metadata: {},
      raw: res,
      createdAt: this.now(),
    };
  }
}

/**
 * Adyen HMAC: build the signed payload by joining a fixed set of fields with
 * ':' (empty string for absent ones), HMAC-SHA256 with the hex-decoded key,
 * base64-encode. See https://docs.adyen.com/development-resources/webhooks/verify-hmac-signatures
 */
function computeAdyenHmac(item: AdyenNotificationItem, hmacKeyHex: string): string {
  const fields = [
    item.pspReference ?? "",
    item.originalReference ?? "",
    item.merchantAccountCode ?? "",
    item.merchantReference ?? "",
    item.amount ? String(item.amount.value) : "",
    item.amount ? item.amount.currency : "",
    item.eventCode ?? "",
    item.success ?? "",
  ];
  const escaped = fields.map((f) => f.replace(/\\/g, "\\\\").replace(/:/g, "\\:")).join(":");
  const key = Buffer.from(hmacKeyHex, "hex");
  return createHmac("sha256", key).update(escaped, "utf8").digest("base64");
}

function parseMaybeJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    // A bare stored-payment token / brand string.
    return { type: value };
  }
}

function mapResultCode(code: string | undefined): ChargeStatus {
  switch (code) {
    case "Authorised":
      return "succeeded";
    case "Received":
    case "Pending":
      return "pending";
    case "RedirectShopper":
    case "IdentifyShopper":
    case "ChallengeShopper":
    case "PresentToShopper":
      return "requires_action";
    case "Cancelled":
      return "cancelled";
    case "Refused":
    case "Error":
    default:
      return "failed";
  }
}

function mapAdyenEvent(eventCode: string, success: boolean): NormalizedEventType {
  switch (eventCode) {
    case "AUTHORISATION":
      return success ? "payment.succeeded" : "payment.failed";
    case "REFUND":
    case "REFUND_WITH_DATA":
      return "refund.issued";
    case "CHARGEBACK":
    case "NOTIFICATION_OF_CHARGEBACK":
      return "dispute.opened";
    default:
      return "unknown";
  }
}

// ── Minimal Adyen shapes. ───────────────────────────────────────────────────
interface AdyenAmount {
  value: number;
  currency: string;
}
interface AdyenPaymentResponse {
  pspReference?: string;
  resultCode: string;
  refusalReason?: string;
  action?: { url?: string };
}
interface AdyenNotificationItem {
  pspReference: string;
  originalReference?: string;
  merchantAccountCode?: string;
  merchantReference?: string;
  eventCode: string;
  eventDate?: string;
  success?: string;
  amount?: AdyenAmount;
  additionalData?: { hmacSignature?: string };
}
interface AdyenNotification {
  notificationItems?: Array<{ NotificationRequestItem: AdyenNotificationItem }>;
}
