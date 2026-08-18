import { BaseProvider } from "../core/base-provider.js";
import { HttpClient } from "../core/http.js";
import { bodyToString } from "../core/signature.js";
import {
  addressEmail,
  addressName,
  attachmentBase64,
  formatAddress,
  guessContentType,
  toRecipientArray,
} from "../core/types.js";
import type { ProviderCapabilities } from "../core/provider.js";
import type {
  EmailEvent,
  EmailEventType,
  EmailMessage,
  SendResult,
  WebhookRequest,
} from "../core/types.js";

/**
 * SparkPost adapter — https://developers.sparkpost.com/api/transmissions/
 *
 * Uses the SparkPost Transmissions API via `fetch` (no SDK). Supports attachments,
 * scheduling (`options.start_time`), and native stored templates (via the escape
 * hatch). Webhooks are **unsigned** and arrive as an array of nested `msys`
 * envelopes, normalized here.
 *
 * Credentials: `apiKey` / `RADON_SPARKPOST_API_KEY`. Region: `region: "eu"` (or
 * `RADON_SPARKPOST_REGION`) uses `api.eu.sparkpost.com`.
 */
export class SparkPostProvider extends BaseProvider {
  readonly name = "sparkpost";
  readonly capabilities: ProviderCapabilities = {
    send: true,
    batch: false, // one content per transmission → sequential fallback for distinct messages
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

  private get baseUrl(): string {
    const region = (this.options["region"] as string | undefined) ?? process.env.RADON_SPARKPOST_REGION;
    return region?.toLowerCase() === "eu"
      ? "https://api.eu.sparkpost.com"
      : "https://api.sparkpost.com";
  }

  private client(): HttpClient {
    return this.http(this.baseUrl, {
      Authorization: this.credential("apiKey"),
      Accept: "application/json",
    });
  }

  async send(message: EmailMessage): Promise<SendResult> {
    const res = await this.client().request<SparkPostResponse>("/api/v1/transmissions", {
      method: "POST",
      json: this.toPayload(message),
    });
    const results = res.results ?? {};
    return {
      id: results.id,
      provider: this.name,
      status: message.sendAt ? "scheduled" : "queued",
      accepted: toRecipientArray(message.to).map(addressEmail),
      rejected:
        results.total_rejected_recipients && results.total_rejected_recipients > 0 ? [] : undefined,
      raw: res,
    };
  }

  override native(): HttpClient {
    return this.client();
  }

  override parseWebhook(request: WebhookRequest): EmailEvent[] {
    const raw = bodyToString(request.body);
    const batch = JSON.parse(raw) as SparkPostBatchItem[];
    return (Array.isArray(batch) ? batch : [batch]).map((item) => {
      const ev = item.msys?.message_event ?? item.msys?.track_event ?? item.msys?.unsubscribe_event ?? {};
      return {
        type: mapSparkPostEvent(ev.type),
        provider: this.name,
        id: ev.event_id,
        recipient: ev.rcpt_to,
        messageId: ev.message_id,
        url: ev.target_link_url,
        bounce: ev.type === "bounce" ? { type: "hard", reason: ev.reason } : undefined,
        providerEventType: ev.type ?? "",
        occurredAt: ev.timestamp ? new Date(Number(ev.timestamp) * 1000) : this.now(),
        raw: item,
      };
    });
  }

  private toPayload(message: EmailMessage): Record<string, unknown> {
    const content: Record<string, unknown> = {
      from: addr(this.resolveFrom(message)),
      subject: message.subject,
    };
    if (message.html) content["html"] = message.html;
    if (message.text) content["text"] = message.text;
    if (message.replyTo) content["reply_to"] = formatAddress(message.replyTo);
    if (message.headers) content["headers"] = message.headers;
    if (message.attachments?.length) {
      content["attachments"] = message.attachments.map((a) => ({
        type: a.contentType ?? guessContentType(a.filename),
        name: a.filename,
        data: attachmentBase64(a.content),
      }));
    }

    // SparkPost carries cc/bcc as recipients plus a CC header for visibility.
    const recipients = [
      ...toRecipientArray(message.to).map((r) => ({ address: addr(r) })),
      ...toRecipientArray(message.cc).map((r) => ({ address: addr(r) })),
      ...toRecipientArray(message.bcc).map((r) => ({ address: addr(r) })),
    ];
    const cc = toRecipientArray(message.cc).map(formatAddress);
    if (cc.length) (content["headers"] ??= {} as Record<string, string>), ((content["headers"] as Record<string, string>)["CC"] = cc.join(", "));

    const options: Record<string, unknown> = {};
    if (message.sendAt) options["start_time"] = message.sendAt.toISOString();

    const payload: Record<string, unknown> = { content, recipients };
    if (Object.keys(options).length) payload["options"] = options;
    if (message.tags?.length) payload["campaign_id"] = message.tags[0];
    return { ...payload, ...(message.providerOptions ?? {}) };
  }
}

function addr(address: { email: string; name?: string } | string): { email: string; name?: string } {
  const name = addressName(address);
  return name ? { email: addressEmail(address), name } : { email: addressEmail(address) };
}

function mapSparkPostEvent(type: string | undefined): EmailEventType {
  switch (type) {
    case "delivery":
      return "delivered";
    case "open":
    case "initial_open":
      return "opened";
    case "click":
      return "clicked";
    case "bounce":
    case "out_of_band":
      return "bounced";
    case "spam_complaint":
      return "complained";
    case "list_unsubscribe":
    case "link_unsubscribe":
      return "unsubscribed";
    case "policy_rejection":
    case "generation_rejection":
      return "dropped";
    case "delay":
      return "deferred";
    default:
      return "unknown";
  }
}

// ── Minimal SparkPost shapes (not exhaustive). ───────────────────────────────
interface SparkPostResponse {
  results?: { id?: string; total_accepted_recipients?: number; total_rejected_recipients?: number };
}
interface SparkPostEventBody {
  type?: string;
  event_id?: string;
  rcpt_to?: string;
  message_id?: string;
  target_link_url?: string;
  reason?: string;
  timestamp?: string | number;
}
interface SparkPostBatchItem {
  msys?: {
    message_event?: SparkPostEventBody;
    track_event?: SparkPostEventBody;
    unsubscribe_event?: SparkPostEventBody;
  };
}
