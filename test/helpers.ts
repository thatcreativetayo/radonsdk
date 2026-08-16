import { BaseProvider } from "../src/core/base-provider.js";
import { WebhookSignatureError } from "../src/errors.js";
import { bodyToString, header, verifyHmac } from "../src/core/signature.js";
import type {
  CancelSubscriptionOptions,
  ProviderCapabilities,
  ProviderContext,
} from "../src/core/provider.js";
import type {
  ChargeInput,
  ChargeResult,
  NormalizedEvent,
  NormalizedEventType,
  RefundInput,
  RefundResult,
  SubscriptionInput,
  SubscriptionResult,
  WebhookRequest,
} from "../src/core/types.js";

/**
 * A fully-working in-memory provider used across the core tests. It also serves
 * as the reference implementation of a bring-your-own provider: it implements
 * the exact public `PaymentProvider` contract via `BaseProvider`, verifies
 * webhooks with the shared HMAC framework, and normalizes events into the
 * canonical schema — no external API involved.
 */
export class FakeProvider extends BaseProvider {
  readonly name = "fake";
  readonly capabilities: ProviderCapabilities = {
    charge: true,
    refund: true,
    partialRefund: true,
    subscriptions: true,
    webhooks: true,
    redirect: false,
    crypto: false,
  };

  /** Records every charge so tests can assert what the provider actually saw. */
  readonly charges: ChargeInput[] = [];

  override async charge(input: ChargeInput): Promise<ChargeResult> {
    this.charges.push(input);
    // A token of "fail" simulates a declined charge.
    const declined = input.paymentMethod?.token === "fail";
    return {
      id: `ch_${this.charges.length}`,
      status: declined ? "failed" : "succeeded",
      amount: input.amount,
      provider: this.name,
      failureReason: declined ? "card_declined" : undefined,
      metadata: this.meta(input.metadata),
      raw: { simulated: true },
      createdAt: this.now(),
    };
  }

  override async refund(input: RefundInput): Promise<RefundResult> {
    return {
      id: `rf_${input.chargeId}`,
      chargeId: input.chargeId,
      status: "succeeded",
      amount: input.amount ?? { amount: 0, currency: "USD" },
      provider: this.name,
      metadata: this.meta(input.metadata),
      raw: { simulated: true },
      createdAt: this.now(),
    };
  }

  override async createSubscription(input: SubscriptionInput): Promise<SubscriptionResult> {
    return {
      id: "sub_1",
      status: "active",
      provider: this.name,
      customer: input.customer,
      metadata: this.meta(input.metadata),
      raw: { simulated: true },
      createdAt: this.now(),
    };
  }

  override async cancelSubscription(_id: string, _options?: CancelSubscriptionOptions): Promise<void> {
    // no-op for the fake
  }

  parseWebhook(request: WebhookRequest, secret?: string): NormalizedEvent {
    const signingSecret = secret ?? this.webhookSecret();
    if (!signingSecret) throw new WebhookSignatureError(this.name, "No webhook secret configured.");

    const raw = bodyToString(request.body);
    const signature = header(request.headers, "x-fake-signature") ?? "";
    const ok = verifyHmac({ algorithm: "sha256", secret: signingSecret, payload: raw, signature });
    if (!ok) throw new WebhookSignatureError(this.name);

    const payload = JSON.parse(raw) as {
      id: string;
      event: string;
      amount?: number;
      currency?: string;
      object_id?: string;
    };

    return {
      type: mapEvent(payload.event),
      provider: this.name,
      id: payload.id,
      objectId: payload.object_id,
      amount:
        payload.amount !== undefined && payload.currency
          ? { amount: payload.amount, currency: payload.currency }
          : undefined,
      providerEventType: payload.event,
      occurredAt: this.now(),
      raw: payload,
    };
  }
}

function mapEvent(event: string): NormalizedEventType {
  switch (event) {
    case "charge.success":
      return "payment.succeeded";
    case "charge.failed":
      return "payment.failed";
    case "refund.processed":
      return "refund.issued";
    case "dispute.created":
      return "dispute.opened";
    default:
      return "unknown";
  }
}

/** Build a ProviderContext for constructing an adapter directly in a test. */
export function testContext(options: Record<string, unknown> = {}): ProviderContext {
  return {
    mode: "test",
    options,
    fetch: globalThis.fetch,
    now: () => new Date("2026-01-01T00:00:00Z"),
  };
}
