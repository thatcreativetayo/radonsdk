import { BaseProvider } from "../core/base-provider.js";
import { HttpClient } from "../core/http.js";
import { ProviderApiError } from "../errors.js";
import { header } from "../core/signature.js";
import {
  addressEmail,
  attachmentBase64,
  formatAddress,
  guessContentType,
  toRecipientArray,
} from "../core/types.js";
import type { ProviderCapabilities } from "../core/provider.js";
import type {
  BatchResult,
  EmailEvent,
  EmailEventType,
  EmailMessage,
  SendResult,
  WebhookRequest,
} from "../core/types.js";

/**
 * Postmark adapter — https://postmarkapp.com/developer/api/email-api
 *
 * Uses the Postmark HTTP API via `fetch` (no SDK). Supports single + native batch
 * (`/email/batch`, up to 500), attachments, one tag, metadata, and delivery
 * webhooks. Postmark webhooks are **unsigned** (secure the endpoint with basic
 * auth or a secret path) — `webhookSignature` is false — but they still normalize
 * cleanly via each event's `RecordType`.
 *
 * Credentials: `serverToken` / `RADON_POSTMARK_SERVER_TOKEN`. Message stream:
 * `messageStream` option (default "outbound").
 */
export class PostmarkProvider extends BaseProvider {
  readonly name = "postmark";
  readonly capabilities: ProviderCapabilities = {
    send: true,
    batch: true,
    templates: true, // Postmark templates via the escape hatch (/email/withTemplate)
    attachments: true,
    webhooks: true,
    webhookSignature: false, // Postmark does not sign webhook bodies
    tags: true,
    scheduling: false,
    cc: true,
    bcc: true,
    replyTo: true,
  };

  private client(): HttpClient {
    return this.http("https://api.postmarkapp.com", {
      "X-Postmark-Server-Token": this.credential("serverToken"),
      Accept: "application/json",
    });
  }

  async send(message: EmailMessage): Promise<SendResult> {
    const res = await this.client().request<PostmarkResponse>("/email", {
      method: "POST",
      json: this.toPayload(message),
    });
    return this.toResult(res, message);
  }

  override async sendBatch(messages: EmailMessage[]): Promise<BatchResult> {
    const res = await this.client().request<PostmarkResponse[]>("/email/batch", {
      method: "POST",
      json: messages.map((m) => this.toPayload(m)),
    });
    return {
      batched: true,
      results: res.map((r, i) => this.toResult(r, messages[i]!, false)),
    };
  }

  override native(): HttpClient {
    return this.client();
  }

  override parseWebhook(request: WebhookRequest): EmailEvent[] {
    // Postmark posts one JSON event per request and does not sign it. Verify
    // authenticity at the transport (basic auth / secret URL) — nothing to check
    // cryptographically here.
    const raw = typeof request.body === "string" ? request.body : request.body.toString("utf8");
    const e = JSON.parse(raw) as PostmarkEvent;
    return [
      {
        type: mapPostmarkEvent(e.RecordType, e),
        provider: this.name,
        id: e.ID ? String(e.ID) : e.MessageID,
        recipient: e.Recipient ?? e.Email,
        messageId: e.MessageID,
        url: e.OriginalLink,
        bounce:
          e.RecordType === "Bounce"
            ? { type: e.Type === "SoftBounce" || e.Type === "Transient" ? "soft" : "hard", reason: e.Description }
            : undefined,
        tags: e.Tag ? [e.Tag] : undefined,
        providerEventType: e.RecordType,
        occurredAt: this.now(),
        raw: e,
      },
    ];
  }

  private toPayload(message: EmailMessage): Record<string, unknown> {
    const payload: Record<string, unknown> = {
      From: formatAddress(this.resolveFrom(message)),
      To: toRecipientArray(message.to).map(formatAddress).join(", "),
      Subject: message.subject,
      HtmlBody: message.html,
      TextBody: message.text,
      MessageStream: (this.options["messageStream"] as string | undefined) ?? "outbound",
    };
    const cc = toRecipientArray(message.cc).map(formatAddress);
    const bcc = toRecipientArray(message.bcc).map(formatAddress);
    if (cc.length) payload["Cc"] = cc.join(", ");
    if (bcc.length) payload["Bcc"] = bcc.join(", ");
    if (message.replyTo) payload["ReplyTo"] = formatAddress(message.replyTo);
    if (message.tags?.length) payload["Tag"] = message.tags[0]; // Postmark supports a single tag
    if (message.metadata) payload["Metadata"] = message.metadata;
    if (message.headers) {
      payload["Headers"] = Object.entries(message.headers).map(([Name, Value]) => ({ Name, Value }));
    }
    if (message.attachments?.length) {
      payload["Attachments"] = message.attachments.map((a) => ({
        Name: a.filename,
        Content: attachmentBase64(a.content),
        ContentType: a.contentType ?? guessContentType(a.filename),
        ContentID: a.contentId,
      }));
    }
    return { ...payload, ...(message.providerOptions ?? {}) };
  }

  private toResult(res: PostmarkResponse, message: EmailMessage, single = true): SendResult {
    // Postmark can return HTTP 200 with a non-zero ErrorCode (esp. in a batch row).
    if (res.ErrorCode && res.ErrorCode !== 0) {
      const err = new ProviderApiError(this.name, res.Message ?? "Postmark error", {
        code: "send_failed",
        providerCode: String(res.ErrorCode),
        raw: res,
      });
      if (single) throw err;
    }
    return {
      id: res.MessageID,
      provider: this.name,
      status: "queued",
      accepted: res.ErrorCode ? [] : toRecipientArray(message.to).map(addressEmail),
      rejected: res.ErrorCode ? toRecipientArray(message.to).map(addressEmail) : undefined,
      raw: res,
    };
  }
}

function mapPostmarkEvent(recordType: string, e: PostmarkEvent): EmailEventType {
  switch (recordType) {
    case "Delivery":
      return "delivered";
    case "Bounce":
      return "bounced";
    case "SpamComplaint":
      return "complained";
    case "Open":
      return "opened";
    case "Click":
      return "clicked";
    case "SubscriptionChange":
      return e.SuppressSending ? "unsubscribed" : "unknown";
    default:
      return "unknown";
  }
}

// ── Minimal Postmark shapes (not exhaustive). ────────────────────────────────
interface PostmarkResponse {
  MessageID?: string;
  ErrorCode?: number;
  Message?: string;
  To?: string;
}
interface PostmarkEvent {
  RecordType: string;
  ID?: number | string;
  MessageID?: string;
  Recipient?: string;
  Email?: string;
  Tag?: string;
  Type?: string;
  Description?: string;
  OriginalLink?: string;
  SuppressSending?: boolean;
}
