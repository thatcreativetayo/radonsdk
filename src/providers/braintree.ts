import { createHash, createHmac } from "node:crypto";
import { BaseProvider } from "../core/base-provider.js";
import { HttpClient } from "../core/http.js";
import { basicAuth } from "../core/http.js";
import { formatMinorUnits, toMinorUnits } from "../core/money.js";
import { ProviderApiError, WebhookSignatureError } from "../errors.js";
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

const BT_VERSION = "2019-01-01";

/**
 * Braintree adapter — https://graphql.braintreepayments.com/
 *
 * Uses Braintree's GraphQL API for charges and refunds (basic-auth with the
 * public/private key pair). A `paymentMethod.token` here is a Braintree payment
 * method id or a client-generated nonce. Amounts are decimal strings in major
 * units.
 *
 * Webhooks are Braintree's signed form post: `bt_signature` is a set of
 * `publicKey|hexHmac` pairs and `bt_payload` is base64 XML. We verify the pair
 * matching our public key with `HMAC-SHA1(SHA1(privateKey), payload)` — the
 * scheme Braintree's SDKs use — then extract the event `kind` / subject id from
 * the decoded XML (best-effort field extraction; the full XML is in `raw`).
 *
 * Credentials: `merchantId`/`RADON_BRAINTREE_MERCHANT_ID`,
 * `publicKey`/`RADON_BRAINTREE_PUBLIC_KEY`, `privateKey`/`RADON_BRAINTREE_PRIVATE_KEY`.
 */
export class BraintreeProvider extends BaseProvider {
  readonly name = "braintree";
  readonly capabilities: ProviderCapabilities = {
    charge: true,
    refund: true,
    partialRefund: true,
    subscriptions: false,
    webhooks: true,
    redirect: false,
    crypto: false,
  };

  private baseUrl(): string {
    return this.isTest
      ? "https://payments.sandbox.braintree-api.com/graphql"
      : "https://payments.braintree-api.com/graphql";
  }

  private client(): HttpClient {
    return this.http(this.baseUrl(), {
      Authorization: basicAuth(this.credential("publicKey"), this.credential("privateKey")),
      "Braintree-Version": BT_VERSION,
    });
  }

  private async graphql<T>(query: string, variables: unknown): Promise<T> {
    const res = await this.client().request<{ data?: T; errors?: Array<{ message: string }> }>("", {
      method: "POST",
      json: { query, variables },
    });
    if (res.errors?.length) {
      throw new ProviderApiError(this.name, res.errors.map((e) => e.message).join("; "), { raw: res.errors });
    }
    return res.data as T;
  }

  async charge(input: ChargeInput): Promise<ChargeResult> {
    if (!input.paymentMethod?.token) {
      throw new ProviderApiError(this.name, "Braintree charge requires a `paymentMethod.token` (nonce or id).", {
        code: "invalid_config",
      });
    }
    const query = `mutation Charge($input: ChargePaymentMethodInput!) {
      chargePaymentMethod(input: $input) {
        transaction { id status amount { value currencyIsoCode } }
      }
    }`;
    const data = await this.graphql<{
      chargePaymentMethod: { transaction: BraintreeTransaction };
    }>(query, {
      input: {
        paymentMethodId: input.paymentMethod.token,
        transaction: {
          amount: formatMinorUnits(input.amount.amount, input.amount.currency),
          orderId: input.reference,
        },
      },
    });
    return this.toChargeResult(data.chargePaymentMethod.transaction, input.amount.currency);
  }

  async refund(input: RefundInput): Promise<RefundResult> {
    const query = `mutation Refund($input: RefundTransactionInput!) {
      refundTransaction(input: $input) {
        refund { id status amount { value currencyIsoCode } }
      }
    }`;
    const data = await this.graphql<{
      refundTransaction: { refund: BraintreeTransaction };
    }>(query, {
      input: {
        transactionId: input.chargeId,
        refund: input.amount ? { amount: formatMinorUnits(input.amount.amount, input.amount.currency) } : {},
      },
    });
    const refund = data.refundTransaction.refund;
    return {
      id: refund.id,
      chargeId: input.chargeId,
      status: mapBraintreeRefundStatus(refund.status),
      amount:
        input.amount ??
        (refund.amount
          ? {
              amount: toMinorUnits(parseFloat(refund.amount.value), refund.amount.currencyIsoCode),
              currency: refund.amount.currencyIsoCode.toUpperCase(),
            }
          : { amount: 0, currency: "USD" }),
      provider: this.name,
      metadata: this.meta(input.metadata),
      raw: refund,
      createdAt: this.now(),
    };
  }

