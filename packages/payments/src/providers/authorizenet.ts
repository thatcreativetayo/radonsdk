import { BaseProvider } from "../core/base-provider.js";
import { HttpClient } from "../core/http.js";
import { formatMinorUnits } from "../core/money.js";
import { InvalidConfigError, ProviderApiError, WebhookSignatureError } from "../errors.js";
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
 * Authorize.Net adapter — https://developer.authorize.net/api/reference/
 *
 * Uses the JSON transaction API (`createTransactionRequest`). Charges use an
 * Accept.js `opaqueData` nonce as `paymentMethod.token` (Radon never handles raw
 * PANs). Amounts are decimal strings in major units.
 *
 * Refunds require the original card's last four digits — Authorize.Net's API
 * mandates it — so pass them via `providerOptions.cardLast4` (an unavoidable
 * provider quirk, documented rather than hidden).
 *
 * Webhooks are signed with `X-ANET-Signature: sha512=<HEX>`, an HMAC-SHA512 of
 * the raw body under the hex-decoded Signature Key.
 *
 * Credentials: `apiLoginId`/`RADON_AUTHORIZENET_API_LOGIN_ID`,
 * `transactionKey`/`RADON_AUTHORIZENET_TRANSACTION_KEY`, signature key
 * `signatureKey`/`RADON_AUTHORIZENET_SIGNATURE_KEY`.
 */
export class AuthorizeNetProvider extends BaseProvider {
  readonly name = "authorizenet";
  readonly capabilities: ProviderCapabilities = {
    charge: true,
    refund: true,
    partialRefund: true,
    subscriptions: false,
    webhooks: true,
    redirect: false,
    crypto: false,
  };

  private endpoint(): string {
    return this.isTest
      ? "https://apitest.authorize.net/xml/v1/request.api"
      : "https://api.authorize.net/xml/v1/request.api";
  }

  private client(): HttpClient {
    return this.http(this.endpoint());
  }

  private auth(): { name: string; transactionKey: string } {
    return { name: this.credential("apiLoginId"), transactionKey: this.credential("transactionKey") };
  }

  async charge(input: ChargeInput): Promise<ChargeResult> {
    if (!input.paymentMethod?.token) {
      throw new InvalidConfigError("Authorize.Net charge requires a `paymentMethod.token` (an Accept.js nonce).");
    }
    const res = await this.request<AnetTransactionResponse>({
      createTransactionRequest: {
        merchantAuthentication: this.auth(),
        transactionRequest: {
          transactionType: "authCaptureTransaction",
          amount: formatMinorUnits(input.amount.amount, input.amount.currency),
          payment: {
            opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: input.paymentMethod.token },
          },
          order: input.reference ? { invoiceNumber: input.reference.slice(0, 20), description: input.description } : undefined,
          customer: input.customer?.email ? { email: input.customer.email } : undefined,
        },
      },
    });
    return this.toChargeResult(res, input.amount);
  }

  async refund(input: RefundInput): Promise<RefundResult> {
    const cardLast4 = (input.providerOptions?.["cardLast4"] ?? input.metadata?.["cardLast4"]) as string | undefined;
    if (!cardLast4) {
      throw new InvalidConfigError(
        "Authorize.Net refunds require the original card's last 4 digits via `providerOptions.cardLast4`.",
      );
    }
    const res = await this.request<AnetTransactionResponse>({
      createTransactionRequest: {
        merchantAuthentication: this.auth(),
        transactionRequest: {
          transactionType: "refundTransaction",
          amount: input.amount ? formatMinorUnits(input.amount.amount, input.amount.currency) : undefined,
          payment: { creditCard: { cardNumber: cardLast4, expirationDate: "XXXX" } },
          refTransId: input.chargeId,
        },
      },
    });
    const tx = res.transactionResponse;
    return {
      id: tx?.transId ?? "",
      chargeId: input.chargeId,
      status: tx?.responseCode === "1" ? "succeeded" : "failed",
      amount: input.amount ?? { amount: 0, currency: "USD" },
      provider: this.name,
      metadata: this.meta(input.metadata),
      raw: res,
      createdAt: this.now(),
    };
  }

  parseWebhook(request: WebhookRequest, secret?: string): NormalizedEvent {
    const signatureKey = secret ?? this.optionalCredential("signatureKey");
    if (!signatureKey) throw new WebhookSignatureError(this.name, "No signature key configured.");

    const raw = bodyToString(request.body);
    const provided = header(request.headers, "x-anet-signature");
    if (!provided) throw new WebhookSignatureError(this.name, "Missing X-ANET-Signature header.");
    const providedHex = provided.replace(/^sha512=/i, "").toLowerCase();
    const expected = hmac("sha512", Buffer.from(signatureKey, "hex"), raw);
    if (!safeEqual(expected, providedHex)) throw new WebhookSignatureError(this.name);

    const event = JSON.parse(raw) as AnetWebhook;
    const payload = event.payload ?? {};
    return {
      type: mapAnetEvent(event.eventType),
      provider: this.name,
      id: event.notificationId ?? "",
      objectId: payload.id,
      amount: typeof payload.amount === "number" ? { amount: Math.round(payload.amount * 100), currency: "USD" } : undefined,
      providerEventType: event.eventType,
      occurredAt: event.eventDate ? new Date(event.eventDate) : this.now(),
      raw: event,
    };
  }

  private async request<T>(body: unknown): Promise<T> {
    // Authorize.Net returns JSON with a leading BOM and text/plain content-type,
    // so its own error envelope must be checked explicitly.
    const res = await this.client().request<T & { messages?: AnetMessages }>("", { method: "POST", json: body });
    const messages = (res as { messages?: AnetMessages }).messages;
    if (messages?.resultCode === "Error") {
      const first = messages.message?.[0];
      throw new ProviderApiError(this.name, first?.text ?? "Authorize.Net error", { providerCode: first?.code, raw: res });
    }
    return res;
  }

  private toChargeResult(res: AnetTransactionResponse, amount: ChargeInput["amount"]): ChargeResult {
    const tx = res.transactionResponse;
    return {
      id: tx?.transId ?? "",
      status: mapAnetResponseCode(tx?.responseCode),
      amount,
      provider: this.name,
      failureReason: tx?.errors?.[0]?.errorText,
      metadata: {},
      raw: res,
      createdAt: this.now(),
    };
  }
}

function mapAnetResponseCode(code: string | undefined): ChargeStatus {
  switch (code) {
    case "1":
      return "succeeded";
    case "4":
      return "pending"; // held for review
    case "2":
    case "3":
    default:
      return "failed";
  }
}

function mapAnetEvent(type: string): NormalizedEventType {
  switch (type) {
    case "net.authorize.payment.authcapture.created":
    case "net.authorize.payment.capture.created":
    case "net.authorize.payment.priorAuthCapture.created":
      return "payment.succeeded";
    case "net.authorize.payment.refund.created":
      return "refund.issued";
    case "net.authorize.payment.void.created":
      return "payment.failed";
    default:
      return "unknown";
  }
}

// ── Minimal Authorize.Net shapes. ───────────────────────────────────────────
interface AnetMessages {
  resultCode?: string;
  message?: Array<{ code?: string; text?: string }>;
}
interface AnetTransactionResponse {
  transactionResponse?: {
    responseCode?: string;
    transId?: string;
    errors?: Array<{ errorCode?: string; errorText?: string }>;
  };
  messages?: AnetMessages;
}
interface AnetWebhook {
  notificationId?: string;
  eventType: string;
  eventDate?: string;
  payload?: { id?: string; amount?: number };
}
