import { BaseProvider } from "../core/base-provider.js";
import { HttpClient } from "../core/http.js";
import { formatMinorUnits, toMinorUnits } from "../core/money.js";
import { InvalidConfigError, WebhookSignatureError } from "../errors.js";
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
 * Flutterwave adapter (v3) — https://developer.flutterwave.com/reference
 *
 * Africa-first (NGN, GHS, KES, UGX, TZS, ZAR, USD, …). Unlike Paystack,
 * Flutterwave amounts are **major units** (e.g. `1000` = ₦1000, not kobo), so we
 * convert Radon's minor units with {@link formatMinorUnits} on the way out and
 * {@link toMinorUnits} on the way back. Charges are redirect-based via the
 * Standard flow (`/payments` → hosted `link`); confirm with `retrieveCharge`.
 *
 * Webhooks are verified by comparing the `verif-hash` header to the secret hash
 * configured in the dashboard (Flutterwave's scheme — an equality check, not an
 * HMAC).
 *
 * Credentials: `secretKey`/`RADON_FLUTTERWAVE_SECRET_KEY`, webhook secret hash
 * `secretHash`/`RADON_FLUTTERWAVE_SECRET_HASH`.
 */
export class FlutterwaveProvider extends BaseProvider {
  readonly name = "flutterwave";
  readonly capabilities: ProviderCapabilities = {
    charge: true,
    refund: true,
    partialRefund: true,
    subscriptions: false,
    webhooks: true,
    redirect: true,
    crypto: false,
    currencies: ["NGN", "GHS", "KES", "UGX", "TZS", "ZAR", "USD", "EUR", "GBP"],
  };

  private client(): HttpClient {
    return this.http("https://api.flutterwave.com/v3", {
      Authorization: `Bearer ${this.credential("secretKey")}`,
    });
  }

  async charge(input: ChargeInput): Promise<ChargeResult> {
    if (!input.customer?.email) throw new InvalidConfigError("Flutterwave charge requires `customer.email`.");
    const txRef = input.reference ?? input.idempotencyKey ?? `radon-${this.now().getTime()}`;
    const res = await this.client().request<FlwResponse<{ link: string }>>("/payments", {
      method: "POST",
      json: {
        tx_ref: txRef,
        amount: formatMinorUnits(input.amount.amount, input.amount.currency), // major units
        currency: input.amount.currency.toUpperCase(),
        redirect_url: input.returnUrl,
        customer: { email: input.customer.email, name: input.customer.name, phonenumber: input.customer.phone },
        meta: input.metadata,
      },
    });
    return {
      id: txRef,
      status: "requires_action",
      amount: input.amount,
      provider: this.name,
      redirectUrl: res.data.link,
      metadata: this.meta(input.metadata),
      raw: res,
      createdAt: this.now(),
    };
  }

  override async retrieveCharge(idOrRef: string): Promise<ChargeResult> {
    // Accept either a numeric transaction id or a tx_ref.
    const res = /^\d+$/.test(idOrRef)
      ? await this.client().request<FlwResponse<FlwTxn>>(`/transactions/${idOrRef}/verify`)
      : await this.client().request<FlwResponse<FlwTxn>>(`/transactions/verify_by_reference`, {
          query: { tx_ref: idOrRef },
        });
    const t = res.data;
    return {
      id: String(t.id ?? idOrRef),
      status: mapFlwStatus(t.status),
      amount: { amount: toMinorUnits(t.amount, t.currency ?? "NGN"), currency: (t.currency ?? "NGN").toUpperCase() },
      provider: this.name,
      failureReason: t.processor_response,
      metadata: (t.meta as Record<string, unknown>) ?? {},
      raw: res,
      createdAt: t.created_at ? new Date(t.created_at) : this.now(),
    };
  }

  async refund(input: RefundInput): Promise<RefundResult> {
    const res = await this.client().request<FlwResponse<{ id: number; status: string }>>(
      `/transactions/${input.chargeId}/refund`,
      {
        method: "POST",
        json: input.amount ? { amount: Number(formatMinorUnits(input.amount.amount, input.amount.currency)) } : {},
      },
    );
    return {
      id: String(res.data.id),
      chargeId: input.chargeId,
      status: res.data.status === "completed" ? "succeeded" : "pending",
      amount: input.amount ?? { amount: 0, currency: "NGN" },
      provider: this.name,
      metadata: this.meta(input.metadata),
      raw: res,
      createdAt: this.now(),
    };
  }

  parseWebhook(request: WebhookRequest, secret?: string): NormalizedEvent {
    const secretHash = secret ?? this.optionalCredential("secretHash");
    if (!secretHash) throw new WebhookSignatureError(this.name, "No secret hash configured.");
    const provided = header(request.headers, "verif-hash");
    if (!provided || !safeEqual(secretHash, provided)) throw new WebhookSignatureError(this.name);

    const raw = bodyToString(request.body);
    const event = JSON.parse(raw) as FlwEvent;
    const data = event.data ?? {};
    return {
      type: mapFlwEvent(event.event, data.status),
      provider: this.name,
      id: String(data.id ?? data.tx_ref ?? ""),
      objectId: data.tx_ref ?? (data.id != null ? String(data.id) : undefined),
      amount: typeof data.amount === "number" ? { amount: toMinorUnits(data.amount, data.currency ?? "NGN"), currency: (data.currency ?? "NGN").toUpperCase() } : undefined,
      providerEventType: event.event ?? "unknown",
      occurredAt: this.now(),
      raw: event,
    };
  }
}

function mapFlwStatus(status: string | undefined): ChargeStatus {
  switch ((status ?? "").toLowerCase()) {
    case "successful":
    case "success":
      return "succeeded";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    default:
      return "pending";
  }
}

function mapFlwEvent(event: string | undefined, status: string | undefined): NormalizedEventType {
  if (event === "charge.completed") {
    return (status ?? "").toLowerCase() === "successful" ? "payment.succeeded" : "payment.failed";
  }
  if (event === "transfer.completed") return "payment.succeeded";
  if (event?.includes("refund")) return "refund.issued";
  return "unknown";
}

// ── Minimal Flutterwave shapes. ─────────────────────────────────────────────
interface FlwResponse<T> {
  status: string;
  message: string;
  data: T;
}
interface FlwTxn {
  id?: number;
  status?: string;
  amount: number;
  currency?: string;
  processor_response?: string;
  created_at?: string;
  meta?: unknown;
}
interface FlwEvent {
  event?: string;
  data?: { id?: number; tx_ref?: string; status?: string; amount?: number; currency?: string };
}
