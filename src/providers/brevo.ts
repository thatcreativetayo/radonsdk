import { BaseProvider } from "../core/base-provider.js";
import { HttpClient } from "../core/http.js";
import { bodyToString } from "../core/signature.js";
import { addressEmail, addressName, attachmentBase64, toRecipientArray } from "../core/types.js";
import type { ProviderCapabilities } from "../core/provider.js";
import type {
  Address,
  EmailEvent,
  EmailEventType,
  EmailMessage,
  SendResult,
  WebhookRequest,
} from "../core/types.js";

/**
 * Brevo adapter (formerly Sendinblue) — https://developers.brevo.com
 *
 * Uses the Brevo transactional email HTTP API via `fetch` (no SDK). Supports
 * attachments, tags, scheduling, and native templates (`templateId` + `params`)
 * via the escape hatch. Brevo delivery webhooks are **unsigned** — normalized
 * from the `event` field; secure the endpoint yourself.
 *
 * Credentials: `apiKey` / `RADON_BREVO_API_KEY`.
 */
export class BrevoProvider extends BaseProvider {
  readonly name = "brevo";
  readonly capabilities: ProviderCapabilities = {
    send: true,
    batch: false, // messageVersions are per-variation, not distinct messages → sequential
    templates: true,
    attachments: true,
    webhooks: true,
    webhookSignature: false,
    tags: true,
    scheduling: true,
    cc: true,
    bcc: true,
    replyTo: true,
  };

  private client(): HttpClient {
    return this.http("https://api.brevo.com", {
      "api-key": this.credential("apiKey"),
      Accept: "application/json",
    });
  }

  async send(message: EmailMessage): Promise<SendResult> {
    const res = await this.client().request<{ messageId?: string; messageIds?: string[] }>(
      "/v3/smtp/email",
      { method: "POST", json: this.toPayload(message) },
    );
    return {
      id: res.messageId ?? res.messageIds?.[0],
      provider: this.name,
      status: message.sendAt ? "scheduled" : "queued",
      accepted: toRecipientArray(message.to).map(addressEmail),
      raw: res,
    };
  }

  override native(): HttpClient {
    return this.client();
  }

  override parseWebhook(request: WebhookRequest): EmailEvent[] {
    const raw = bodyToString(request.body);
    const e = JSON.parse(raw) as BrevoEvent;
    return [
      {
        type: mapBrevoEvent(e.event),
        provider: this.name,
        id: e["message-id"] ?? undefined,
        recipient: e.email,
        messageId: e["message-id"],
        url: e.link,
        bounce:
          e.event === "hard_bounce" || e.event === "soft_bounce"
            ? { type: e.event === "soft_bounce" ? "soft" : "hard", reason: e.reason }
            : undefined,
        tags: e.tags,
        providerEventType: e.event ?? "",
        occurredAt: e.ts ? new Date(e.ts * 1000) : this.now(),
        raw: e,
      },
    ];
  }

  private toPayload(message: EmailMessage): Record<string, unknown> {
    const payload: Record<string, unknown> = {
      sender: addr(this.resolveFrom(message)),
      to: toRecipientArray(message.to).map(addr),
      subject: message.subject,
      htmlContent: message.html,
      textContent: message.text,
    };
    const cc = toRecipientArray(message.cc).map(addr);
    const bcc = toRecipientArray(message.bcc).map(addr);
    if (cc.length) payload["cc"] = cc;
    if (bcc.length) payload["bcc"] = bcc;
    if (message.replyTo) payload["replyTo"] = addr(message.replyTo);
    if (message.tags?.length) payload["tags"] = message.tags;
    if (message.headers) payload["headers"] = message.headers;
    if (message.sendAt) payload["scheduledAt"] = message.sendAt.toISOString();
    if (message.attachments?.length) {
      payload["attachment"] = message.attachments.map((a) => ({
        name: a.filename,
        content: attachmentBase64(a.content),
      }));
    }
    return { ...payload, ...(message.providerOptions ?? {}) };
  }
}

/** Brevo wants `{ email, name? }`. */
function addr(address: Address): { email: string; name?: string } {
  const name = addressName(address);
  return name ? { email: addressEmail(address), name } : { email: addressEmail(address) };
}

function mapBrevoEvent(event: string | undefined): EmailEventType {
  switch (event) {
    case "delivered":
      return "delivered";
    case "opened":
    case "unique_opened":
      return "opened";
    case "click":
      return "clicked";
    case "hard_bounce":
    case "soft_bounce":
      return "bounced";
    case "spam":
      return "complained";
    case "unsubscribed":
    case "list_addition":
      return "unsubscribed";
    case "blocked":
    case "invalid_email":
      return "dropped";
    case "deferred":
      return "deferred";
    default:
      return "unknown";
  }
}

// ── Minimal Brevo webhook shape (not exhaustive). ────────────────────────────
interface BrevoEvent {
  event?: string;
  email?: string;
  "message-id"?: string;
  link?: string;
  reason?: string;
  tags?: string[];
  ts?: number;
}
