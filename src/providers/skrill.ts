import { createHash } from "node:crypto";
import { BaseProvider } from "../core/base-provider.js";
import { formatMinorUnits, toMinorUnits } from "../core/money.js";
import { InvalidConfigError, NetworkError, ProviderApiError, WebhookSignatureError } from "../errors.js";
import { bodyToString, safeEqual } from "../core/signature.js";
import type { ProviderCapabilities } from "../core/provider.js";
import type {
  ChargeInput,
  ChargeResult,
  NormalizedEvent,
  NormalizedEventType,
  RefundInput,
  RefundResult,
  WebhookRequest,
} from "../core/types.js";

/**
 * Skrill adapter (Quick Checkout) — https://www.skrill.com/en/business/integration/
 *
 * `charge()` prepares a Quick Checkout session (`prepare_only=1`) and returns
 * `requires_action` + the `https://pay.skrill.com?sid=…` redirect URL. Amounts
 * are decimal strings in major units. Status webhooks are verified with Skrill's
 * MD5 `md5sig` scheme (not HMAC — Skrill's own construction). Refunds use the
 * two-step Merchant Query Interface (prepare → refund).
 *
 * Credentials: `merchantEmail`/`RADON_SKRILL_MERCHANT_EMAIL`,
 * `apiPassword`/`RADON_SKRILL_API_PASSWORD` (the MQI/API password),
 * `secretWord`/`RADON_SKRILL_SECRET_WORD` (optional).
 */
export class SkrillProvider extends BaseProvider {
  readonly name = "skrill";
  readonly capabilities: ProviderCapabilities = {
    charge: true,
    refund: true,
    partialRefund: true,
    subscriptions: false,
    webhooks: true,
    redirect: true,
    crypto: false,
  };

  private static readonly PAY_URL = "https://pay.skrill.com";
  private static readonly MQI_URL = "https://www.skrill.com/app/refund.pl";

  async charge(input: ChargeInput): Promise<ChargeResult> {
    if (!input.returnUrl) {
      throw new InvalidConfigError("Skrill charge requires a `returnUrl` (its flow is redirect-based).");
    }
    const transactionId = input.reference ?? input.idempotencyKey ?? `radon-${this.now().getTime()}`;
    const form = new URLSearchParams({
      pay_to_email: this.credential("merchantEmail"),
      recipient_description: input.description ?? "Payment",
      transaction_id: transactionId,
      return_url: input.returnUrl,
      status_url: (input.providerOptions?.["statusUrl"] as string) ?? input.returnUrl,
      amount: formatMinorUnits(input.amount.amount, input.amount.currency),
      currency: input.amount.currency.toUpperCase(),
      prepare_only: "1",
    });
    if (input.customer?.email) form.set("pay_from_email", input.customer.email);

    // The prepare_only response body is the plain-text SID.
    const sid = (await this.postText(SkrillProvider.PAY_URL, form)).trim();
    if (!/^[a-f0-9]+$/i.test(sid)) {
      throw new ProviderApiError(this.name, `Unexpected Skrill prepare response: ${sid.slice(0, 200)}`, { raw: sid });
    }
    return {
      id: transactionId,
      status: "requires_action",
      amount: input.amount,
      provider: this.name,
      redirectUrl: `${SkrillProvider.PAY_URL}?sid=${sid}`,
      metadata: { sid, ...(input.metadata ?? {}) },
      raw: { sid },
      createdAt: this.now(),
    };
  }

  async refund(input: RefundInput): Promise<RefundResult> {
    const email = this.credential("merchantEmail");
    const password = md5(this.credential("apiPassword"));

    // Step 1 — prepare: obtain an sid for the refund.
    const prepare = new URLSearchParams({
      action: "prepare",
      email,
      password,
      transaction_id: input.chargeId,
    });
    if (input.amount) prepare.set("amount", formatMinorUnits(input.amount.amount, input.amount.currency));
    const prepareXml = await this.postText(SkrillProvider.MQI_URL, prepare);
    const sid = matchXml(prepareXml, "sid");
    if (!sid) throw new ProviderApiError(this.name, `Skrill refund prepare failed: ${prepareXml.slice(0, 200)}`, { raw: prepareXml });

    // Step 2 — refund: execute with the sid.
    const refundXml = await this.postText(
      SkrillProvider.MQI_URL,
      new URLSearchParams({ action: "refund", sid }),
    );
    const status = matchXml(refundXml, "status");
    return {
      id: matchXml(refundXml, "mb_transaction_id") ?? sid,
      chargeId: input.chargeId,
      status: status === "2" ? "succeeded" : status === "0" ? "pending" : "failed",
      amount: input.amount ?? { amount: 0, currency: "EUR" },
      provider: this.name,
      metadata: this.meta(input.metadata),
      raw: refundXml,
      createdAt: this.now(),
    };
  }

  parseWebhook(request: WebhookRequest, _secret?: string): NormalizedEvent {
    const raw = bodyToString(request.body);
    const form = new URLSearchParams(raw);

    const merchantId = form.get("merchant_id") ?? "";
    const transactionId = form.get("transaction_id") ?? "";
    const mbAmount = form.get("mb_amount") ?? "";
    const mbCurrency = form.get("mb_currency") ?? "";
    const status = form.get("status") ?? "";
    const provided = (form.get("md5sig") ?? "").toUpperCase();

    // md5sig = UPPER(MD5( merchant_id + transaction_id + UPPER(MD5(apiPassword)) + mb_amount + mb_currency + status ))
    const secretDigest = md5(this.credential("apiPassword")).toUpperCase();
    const expected = md5(
      merchantId + transactionId + secretDigest + mbAmount + mbCurrency + status,
    ).toUpperCase();
    if (!provided || !safeEqual(expected, provided)) throw new WebhookSignatureError(this.name);

    return {
      type: mapSkrillStatus(status),
      provider: this.name,
      id: form.get("mb_transaction_id") ?? transactionId,
      objectId: transactionId,
      amount: mbAmount && mbCurrency ? { amount: toMinorUnits(parseFloat(mbAmount), mbCurrency), currency: mbCurrency.toUpperCase() } : undefined,
      providerEventType: `status.${status}`,
      occurredAt: this.now(),
      raw: Object.fromEntries(form),
    };
  }

  private async postText(url: string, form: URLSearchParams): Promise<string> {
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: form.toString(),
      });
    } catch (err) {
      throw new NetworkError(this.name, err);
    }
    const text = await res.text().catch(() => "");
    if (!res.ok) {
      throw new ProviderApiError(this.name, `HTTP ${res.status}: ${text.slice(0, 200)}`, { status: res.status, raw: text });
    }
    return text;
  }
}

function md5(value: string): string {
  return createHash("md5").update(value, "utf8").digest("hex");
}

function matchXml(xml: string, tag: string): string | undefined {
  return xml.match(new RegExp(`<${tag}>([^<]*)</${tag}>`))?.[1]?.trim();
}

function mapSkrillStatus(status: string): NormalizedEventType {
  switch (status) {
    case "2":
      return "payment.succeeded";
    case "-2":
    case "-1":
      return "payment.failed";
    case "-3":
      return "dispute.opened"; // chargeback
    default:
      return "unknown"; // 0 = pending
  }
}
