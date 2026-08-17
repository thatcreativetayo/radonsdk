import { BaseProvider } from "../core/base-provider.js";
import { HttpClient } from "../core/http.js";
import { WebhookSignatureError } from "../errors.js";
import { bodyToString, header, hmac, safeEqual } from "../core/signature.js";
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
 * MailerSend adapter — https://developers.mailersend.com/api/v1/email.html
 *
 * Uses the MailerSend HTTP API via `fetch` (no SDK). Like SendGrid, a successful
 * send is a 202 with the id in the `X-Message-Id` header. Supports attachments,
 * tags, scheduling (`send_at`), native templates (`template_id` +
 * `personalization`, via the escape hatch), and **HMAC-SHA256 signed** webhooks.
 *
 * Credentials: `apiKey` / `RADON_MAILERSEND_API_KEY`. Webhook secret:
 * `webhookSecret` / `RADON_MAILERSEND_WEBHOOK_SECRET`.
 */
export class MailerSendProvider extends BaseProvider {
  readonly name = "mailersend";
  readonly capabilities: ProviderCapabilities = {
    send: true,
    batch: false, // /bulk-email is async with different semantics → sequential fallback
    templates: true,
    attachments: true,
    webhooks: true,
    webhookSignature: true,
    tags: true,
    scheduling: true,
    cc: true,
    bcc: true,
    replyTo: true,
  };

  private client(): HttpClient {
    return this.http("https://api.mailersend.com", {
      Authorization: `Bearer ${this.credential("apiKey")}`,
      Accept: "application/json",
    });
  }

  async send(message: EmailMessage): Promise<SendResult> {
    const res = await this.client().raw("/v1/email", { method: "POST", json: this.toPayload(message) });
    const id = res.headers.get("x-message-id") ?? undefined;
    return {
      id,
      provider: this.name,
      status: message.sendAt ? "scheduled" : "queued",
      accepted: toRecipientArray(message.to).map(addressEmail),
      raw: { status: res.status, messageId: id },
    };
  }

  override native(): HttpClient {
    return this.client();
  }

  override parseWebhook(request: WebhookRequest, secret?: string): EmailEvent[] {
    const signingSecret = secret ?? this.webhookSecret();
    if (!signingSecret) throw new WebhookSignatureError(this.name, "No webhook secret configured.");

    const raw = bodyToString(request.body);
    const provided = header(request.headers, "signature");
    if (!provided) throw new WebhookSignatureError(this.name, "Missing Signature header.");
    const expected = hmac("sha256", signingSecret, raw);
    if (!safeEqual(expected, provided)) throw new WebhookSignatureError(this.name);

    const payload = JSON.parse(raw) as MailerSendWebhook;
    const email = payload.data?.email ?? {};
    return [
      {
        type: mapMailerSendEvent(payload.type),
        provider: this.name,
        id: payload.data?.id ?? email.id,
        recipient: email.recipient?.email,
        messageId: email.message?.id ?? email.id,
        bounce: payload.type === "activity.hard_bounced" || payload.type === "activity.soft_bounced"
          ? { type: payload.type === "activity.soft_bounced" ? "soft" : "hard" }
          : undefined,
        providerEventType: payload.type ?? "",
        occurredAt: payload.created_at ? new Date(payload.created_at) : this.now(),
        raw: payload,
      },
    ];
  }

  private toPayload(message: EmailMessage): Record<string, unknown> {
    const payload: Record<string, unknown> = {
      from: addr(this.resolveFrom(message)),
      to: toRecipientArray(message.to).map(addr),
      subject: message.subject,
      html: message.html,
      text: message.text,
    };
    const cc = toRecipientArray(message.cc).map(addr);
    const bcc = toRecipientArray(message.bcc).map(addr);
    if (cc.length) payload["cc"] = cc;
    if (bcc.length) payload["bcc"] = bcc;
    if (message.replyTo) payload["reply_to"] = addr(message.replyTo);
    if (message.tags?.length) payload["tags"] = message.tags;
    if (message.sendAt) payload["send_at"] = Math.floor(message.sendAt.getTime() / 1000);
    if (message.headers) {
      payload["headers"] = Object.entries(message.headers).map(([name, value]) => ({ name, value }));
    }
    if (message.attachments?.length) {
      payload["attachments"] = message.attachments.map((a) => ({
        content: attachmentBase64(a.content),
        filename: a.filename,
        disposition: a.disposition ?? "attachment",
        id: a.contentId,
      }));
    }
    return { ...payload, ...(message.providerOptions ?? {}) };
  }
}

function addr(address: Address): { email: string; name?: string } {
  const name = addressName(address);
  return name ? { email: addressEmail(address), name } : { email: addressEmail(address) };
}

function mapMailerSendEvent(type: string | undefined): EmailEventType {
  switch (type) {
    case "activity.delivered":
      return "delivered";
    case "activity.opened":
      return "opened";
    case "activity.clicked":
      return "clicked";
    case "activity.hard_bounced":
    case "activity.soft_bounced":
      return "bounced";
    case "activity.spam_complaint":
      return "complained";
    case "activity.unsubscribed":
      return "unsubscribed";
    case "activity.sent":
      return "unknown";
    default:
      return "unknown";
  }
}

// ── Minimal MailerSend webhook shape (not exhaustive). ───────────────────────
interface MailerSendWebhook {
  type?: string;
  created_at?: string;
  data?: {
    id?: string;
    email?: { id?: string; recipient?: { email?: string }; message?: { id?: string } };
  };
}
