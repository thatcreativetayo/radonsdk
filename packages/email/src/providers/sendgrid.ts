import { createPublicKey, verify as cryptoVerify } from "node:crypto";
import { BaseProvider } from "../core/base-provider.js";
import { HttpClient } from "../core/http.js";
import { WebhookSignatureError } from "../errors.js";
import { bodyToString, header } from "../core/signature.js";
import {
  addressEmail,
  addressName,
  attachmentBase64,
  guessContentType,
  toRecipientArray,
} from "../core/types.js";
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
 * SendGrid adapter — https://docs.sendgrid.com/api-reference/mail-send/mail-send
 *
 * Uses the v3 mail-send HTTP API via `fetch` (no `@sendgrid/mail` dependency).
 * SendGrid's message id is returned in the `X-Message-Id` response header (the
 * body is an empty 202), so this adapter reads the raw response.
 *
 * **Native dynamic templates** are exposed via the escape hatch, not reinvented:
 * pass `providerOptions: { templateId: "d-…", dynamicTemplateData: {…} }` and the
 * adapter wires them into the request. Simple `{{var}}` interpolation is handled
 * upstream by the facade for free.
 *
 * **Batch:** SendGrid's personalizations share one body, so there's no native
 * endpoint for a batch of *distinct* messages — `capabilities.batch` is false and
 * the facade sends sequentially.
 *
 * **Webhooks:** the Event Webhook is signed with ECDSA (P-256). Verification uses
 * the public "verification key" from the SendGrid dashboard and `node:crypto` —
 * asymmetric, but verify-only, so no private key material is involved.
 *
 * Credentials: `apiKey` / `RADON_SENDGRID_API_KEY`. Webhook verification key:
 * `webhookVerificationKey` / `RADON_SENDGRID_WEBHOOK_VERIFICATION_KEY`.
 */
export class SendGridProvider extends BaseProvider {
  readonly name = "sendgrid";
  readonly capabilities: ProviderCapabilities = {
    send: true,
    batch: false, // no native batch-of-distinct-messages endpoint → sequential fallback
    templates: true, // native dynamic templates, via the escape hatch
    attachments: true,
    webhooks: true,
    webhookSignature: true, // ECDSA (P-256) signed event webhook
    tags: true,
    scheduling: true,
    cc: true,
    bcc: true,
    replyTo: true,
  };

  private client(): HttpClient {
    return this.http("https://api.sendgrid.com", {
      Authorization: `Bearer ${this.credential("apiKey")}`,
    });
  }

  async send(message: EmailMessage): Promise<SendResult> {
    const body = this.toPayload(message);
    // 202 Accepted with an empty body; the id is in the X-Message-Id header.
    const res = await this.client().raw("/v3/mail/send", { method: "POST", json: body });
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
    const verificationKey = secret ?? this.verificationKey();
    if (!verificationKey) {
      throw new WebhookSignatureError(this.name, "No webhook verification key configured.");
    }

    const raw = bodyToString(request.body);
    const signature = header(request.headers, "x-twilio-email-event-webhook-signature");
    const timestamp = header(request.headers, "x-twilio-email-event-webhook-timestamp");
    if (!signature || !timestamp) {
      throw new WebhookSignatureError(this.name, "Missing SendGrid signature headers.");
    }

    if (!this.verifyEcdsa(verificationKey, timestamp + raw, signature)) {
      throw new WebhookSignatureError(this.name);
    }

    // SendGrid posts an ARRAY of events per request.
    const events = JSON.parse(raw) as SendGridEvent[];
    return events.map((e) => ({
      type: mapSendGridEvent(e.event),
      provider: this.name,
      id: e.sg_event_id,
      recipient: e.email,
      messageId: e.sg_message_id,
      url: e.url,
      bounce:
        e.event === "bounce" || e.event === "dropped"
          ? { type: e.type === "blocked" ? "soft" : "hard", reason: e.reason }
          : undefined,
      tags: e.category ? (Array.isArray(e.category) ? e.category : [e.category]) : undefined,
      providerEventType: e.event,
      occurredAt: e.timestamp ? new Date(e.timestamp * 1000) : this.now(),
      raw: e,
    }));
  }

