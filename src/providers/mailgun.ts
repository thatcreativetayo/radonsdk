import { BaseProvider } from "../core/base-provider.js";
import { HttpClient } from "../core/http.js";
import { WebhookSignatureError } from "../errors.js";
import { basicAuth } from "../core/http.js";
import { bodyToString, hmac, safeEqual } from "../core/signature.js";
import {
  addressEmail,
  attachmentBase64,
  formatAddress,
  guessContentType,
  toRecipientArray,
} from "../core/types.js";
import type { ProviderCapabilities } from "../core/provider.js";
import type {
  Attachment,
  EmailEvent,
  EmailEventType,
  EmailMessage,
  SendResult,
  WebhookRequest,
} from "../core/types.js";

/**
 * Mailgun adapter — https://documentation.mailgun.com/docs/mailgun/api-reference/
 *
 * Uses the Mailgun HTTP API via `fetch` (no SDK). Sends are form-encoded; when a
 * message has attachments the adapter switches to `multipart/form-data` (Mailgun
 * requires file parts). Webhooks are **HMAC-SHA256 signed** — verified here.
 *
 * Credentials: `apiKey` / `RADON_MAILGUN_API_KEY`, `domain` /
 * `RADON_MAILGUN_DOMAIN`. Region: `region: "eu"` (or `RADON_MAILGUN_REGION`) to
 * use `api.eu.mailgun.net`. Webhook signing key: `webhookSecret` /
 * `RADON_MAILGUN_WEBHOOK_SECRET`.
 */
export class MailgunProvider extends BaseProvider {
  readonly name = "mailgun";
  readonly capabilities: ProviderCapabilities = {
    send: true,
    batch: false, // recipient-variables aren't distinct messages → sequential fallback
    templates: true, // Mailgun stored templates via the escape hatch (`template` field)
    attachments: true,
    webhooks: true,
    webhookSignature: true,
    tags: true,
    scheduling: true,
    cc: true,
    bcc: true,
    replyTo: true,
  };

  private get baseUrl(): string {
    const region = (this.options["region"] as string | undefined) ?? process.env.RADON_MAILGUN_REGION;
    return region?.toLowerCase() === "eu" ? "https://api.eu.mailgun.net" : "https://api.mailgun.net";
  }

  private client(): HttpClient {
    return this.http(this.baseUrl, { Authorization: basicAuth("api", this.credential("apiKey")) });
  }

  async send(message: EmailMessage): Promise<SendResult> {
    const domain = this.credential("domain");
    const path = `/v3/${encodeURIComponent(domain)}/messages`;

    let res: MailgunResponse;
    if (message.attachments?.length) {
      res = await this.client().request<MailgunResponse>(path, {
        method: "POST",
        multipart: this.toMultipart(message),
      });
    } else {
      res = await this.client().request<MailgunResponse>(path, {
        method: "POST",
        form: this.toForm(message),
      });
    }
    return {
      id: res.id,
      provider: this.name,
      status: message.sendAt ? "scheduled" : "queued",
      accepted: toRecipientArray(message.to).map(addressEmail),
      raw: res,
    };
  }

  override native(): HttpClient {
    return this.client();
  }

  override parseWebhook(request: WebhookRequest, secret?: string): EmailEvent[] {
    const signingKey = secret ?? this.webhookSecret();
    if (!signingKey) throw new WebhookSignatureError(this.name, "No webhook signing key configured.");

    const raw = bodyToString(request.body);
    const payload = JSON.parse(raw) as MailgunWebhook;
    const sig = payload.signature;
    if (!sig?.timestamp || !sig?.token || !sig?.signature) {
      throw new WebhookSignatureError(this.name, "Missing Mailgun signature fields.");
    }
    // HMAC-SHA256 hex of `${timestamp}${token}` under the signing key.
    const expected = hmac("sha256", signingKey, `${sig.timestamp}${sig.token}`);
    if (!safeEqual(expected, sig.signature)) throw new WebhookSignatureError(this.name);

    const d = payload["event-data"] ?? {};
    return [
      {
        type: mapMailgunEvent(d.event, d.severity),
        provider: this.name,
        id: d.id,
        recipient: d.recipient,
        messageId: d.message?.headers?.["message-id"],
        url: d.url,
        bounce: d.event === "failed" ? { type: d.severity === "temporary" ? "soft" : "hard", reason: d.reason } : undefined,
        tags: d.tags,
        providerEventType: d.event ?? "",
        occurredAt: d.timestamp ? new Date(d.timestamp * 1000) : this.now(),
        raw: payload,
      },
    ];
  }

