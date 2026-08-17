import { BaseProvider } from "../core/base-provider.js";
import { HttpClient } from "../core/http.js";
import {
  addressEmail,
  attachmentBase64,
  formatAddress,
  guessContentType,
  toRecipientArray,
} from "../core/types.js";
import type { ProviderCapabilities } from "../core/provider.js";
import type { EmailMessage, SendResult } from "../core/types.js";

/**
 * SMTP2GO adapter — https://developers.smtp2go.com/reference/introduction
 *
 * SMTP2GO exposes a JSON HTTP API (not just SMTP), so this adapter is pure `fetch`
 * — no `nodemailer` needed (that's only for the generic SMTP fallback). Supports
 * attachments, custom headers, and native templates (`template_id` +
 * `template_data`, via the escape hatch).
 *
 * Credentials: `apiKey` / `RADON_SMTP2GO_API_KEY` (sent in the request body as
 * SMTP2GO expects).
 */
export class Smtp2GoProvider extends BaseProvider {
  readonly name = "smtp2go";
  readonly capabilities: ProviderCapabilities = {
    send: true,
    batch: false,
    templates: true,
    attachments: true,
    webhooks: false,
    webhookSignature: false,
    tags: false,
    scheduling: false,
    cc: true,
    bcc: true,
    replyTo: true,
  };

  private client(): HttpClient {
    return this.http("https://api.smtp2go.com", { Accept: "application/json" });
  }

  async send(message: EmailMessage): Promise<SendResult> {
    const res = await this.client().request<Smtp2GoResponse>("/v3/email/send", {
      method: "POST",
      json: this.toPayload(message),
    });
    const data = res.data ?? {};
    const failed = (data.failed ?? 0) > 0;
    return {
      id: data.email_id,
      provider: this.name,
      status: "queued",
      accepted: failed ? [] : toRecipientArray(message.to).map(addressEmail),
      rejected: failed ? (data.failures ?? []).map((f) => f.recipient ?? "").filter(Boolean) : undefined,
      raw: res,
    };
  }

  override native(): HttpClient {
    return this.client();
  }

  private toPayload(message: EmailMessage): Record<string, unknown> {
    const payload: Record<string, unknown> = {
      api_key: this.credential("apiKey"),
      sender: formatAddress(this.resolveFrom(message)),
      to: toRecipientArray(message.to).map(formatAddress),
      subject: message.subject,
    };
    if (message.html) payload["html_body"] = message.html;
    if (message.text) payload["text_body"] = message.text;
    const cc = toRecipientArray(message.cc).map(formatAddress);
    const bcc = toRecipientArray(message.bcc).map(formatAddress);
    if (cc.length) payload["cc"] = cc;
    if (bcc.length) payload["bcc"] = bcc;
    const headers: Array<{ header: string; value: string }> = [];
    if (message.replyTo) headers.push({ header: "Reply-To", value: formatAddress(message.replyTo) });
    for (const [k, v] of Object.entries(message.headers ?? {})) headers.push({ header: k, value: v });
    if (headers.length) payload["custom_headers"] = headers;
    if (message.attachments?.length) {
      payload["attachments"] = message.attachments.map((a) => ({
        filename: a.filename,
        fileblob: attachmentBase64(a.content),
        mimetype: a.contentType ?? guessContentType(a.filename),
      }));
    }
    return { ...payload, ...(message.providerOptions ?? {}) };
  }
}

// ── Minimal SMTP2GO response shape (not exhaustive). ─────────────────────────
interface Smtp2GoResponse {
  request_id?: string;
  data?: {
    email_id?: string;
    succeeded?: number;
    failed?: number;
    failures?: Array<{ recipient?: string; error?: string }>;
  };
}
