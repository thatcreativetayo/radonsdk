import { BaseProvider } from "../src/core/base-provider.js";
import { WebhookSignatureError } from "../src/errors.js";
import { bodyToString, header, verifyHmac } from "../src/core/signature.js";
import { addressEmail, toRecipientArray } from "../src/core/types.js";
import type { ProviderCapabilities, ProviderContext } from "../src/core/provider.js";
import type {
  BatchResult,
  EmailEvent,
  EmailEventType,
  EmailMessage,
  SendResult,
  WebhookRequest,
} from "../src/core/types.js";

/**
 * A fully-working in-memory provider used across the core tests. It also serves
 * as the reference implementation of a bring-your-own provider: it implements the
 * exact public `EmailProvider` contract via `BaseProvider`, supports a native
 * batch, verifies webhooks with the shared HMAC framework, and normalizes events
 * into the canonical schema — no external API involved.
 */
/** The FakeProvider's capability set, exported so tests can derive variants. */
export const FAKE_CAPABILITIES: ProviderCapabilities = {
  send: true,
  batch: true,
  templates: false,
  attachments: true,
  webhooks: true,
  webhookSignature: true,
  tags: true,
  scheduling: true,
  cc: true,
  bcc: true,
  replyTo: true,
};

export class FakeProvider extends BaseProvider {
  readonly name = "fake";
  readonly capabilities: ProviderCapabilities = FAKE_CAPABILITIES;

  /** Records every message so tests can assert what the provider actually saw. */
  readonly sent: EmailMessage[] = [];

  override async send(message: EmailMessage): Promise<SendResult> {
    this.sent.push(message);
    // A recipient of "fail@example.com" simulates a rejected send.
    const to = toRecipientArray(message.to).map(addressEmail);
    const failed = to.includes("fail@example.com");
    if (failed) {
      return {
        provider: this.name,
        status: "queued",
        accepted: [],
        rejected: to,
        raw: { simulated: true, rejected: true },
      };
    }
    return {
      id: `msg_${this.sent.length}`,
      provider: this.name,
      status: message.sendAt ? "scheduled" : "queued",
      accepted: to,
      raw: { simulated: true },
    };
  }

  override async sendBatch(messages: EmailMessage[]): Promise<BatchResult> {
    const results: SendResult[] = [];
    for (const m of messages) results.push(await this.send(m));
    return { results, batched: true };
  }

  override parseWebhook(request: WebhookRequest, secret?: string): EmailEvent[] {
    const signingSecret = secret ?? this.webhookSecret();
    if (!signingSecret) throw new WebhookSignatureError(this.name, "No webhook secret configured.");

    const raw = bodyToString(request.body);
    const signature = header(request.headers, "x-fake-signature") ?? "";
    const ok = verifyHmac({ algorithm: "sha256", secret: signingSecret, payload: raw, signature });
    if (!ok) throw new WebhookSignatureError(this.name);

    const payload = JSON.parse(raw) as {
      id?: string;
      event: string;
      recipient?: string;
      message_id?: string;
    };
    return [
      {
        type: mapEvent(payload.event),
        provider: this.name,
        id: payload.id,
        recipient: payload.recipient,
        messageId: payload.message_id,
        providerEventType: payload.event,
        occurredAt: this.now(),
        raw: payload,
      },
    ];
  }
}

function mapEvent(event: string): EmailEventType {
  switch (event) {
    case "delivered":
      return "delivered";
    case "bounced":
      return "bounced";
    case "complained":
      return "complained";
    case "unsubscribed":
      return "unsubscribed";
    default:
      return "unknown";
  }
}

/** Build a ProviderContext for constructing an adapter directly in a test. */
export function testContext(options: Record<string, unknown> = {}): ProviderContext {
  return {
    options,
    defaultFrom: "Acme <hello@acme.com>",
    fetch: globalThis.fetch,
    now: () => new Date("2026-01-01T00:00:00Z"),
  };
}