  // ── payload builders ──────────────────────────────────────────────────────

  /** Shared scalar fields for both form and multipart bodies. */
  private baseFields(message: EmailMessage): Record<string, string> {
    const fields: Record<string, string> = {
      from: formatAddress(this.resolveFrom(message)),
      to: toRecipientArray(message.to).map(formatAddress).join(", "),
      subject: message.subject ?? "",
    };
    if (message.text) fields["text"] = message.text;
    if (message.html) fields["html"] = message.html;
    const cc = toRecipientArray(message.cc).map(formatAddress);
    const bcc = toRecipientArray(message.bcc).map(formatAddress);
    if (cc.length) fields["cc"] = cc.join(", ");
    if (bcc.length) fields["bcc"] = bcc.join(", ");
    if (message.replyTo) fields["h:Reply-To"] = formatAddress(message.replyTo);
    if (message.sendAt) fields["o:deliverytime"] = message.sendAt.toUTCString();
    for (const [k, v] of Object.entries(message.headers ?? {})) fields[`h:${k}`] = v;
    return fields;
  }

  private toForm(message: EmailMessage): Record<string, string | number | boolean | undefined> {
    const form: Record<string, string | number | boolean | undefined> = { ...this.baseFields(message) };
    // Mailgun repeats `o:tag` per tag; urlencoded can't repeat a key here, so join
    // is lossy — tags are better set via multipart. For the common single-tag case
    // this is fine; multiple tags should use providerOptions or attachments path.
    if (message.tags?.length) form["o:tag"] = message.tags[0];
    for (const [k, v] of Object.entries(message.providerOptions ?? {})) {
      form[k] = v as string | number | boolean | undefined;
    }
    return form;
  }

  private toMultipart(message: EmailMessage): FormData {
    const form = new FormData();
    for (const [k, v] of Object.entries(this.baseFields(message))) form.append(k, v);
    for (const tag of message.tags ?? []) form.append("o:tag", tag);
    for (const a of message.attachments ?? ([] as Attachment[])) {
      const bytes = typeof a.content === "string" ? Buffer.from(a.content, "base64") : a.content;
      const field = a.disposition === "inline" ? "inline" : "attachment";
      form.append(
        field,
        new Blob([bytes], { type: a.contentType ?? guessContentType(a.filename) }),
        a.filename,
      );
    }
    for (const [k, v] of Object.entries(message.providerOptions ?? {})) {
      if (typeof v === "string") form.append(k, v);
    }
    return form;
  }
}

function mapMailgunEvent(event: string | undefined, severity?: string): EmailEventType {
  switch (event) {
    case "delivered":
      return "delivered";
    case "opened":
      return "opened";
    case "clicked":
      return "clicked";
    case "complained":
      return "complained";
    case "unsubscribed":
      return "unsubscribed";
    case "failed":
      return severity === "temporary" ? "deferred" : "bounced";
    case "rejected":
      return "dropped";
    default:
      return "unknown";
  }
}

// ── Minimal Mailgun shapes (not exhaustive). ─────────────────────────────────
interface MailgunResponse {
  id?: string;
  message?: string;
}
interface MailgunWebhook {
  signature?: { timestamp?: string; token?: string; signature?: string };
  "event-data"?: {
    event?: string;
    severity?: string;
    reason?: string;
    id?: string;
    recipient?: string;
    url?: string;
    tags?: string[];
    timestamp?: number;
    message?: { headers?: { "message-id"?: string } };
  };
}
