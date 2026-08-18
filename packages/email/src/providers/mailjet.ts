import { BaseProvider } from "../core/base-provider.js";
import { HttpClient, basicAuth } from "../core/http.js";
import { bodyToString } from "../core/signature.js";
import { addressEmail, addressName, attachmentBase64, toRecipientArray } from "../core/types.js";
import type { ProviderCapabilities } from "../core/provider.js";
import type {
  Address,
  BatchResult,
  EmailEvent,
  EmailEventType,
  EmailMessage,
  SendResult,
  WebhookRequest,
} from "../core/types.js";

/**
 * Mailjet adapter — https://dev.mailjet.com/email/reference/send-emails/
 *
 * Uses the Mailjet Send API v3.1 via `fetch` (no SDK). The API is natively
 * batch-shaped — every send is a `Messages` array — so `sendBatch` maps directly
 * to a single request (`capabilities.batch` is true). Supports attachments, native
 * templates (`TemplateID` + `Variables`), and delivery webhooks (unsigned; Mailjet
 * posts an array of events).
 *
 * Credentials: `apiKey` + `secretKey` (Basic auth), from options or
 * `RADON_MAILJET_API_KEY` / `RADON_MAILJET_SECRET_KEY`.
 */
export class MailjetProvider extends BaseProvider {
  readonly name = "mailjet";
  readonly capabilities: ProviderCapabilities = {
    send: true,
    batch: true,
    templates: true,
    attachments: true,
    webhooks: true,
    webhookSignature: false,
    tags: true,
    scheduling: false,
    cc: true,
    bcc: true,
    replyTo: true,
  };

  private client(): HttpClient {
    return this.http("https://api.mailjet.com", {
      Authorization: basicAuth(this.credential("apiKey"), this.credential("secretKey")),
    });
  }

  async send(message: EmailMessage): Promise<SendResult> {
    const res = await this.client().request<MailjetResponse>("/v3.1/send", {
      method: "POST",
      json: { Messages: [this.toMessage(message)] },
    });
    return this.toResult(res.Messages?.[0], message);
  }

  override async sendBatch(messages: EmailMessage[]): Promise<BatchResult> {
    const res = await this.client().request<MailjetResponse>("/v3.1/send", {
      method: "POST",
      json: { Messages: messages.map((m) => this.toMessage(m)) },
    });
    return {
      batched: true,
      results: messages.map((m, i) => this.toResult(res.Messages?.[i], m)),
    };
  }

  override native(): HttpClient {
    return this.client();
  }

  override parseWebhook(request: WebhookRequest): EmailEvent[] {
    const raw = bodyToString(request.body);
    const parsed = JSON.parse(raw) as MailjetEvent | MailjetEvent[];
    const events = Array.isArray(parsed) ? parsed : [parsed];
    return events.map((e) => ({
      type: mapMailjetEvent(e.event),
      provider: this.name,
      id: e.MessageID ? String(e.MessageID) : undefined,
      recipient: e.email,
      messageId: e.MessageID ? String(e.MessageID) : undefined,
      url: e.url,
      bounce: e.event === "bounce" ? { type: e.hard_bounce ? "hard" : "soft", reason: e.error } : undefined,
      tags: e.CustomID ? [e.CustomID] : undefined,
      providerEventType: e.event ?? "",
      occurredAt: e.time ? new Date(e.time * 1000) : this.now(),
      raw: e,
    }));
  }

  private toMessage(message: EmailMessage): Record<string, unknown> {
    const msg: Record<string, unknown> = {
      From: addr(this.resolveFrom(message)),
      To: toRecipientArray(message.to).map(addr),
      Subject: message.subject,
      HTMLPart: message.html,
      TextPart: message.text,
    };
    const cc = toRecipientArray(message.cc).map(addr);
    const bcc = toRecipientArray(message.bcc).map(addr);
    if (cc.length) msg["Cc"] = cc;
    if (bcc.length) msg["Bcc"] = bcc;
    if (message.replyTo) msg["ReplyTo"] = addr(message.replyTo);
    if (message.tags?.length) msg["CustomID"] = message.tags[0];
    if (message.headers) msg["Headers"] = message.headers;
    if (message.attachments?.length) {
      msg["Attachments"] = message.attachments.map((a) => ({
        ContentType: a.contentType ?? "application/octet-stream",
        Filename: a.filename,
        Base64Content: attachmentBase64(a.content),
      }));
    }
    return { ...msg, ...(message.providerOptions ?? {}) };
  }

  private toResult(m: MailjetMessageResult | undefined, message: EmailMessage): SendResult {
    const to = m?.To?.[0];
    return {
      id: to?.MessageID ? String(to.MessageID) : to?.MessageUUID,
      provider: this.name,
      status: "queued",
      accepted: m?.To?.map((t) => t.Email) ?? toRecipientArray(message.to).map(addressEmail),
      raw: m ?? {},
    };
  }
}

function addr(address: Address): { Email: string; Name?: string } {
  const name = addressName(address);
  return name ? { Email: addressEmail(address), Name: name } : { Email: addressEmail(address) };
}

function mapMailjetEvent(event: string | undefined): EmailEventType {
  switch (event) {
    case "sent":
      return "delivered";
    case "open":
      return "opened";
    case "click":
      return "clicked";
    case "bounce":
      return "bounced";
    case "blocked":
      return "dropped";
    case "spam":
      return "complained";
    case "unsub":
      return "unsubscribed";
    default:
      return "unknown";
  }
}

// ── Minimal Mailjet shapes (not exhaustive). ─────────────────────────────────
interface MailjetResponse {
  Messages?: MailjetMessageResult[];
}
interface MailjetMessageResult {
  Status?: string;
  To?: Array<{ Email: string; MessageID?: number | string; MessageUUID?: string }>;
}
interface MailjetEvent {
  event?: string;
  email?: string;
  MessageID?: number | string;
  time?: number;
  url?: string;
  hard_bounce?: boolean;
  error?: string;
  CustomID?: string;
}