  // ── helpers ─────────────────────────────────────────────────────────────

  private verificationKey(): string | undefined {
    return this.optionalCredential("webhookVerificationKey") ?? this.webhookSecret();
  }

  /** Verify a base64 ECDSA (P-256) signature over `payload` with a base64 DER public key. */
  private verifyEcdsa(publicKeyBase64: string, payload: string, signatureBase64: string): boolean {
    try {
      const key = createPublicKey({
        key: Buffer.from(publicKeyBase64, "base64"),
        format: "der",
        type: "spki",
      });
      return cryptoVerify(
        "sha256",
        Buffer.from(payload, "utf8"),
        { key, dsaEncoding: "der" },
        Buffer.from(signatureBase64, "base64"),
      );
    } catch {
      return false;
    }
  }

  /** Build the v3 mail-send request body from a normalized message. */
  private toPayload(message: EmailMessage): Record<string, unknown> {
    const from = this.resolveFrom(message);
    const opts = { ...(message.providerOptions ?? {}) } as Record<string, unknown>;
    // Native dynamic templates via the escape hatch.
    const templateId = opts["templateId"] as string | undefined;
    const dynamicTemplateData = opts["dynamicTemplateData"] as Record<string, unknown> | undefined;
    delete opts["templateId"];
    delete opts["dynamicTemplateData"];

    const personalization: Record<string, unknown> = {
      to: toRecipientArray(message.to).map(addr),
    };
    const cc = toRecipientArray(message.cc).map(addr);
    const bcc = toRecipientArray(message.bcc).map(addr);
    if (cc.length) personalization["cc"] = cc;
    if (bcc.length) personalization["bcc"] = bcc;
    if (dynamicTemplateData) personalization["dynamic_template_data"] = dynamicTemplateData;
    if (message.sendAt) personalization["send_at"] = Math.floor(message.sendAt.getTime() / 1000);

    const content: Array<{ type: string; value: string }> = [];
    if (message.text) content.push({ type: "text/plain", value: message.text });
    if (message.html) content.push({ type: "text/html", value: message.html });
    // A template supplies the content; otherwise SendGrid requires at least one part.
    if (content.length === 0 && !templateId) content.push({ type: "text/plain", value: "" });

    const payload: Record<string, unknown> = {
      personalizations: [personalization],
      from: addr(from),
      subject: message.subject,
    };
    if (content.length) payload["content"] = content;
    if (templateId) payload["template_id"] = templateId;
    if (message.replyTo) payload["reply_to"] = addr(message.replyTo);
    if (message.tags?.length) payload["categories"] = message.tags;
    if (message.headers) payload["headers"] = message.headers;
    if (message.attachments?.length) {
      payload["attachments"] = message.attachments.map((a) => ({
        content: attachmentBase64(a.content),
        filename: a.filename,
        type: a.contentType ?? guessContentType(a.filename),
        disposition: a.disposition ?? "attachment",
        content_id: a.contentId,
      }));
    }
    return { ...payload, ...opts };
  }
}

/** SendGrid wants `{ email, name? }` objects. */
function addr(address: Address): { email: string; name?: string } {
  const name = addressName(address);
  return name ? { email: addressEmail(address), name } : { email: addressEmail(address) };
}

function mapSendGridEvent(event: string): EmailEventType {
  switch (event) {
    case "delivered":
      return "delivered";
    case "open":
      return "opened";
    case "click":
      return "clicked";
    case "bounce":
      return "bounced";
    case "dropped":
      return "dropped";
    case "spamreport":
      return "complained";
    case "unsubscribe":
    case "group_unsubscribe":
      return "unsubscribed";
    case "deferred":
      return "deferred";
    case "processed":
      return "unknown";
    default:
      return "unknown";
  }
}

// ── Minimal shape of a SendGrid event (not exhaustive). ──────────────────────
interface SendGridEvent {
  email?: string;
  event: string;
  timestamp?: number;
  sg_event_id?: string;
  sg_message_id?: string;
  url?: string;
  reason?: string;
  type?: string;
  category?: string | string[];
}