  parseWebhook(request: WebhookRequest, _secret?: string): NormalizedEvent {
    const publicKey = this.credential("publicKey");
    const privateKey = this.credential("privateKey");

    const raw = bodyToString(request.body);
    const form = new URLSearchParams(raw);
    const btSignature = form.get("bt_signature");
    const btPayload = form.get("bt_payload");
    if (!btSignature || !btPayload) {
      throw new WebhookSignatureError(this.name, "Missing bt_signature / bt_payload.");
    }

    // Find the signature pair matching our public key, then verify the HMAC.
    const pair = btSignature.split("&").map((p) => p.split("|")).find(([pk]) => pk === publicKey);
    if (!pair || !pair[1]) throw new WebhookSignatureError(this.name, "No signature pair for this public key.");
    const hmacKey = createHash("sha1").update(privateKey).digest();
    const expected = createHmac("sha1", hmacKey).update(btPayload).digest("hex");
    if (!safeEqual(expected, pair[1])) throw new WebhookSignatureError(this.name);

    const xml = Buffer.from(btPayload, "base64").toString("utf8");
    const kind = matchTag(xml, "kind") ?? "unknown";
    const subjectId = matchTag(xml, "id");
    return {
      type: mapBraintreeKind(kind),
      provider: this.name,
      id: `${kind}:${subjectId ?? ""}`,
      objectId: subjectId,
      providerEventType: kind,
      occurredAt: this.now(),
      raw: { kind, xml },
    };
  }

  private toChargeResult(tx: BraintreeTransaction, currency: string): ChargeResult {
    return {
      id: tx.id,
      status: mapBraintreeStatus(tx.status),
      amount: tx.amount
        ? {
            amount: toMinorUnits(parseFloat(tx.amount.value), tx.amount.currencyIsoCode),
            currency: tx.amount.currencyIsoCode.toUpperCase(),
          }
        : { amount: 0, currency: currency.toUpperCase() },
      provider: this.name,
      failureReason: mapBraintreeStatus(tx.status) === "failed" ? tx.status : undefined,
      metadata: {},
      raw: tx,
      createdAt: this.now(),
    };
  }
}

function mapBraintreeStatus(status: string): ChargeStatus {
  switch (status) {
    case "AUTHORIZED":
    case "SUBMITTED_FOR_SETTLEMENT":
    case "SETTLING":
    case "SETTLED":
    case "SETTLEMENT_CONFIRMED":
      return "succeeded";
    case "PROCESSOR_DECLINED":
    case "GATEWAY_REJECTED":
    case "FAILED":
    case "AUTHORIZATION_EXPIRED":
      return "failed";
    case "VOIDED":
      return "cancelled";
    default:
      return "pending";
  }
}

function mapBraintreeRefundStatus(status: string): RefundResult["status"] {
  switch (status) {
    case "SETTLED":
    case "SETTLING":
    case "SUBMITTED_FOR_SETTLEMENT":
      return "succeeded";
    case "FAILED":
    case "PROCESSOR_DECLINED":
    case "GATEWAY_REJECTED":
      return "failed";
    default:
      return "pending";
  }
}

function mapBraintreeKind(kind: string): NormalizedEventType {
  if (kind.startsWith("transaction_settled") || kind === "transaction_settlement_confirmed") {
    return "payment.succeeded";
  }
  if (kind.includes("disbursement")) return "payment.succeeded";
  switch (kind) {
    case "transaction_disbursed":
      return "payment.succeeded";
    case "subscription_charged_successfully":
      return "invoice.paid";
    case "subscription_charged_unsuccessfully":
      return "payment.failed";
    case "subscription_canceled":
    case "subscription_expired":
      return "subscription.cancelled";
    case "dispute_opened":
      return "dispute.opened";
    default:
      return "unknown";
  }
}

/** Minimal XML tag extraction (best-effort) — the full XML is preserved in raw. */
function matchTag(xml: string, tag: string): string | undefined {
  const m = xml.match(new RegExp(`<${tag}[^>]*>([^<]*)</${tag}>`));
  return m?.[1]?.trim();
}

// ── Minimal Braintree shapes. ───────────────────────────────────────────────
interface BraintreeTransaction {
  id: string;
  status: string;
  amount?: { value: string; currencyIsoCode: string };
}
