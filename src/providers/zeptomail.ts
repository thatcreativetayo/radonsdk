import { BaseProvider } from "../core/base-provider.js";
import { HttpClient } from "../core/http.js";
import { addressEmail, addressName, attachmentBase64, guessContentType, toRecipientArray } from "../core/types.js";
import type { ProviderCapabilities } from "../core/provider.js";
import type { Address, EmailMessage, SendResult } from "../core/types.js";

/**
 * Zoho ZeptoMail adapter — https://www.zoho.com/zeptomail/help/api/email-sending.html
 *
 * Uses the ZeptoMail transactional HTTP API via `fetch` (no SDK). Auth is the
 * `Zoho-enczapikey` send-mail token. Supports attachments and native templates
 * (`template_key` / `/v1.1/email/template`, via the escape hatch).
 *
 * Credentials: `token` / `RADON_ZEPTOMAIL_TOKEN` (the send-mail token; the
 * `Zoho-enczapikey ` prefix is added automatically). Region: set `baseUrl` (e.g.
 * `https://api.zeptomail.eu`) for non-US data centers; default `api.zeptomail.com`.
 */
export class ZeptoMailProvider extends BaseProvider {
  readonly name = "zeptomail";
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
    const baseUrl = (this.options["baseUrl"] as string | undefined) ?? "https://api.zeptomail.com";
    const token = this.credential("token");
    const authorization = token.startsWith("Zoho-enczapikey") ? token : `Zoho-enczapikey ${token}`;
    return this.http(baseUrl, { Authorization: authorization, Accept: "application/json" });
  }

  async send(message: EmailMessage): Promise<SendResult> {
    const res = await this.client().request<ZeptoResponse>("/v1.1/email", {
      method: "POST",
      json: this.toPayload(message),
    });
    return {
      id: res.request_id ?? res.data?.[0]?.additional_info?.[0]?.MessageID,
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
    const payload: Record<string, unknown> = {
      from: addr(this.resolveFrom(message)),
      to: toRecipientArray(message.to).map(toEntry),
      subject: message.subject,
    };
    if (message.html) payload["htmlbody"] = message.html;
    if (message.text) payload["textbody"] = message.text;
    const cc = toRecipientArray(message.cc).map(toEntry);
    const bcc = toRecipientArray(message.bcc).map(toEntry);
    if (cc.length) payload["cc"] = cc;
    if (bcc.length) payload["bcc"] = bcc;
    if (message.replyTo) payload["reply_to"] = [addr(message.replyTo)];
    if (message.attachments?.length) {
      payload["attachments"] = message.attachments.map((a) => ({
        name: a.filename,
        content: attachmentBase64(a.content),
        mime_type: a.contentType ?? guessContentType(a.filename),
      }));
    }
    return { ...payload, ...(message.providerOptions ?? {}) };
  }
}

/** ZeptoMail `from`/`reply_to` shape: `{ address, name? }`. */
function addr(address: Address): { address: string; name?: string } {
  const name = addressName(address);
  return name ? { address: addressEmail(address), name } : { address: addressEmail(address) };
}

/** ZeptoMail recipient shape: `{ email_address: { address, name? } }`. */
function toEntry(address: Address): { email_address: { address: string; name?: string } } {
  return { email_address: addr(address) };
}

// ── Minimal ZeptoMail response shape (not exhaustive). ───────────────────────
interface ZeptoResponse {
  request_id?: string;
  message?: string;
  data?: Array<{ code?: string; additional_info?: Array<{ MessageID?: string }>; message?: string }>;
}
