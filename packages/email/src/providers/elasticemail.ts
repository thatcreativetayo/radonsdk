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
 * Elastic Email adapter — https://elasticemail.com/developers/api-documentation/rest-api
 *
 * Uses the Elastic Email v4 HTTP API via `fetch` (no SDK). Supports attachments
 * and native stored templates (`Content.TemplateName`, via the escape hatch).
 * Elastic Email's event notifications are unsigned and coarse; Radon does not
 * normalize them (`webhooks` false) rather than fabricate a scheme.
 *
 * Credentials: `apiKey` / `RADON_ELASTICEMAIL_API_KEY`.
 */
export class ElasticEmailProvider extends BaseProvider {
  readonly name = "elasticemail";
  readonly capabilities: ProviderCapabilities = {
    send: true,
    batch: false,
    templates: true,
    attachments: true,
    webhooks: false,
    webhookSignature: false,
    tags: true,
    scheduling: false,
    cc: true,
    bcc: true,
    replyTo: true,
  };

  private client(): HttpClient {
    return this.http("https://api.elasticemail.com", {
      "X-ElasticEmail-ApiKey": this.credential("apiKey"),
      Accept: "application/json",
    });
  }

  async send(message: EmailMessage): Promise<SendResult> {
    const res = await this.client().request<ElasticResponse>("/v4/emails", {
      method: "POST",
      json: this.toPayload(message),
    });
    return {
      id: res.MessageID ?? res.TransactionID,
      provider: this.name,
      status: "queued",
      accepted: toRecipientArray(message.to).map(addressEmail),
      raw: res,
    };
  }

  override native(): HttpClient {
    return this.client();
  }

  private toPayload(message: EmailMessage): Record<string, unknown> {
    const body: Array<{ ContentType: string; Content: string; Charset?: string }> = [];
    if (message.html) body.push({ ContentType: "HTML", Content: message.html, Charset: "utf-8" });
    if (message.text) body.push({ ContentType: "PlainText", Content: message.text, Charset: "utf-8" });

    const content: Record<string, unknown> = {
      From: formatAddress(this.resolveFrom(message)),
      Subject: message.subject,
      Body: body,
    };
    if (message.replyTo) content["ReplyTo"] = formatAddress(message.replyTo);
    if (message.headers) {
      content["Headers"] = message.headers;
    }
    if (message.attachments?.length) {
      content["Attachments"] = message.attachments.map((a) => ({
        Name: a.filename,
        ContentType: a.contentType ?? guessContentType(a.filename),
        BinaryContent: attachmentBase64(a.content),
      }));
    }

    const recipients = [
      ...toRecipientArray(message.to),
      ...toRecipientArray(message.cc),
      ...toRecipientArray(message.bcc),
    ].map((r) => ({ Email: addressEmail(r) }));

    const payload: Record<string, unknown> = { Recipients: recipients, Content: content };
    return { ...payload, ...(message.providerOptions ?? {}) };
  }
}

// ── Minimal Elastic Email response shape (not exhaustive). ───────────────────
interface ElasticResponse {
  MessageID?: string;
  TransactionID?: string;
}
