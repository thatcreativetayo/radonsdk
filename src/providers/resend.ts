import { BaseProvider } from "../core/base-provider.js";
import { HttpClient } from "../core/http.js";
import { WebhookSignatureError } from "../errors.js";
import { bodyToString, header, hmac, safeEqual } from "../core/signature.js";
import {
  addressEmail,
  attachmentBase64,
  formatAddress,
  toRecipientArray,
} from "../core/types.js";
import type { ProviderCapabilities } from "../core/provider.js";
import type {
  Attachment,
  BatchResult,
  EmailEvent,
  EmailEventType,
  EmailMessage,
  SendResult,
  WebhookRequest,
} from "../core/types.js";

/**
 * Resend adapter — https://resend.com/docs/api-reference
 *
 * The default, modern-DX transport. Talks to the Resend HTTP API directly with
 * `fetch` (no `resend` SDK dependency). Supports single + native batch sends
 * (`/emails/batch`, up to 100), attachments, tags, scheduling, and Svix-signed
 * delivery webhooks.
 *
 * Credentials: `apiKey` option or `RADON_RESEND_API_KEY`. Webhook secret:
 * `webhookSecret` option or `RADON_RESEND_WEBHOOK_SECRET` (the `whsec_…` signing
 * secret from the Resend dashboard).
 */
export class ResendProvider extends BaseProvider {
  readonly name = "resend";
  readonly capabilities: ProviderCapabilities = {
    send: true,
    batch: true,
    templates: false, // Resend has no server-side template system; use {{var}} interpolation
    attachments: true,
    webhooks: true,
    webhookSignature: true, // Svix-signed
    tags: true,
    scheduling: true,
    cc: true,
    bcc: true,
    replyTo: true,
  };

  private client(): HttpClient {
    return this.http("https://api.resend.com", {
      Authorization: `Bearer ${this.credential("apiKey")}`,
    });
  }

  async send(message: EmailMessage): Promise<SendResult> {
    const body = this.toPayload(message);
    const res = await this.client().request<{ id?: string }>("/emails", {
      method: "POST",
      json: body,
    });
    return {
      id: res.id,
      provider: this.name,
      status: message.sendAt ? "scheduled" : "queued",
      accepted: toRecipientArray(message.to).map(addressEmail),
      raw: res,
    };
  }

  override async sendBatch(messages: EmailMessage[]): Promise<BatchResult> {
    const payload = messages.map((m) => this.toPayload(m));
    const res = await this.client().request<{ data?: Array<{ id?: string }> }>("/emails/batch", {
      method: "POST",
      json: payload,
    });
    const data = res.data ?? [];
    return {
      batched: true,
      results: messages.map((m, i) => ({
        id: data[i]?.id,
        provider: this.name,
        status: m.sendAt ? "scheduled" : "queued",
        accepted: toRecipientArray(m.to).map(addressEmail),
        raw: data[i] ?? {},
      })),
    };
  }

  override native(): HttpClient {
    return this.client();
  }

  override parseWebhook(request: WebhookRequest, secret?: string): EmailEvent[] {
    const signingSecret = secret ?? this.webhookSecret();
    if (!signingSecret) throw new WebhookSignatureError(this.name, "No webhook secret configured.");

    const raw = bodyToString(request.body);
    // Resend signs via Svix: base64 HMAC-SHA256 of `${id}.${timestamp}.${body}`
    // under the secret (the part after the `whsec_` prefix, base64-decoded).
    const svixId = header(request.headers, "svix-id");
    const svixTimestamp = header(request.headers, "svix-timestamp");
    const svixSignature = header(request.headers, "svix-signature");
    if (!svixId || !svixTimestamp || !svixSignature) {
      throw new WebhookSignatureError(this.name, "Missing Svix signature headers.");
    }

    const secretBytes = Buffer.from(signingSecret.replace(/^whsec_/, ""), "base64");
    const expected = hmac("sha256", secretBytes, `${svixId}.${svixTimestamp}.${raw}`, "base64");
    // The header is a space-delimited list of `v1,<signature>` pairs; any match verifies.
    const ok = svixSignature.split(" ").some((part) => {
      const sig = part.includes(",") ? part.split(",")[1]! : part;
      return safeEqual(expected, sig);
    });
    if (!ok) throw new WebhookSignatureError(this.name);

    const event = JSON.parse(raw) as ResendEvent;
    const data = event.data ?? {};
    return [
      {
        type: mapResendEvent(event.type),
        provider: this.name,
        id: svixId,
        recipient: Array.isArray(data.to) ? data.to[0] : data.to,
        messageId: data.email_id,
        url: data.click?.link,
        bounce:
          event.type === "email.bounced"
            ? { type: data.bounce?.type === "Permanent" ? "hard" : "soft", reason: data.bounce?.message }
            : undefined,
        tags: extractTagValues(data.tags),
        providerEventType: event.type,
        occurredAt: event.created_at ? new Date(event.created_at) : this.now(),
        raw: event,
      },
    ];
  }

  /** Build the Resend `/emails` request body from a normalized message. */
  private toPayload(message: EmailMessage): Record<string, unknown> {
    const from = formatAddress(this.resolveFrom(message));
    const payload: Record<string, unknown> = {
      from,
      to: toRecipientArray(message.to).map(formatAddress),
      subject: message.subject,
      html: message.html,
      text: message.text,
    };
    const cc = toRecipientArray(message.cc).map(formatAddress);
    const bcc = toRecipientArray(message.bcc).map(formatAddress);
    if (cc.length) payload["cc"] = cc;
    if (bcc.length) payload["bcc"] = bcc;
    if (message.replyTo) payload["reply_to"] = formatAddress(message.replyTo);
    if (message.headers) payload["headers"] = message.headers;
    if (message.tags?.length) payload["tags"] = message.tags.map((t) => ({ name: t, value: t }));
    if (message.sendAt) payload["scheduled_at"] = message.sendAt.toISOString();
    if (message.attachments?.length) {
      payload["attachments"] = message.attachments.map((a: Attachment) => ({
        filename: a.filename,
        content: attachmentBase64(a.content),
        content_type: a.contentType,
        content_id: a.contentId,
      }));
    }
    return { ...payload, ...(message.providerOptions ?? {}) };
  }
}

function mapResendEvent(type: string): EmailEventType {
  switch (type) {
    case "email.sent":
    case "email.delivered":
      return "delivered";
    case "email.opened":
      return "opened";
    case "email.clicked":
      return "clicked";
    case "email.bounced":
      return "bounced";
    case "email.complained":
      return "complained";
    case "email.delivery_delayed":
      return "deferred";
    default:
      return "unknown";
  }
}

function extractTagValues(tags: unknown): string[] | undefined {
  if (!Array.isArray(tags)) return undefined;
  const values = tags
    .map((t) => (t && typeof t === "object" ? (t as { value?: string }).value : undefined))
    .filter((v): v is string => typeof v === "string");
  return values.length ? values : undefined;
}

// ── Minimal shapes of the Resend webhook payload we read (not exhaustive). ──
interface ResendEvent {
  type: string;
  created_at?: string;
  data?: {
    email_id?: string;
    to?: string | string[];
    tags?: unknown;
    click?: { link?: string };
    bounce?: { type?: string; message?: string };
  };
}
