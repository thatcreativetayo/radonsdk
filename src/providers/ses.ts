import { createVerify } from "node:crypto";
import { BaseProvider } from "../core/base-provider.js";
import { NetworkError, WebhookSignatureError } from "../errors.js";
import { signV4 } from "../core/aws-sigv4.js";
import type { AwsCredentials } from "../core/aws-sigv4.js";
import { bodyToString } from "../core/signature.js";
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
 * Amazon SES adapter — https://docs.aws.amazon.com/ses/latest/APIReference-V2/
 *
 * The "raw cloud primitive": talks to the SES v2 HTTP API over `fetch` with a
 * hand-rolled AWS Signature V4 signer (`core/aws-sigv4.js`) — ZERO `@aws-sdk/*`
 * dependency, consistent with the rest of the suite's fetch-first stance. Simple
 * sends use `Content.Simple`; sends with attachments are assembled into a raw
 * MIME message and sent via `Content.Raw` (SES's Simple content can't carry
 * attachments).
 *
 * Credentials: `accessKeyId` / `secretAccessKey` (+ optional `sessionToken`) from
 * options, then `RADON_SES_*`, then the standard `AWS_*` env vars. Region:
 * `region` / `RADON_SES_REGION` / `AWS_REGION` (default `us-east-1`).
 *
 * Webhooks: SES publishes delivery events through **SNS**. `parseWebhook` verifies
 * the SNS message signature (RSA over the canonical fields, using the certificate
 * from `SigningCertURL`) and normalizes Bounce/Complaint/Delivery/Open/Click into
 * the common {@link EmailEvent} shape.
 */
export class SesProvider extends BaseProvider {
  readonly name = "ses";
  readonly capabilities: ProviderCapabilities = {
    send: true,
    batch: false, // SES BulkEmail needs a template; general batch falls back to sequential
    templates: true, // SES templates exist, exposed via the escape hatch
    attachments: true,
    webhooks: true,
    webhookSignature: true, // SNS message signature (RSA)
    tags: true,
    scheduling: false,
    cc: true,
    bcc: true,
    replyTo: true,
  };

  private get region(): string {
    return (
      (this.options["region"] as string | undefined) ??
      process.env.RADON_SES_REGION ??
      process.env.AWS_REGION ??
      "us-east-1"
    );
  }

  private get endpoint(): string {
    return `https://email.${this.region}.amazonaws.com`;
  }

  private credentials(): AwsCredentials {
    const accessKeyId =
      this.optionalCredential("accessKeyId") ?? process.env.AWS_ACCESS_KEY_ID ?? "";
    const secretAccessKey =
      this.optionalCredential("secretAccessKey") ?? process.env.AWS_SECRET_ACCESS_KEY ?? "";
    const sessionToken =
      this.optionalCredential("sessionToken") ?? process.env.AWS_SESSION_TOKEN ?? undefined;
    if (!accessKeyId || !secretAccessKey) {
      throw new NetworkError(
        this.name,
        "Missing AWS credentials. Set accessKeyId/secretAccessKey in the provider config, " +
          "or the RADON_SES_ACCESS_KEY_ID / RADON_SES_SECRET_ACCESS_KEY (or AWS_*) env vars.",
      );
    }
    return { accessKeyId, secretAccessKey, sessionToken };
  }

  async send(message: EmailMessage): Promise<SendResult> {
    const body = this.attachmentsPresent(message)
      ? this.rawPayload(message)
      : this.simplePayload(message);
    const json = JSON.stringify(body);
    const url = `${this.endpoint}/v2/email/outbound-emails`;

    const signed = signV4({
      method: "POST",
      url,
      region: this.region,
      service: "ses",
      credentials: this.credentials(),
      body: json,
      headers: { "Content-Type": "application/json" },
      date: this.now(),
    });
    delete signed["Host"]; // undici sets Host itself from the URL (matches what we signed)

    const res = await this.http(this.endpoint).request<{ MessageId?: string }>(
      "/v2/email/outbound-emails",
      { method: "POST", body: json, headers: signed },
    );
    return {
      id: res.MessageId,
      provider: this.name,
      status: "sent",
      accepted: toRecipientArray(message.to).map(addressEmail),
      raw: res,
    };
  }

  override async parseWebhook(request: WebhookRequest, _secret?: string): Promise<EmailEvent[]> {
    const raw = bodyToString(request.body);
    const envelope = JSON.parse(raw) as SnsEnvelope;
    await this.verifySns(envelope);

    // Subscription handshake: hand the payload back so the app can visit SubscribeURL.
    if (envelope.Type !== "Notification") {
      return [
        {
          type: "unknown",
          provider: this.name,
          id: envelope.MessageId,
          providerEventType: envelope.Type,
          occurredAt: envelope.Timestamp ? new Date(envelope.Timestamp) : this.now(),
          raw: envelope,
        },
      ];
    }

    const notification = JSON.parse(envelope.Message ?? "{}") as SesNotification;
    const kind = notification.eventType ?? notification.notificationType ?? "";
    const recipient = firstRecipient(notification);
    return [
      {
        type: mapSesEvent(kind),
        provider: this.name,
        id: envelope.MessageId,
        recipient,
        messageId: notification.mail?.messageId,
        url: notification.click?.link,
        bounce:
          kind === "Bounce"
            ? {
                type: notification.bounce?.bounceType === "Permanent" ? "hard" : "soft",
                reason: notification.bounce?.bouncedRecipients?.[0]?.diagnosticCode,
              }
            : undefined,
        providerEventType: kind,
        occurredAt: envelope.Timestamp ? new Date(envelope.Timestamp) : this.now(),
        raw: notification,
      },
    ];
  }

  override native() {
    return { region: this.region, endpoint: this.endpoint, credentials: this.credentials() };
  }

  // ── payload builders ──────────────────────────────────────────────────────

  private attachmentsPresent(message: EmailMessage): boolean {
    return !!message.attachments?.length;
  }

  /** SES v2 `Content.Simple` body (no attachments). */
  private simplePayload(message: EmailMessage): Record<string, unknown> {
    const bodyContent: Record<string, unknown> = {};
    if (message.html) bodyContent["Html"] = { Data: message.html, Charset: "UTF-8" };
    if (message.text) bodyContent["Text"] = { Data: message.text, Charset: "UTF-8" };

    const payload: Record<string, unknown> = {
      FromEmailAddress: formatAddress(this.resolveFrom(message)),
      Destination: this.destination(message),
      Content: {
        Simple: {
          Subject: { Data: message.subject ?? "", Charset: "UTF-8" },
          Body: bodyContent,
          ...(message.headers
            ? { Headers: Object.entries(message.headers).map(([Name, Value]) => ({ Name, Value })) }
            : {}),
        },
      },
    };
    const replyTo = message.replyTo ? [formatAddress(message.replyTo)] : undefined;
    if (replyTo) payload["ReplyToAddresses"] = replyTo;
    if (message.tags?.length) {
      payload["EmailTags"] = message.tags.map((t) => ({ Name: sanitizeTag(t), Value: sanitizeTag(t) }));
    }
    return { ...payload, ...(message.providerOptions ?? {}) };
  }

  /** SES v2 `Content.Raw` body with a hand-built MIME message (for attachments). */
  private rawPayload(message: EmailMessage): Record<string, unknown> {
    const mime = this.buildMime(message);
    const payload: Record<string, unknown> = {
      FromEmailAddress: formatAddress(this.resolveFrom(message)),
      Destination: this.destination(message),
      Content: { Raw: { Data: Buffer.from(mime, "utf8").toString("base64") } },
    };
    if (message.replyTo) payload["ReplyToAddresses"] = [formatAddress(message.replyTo)];
    if (message.tags?.length) {
      payload["EmailTags"] = message.tags.map((t) => ({ Name: sanitizeTag(t), Value: sanitizeTag(t) }));
    }
    return { ...payload, ...(message.providerOptions ?? {}) };
  }

  private destination(message: EmailMessage): Record<string, string[]> {
    const dest: Record<string, string[]> = {
      ToAddresses: toRecipientArray(message.to).map(formatAddress),
    };
    const cc = toRecipientArray(message.cc).map(formatAddress);
    const bcc = toRecipientArray(message.bcc).map(formatAddress);
    if (cc.length) dest["CcAddresses"] = cc;
    if (bcc.length) dest["BccAddresses"] = bcc;
    return dest;
  }

  /** Assemble a MIME message: multipart/mixed → multipart/alternative + attachments. */
  private buildMime(message: EmailMessage): string {
    const from = formatAddress(this.resolveFrom(message));
    const stamp = this.now().getTime();
    const mixed = `--mixed-${stamp}`;
    const alt = `--alt-${stamp}`;
    const crlf = "\r\n";

    const headers = [
      `From: ${from}`,
      `To: ${toRecipientArray(message.to).map(formatAddress).join(", ")}`,
    ];
    const cc = toRecipientArray(message.cc).map(formatAddress);
    if (cc.length) headers.push(`Cc: ${cc.join(", ")}`);
    if (message.replyTo) headers.push(`Reply-To: ${formatAddress(message.replyTo)}`);
    headers.push(`Subject: ${encodeHeader(message.subject ?? "")}`);
    for (const [k, v] of Object.entries(message.headers ?? {})) headers.push(`${k}: ${v}`);
    headers.push("MIME-Version: 1.0");
    headers.push(`Content-Type: multipart/mixed; boundary="${mixed}"`);

    const parts: string[] = [];
    // Body as a multipart/alternative sub-part.
    parts.push(`--${mixed}`);
    parts.push(`Content-Type: multipart/alternative; boundary="${alt}"`, "");
    if (message.text) {
      parts.push(`--${alt}`);
      parts.push("Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "");
      parts.push(wrap64(Buffer.from(message.text, "utf8").toString("base64")));
    }
    if (message.html) {
      parts.push(`--${alt}`);
      parts.push("Content-Type: text/html; charset=UTF-8", "Content-Transfer-Encoding: base64", "");
      parts.push(wrap64(Buffer.from(message.html, "utf8").toString("base64")));
    }
    parts.push(`--${alt}--`, "");

    // Attachment parts.
    for (const a of message.attachments ?? ([] as Attachment[])) {
      const type = a.contentType ?? guessContentType(a.filename);
      const disposition = a.disposition ?? "attachment";
      parts.push(`--${mixed}`);
      parts.push(`Content-Type: ${type}; name="${a.filename}"`);
      parts.push("Content-Transfer-Encoding: base64");
      parts.push(`Content-Disposition: ${disposition}; filename="${a.filename}"`);
      if (a.contentId) parts.push(`Content-ID: <${a.contentId}>`);
      parts.push("");
      parts.push(wrap64(attachmentBase64(a.content)));
    }
    parts.push(`--${mixed}--`, "");

    return headers.join(crlf) + crlf + crlf + parts.join(crlf);
  }

  // ── SNS signature verification ──────────────────────────────────────────

  private async verifySns(msg: SnsEnvelope): Promise<void> {
    if (!msg.Signature || !msg.SigningCertURL || !msg.Type) {
      throw new WebhookSignatureError(this.name, "Missing SNS signature fields.");
    }
    let certUrl: URL;
    try {
      certUrl = new URL(msg.SigningCertURL);
    } catch {
      throw new WebhookSignatureError(this.name, "Invalid SigningCertURL.");
    }
    if (certUrl.protocol !== "https:" || !certUrl.host.endsWith(".amazonaws.com")) {
      throw new WebhookSignatureError(this.name, "Untrusted SigningCertURL host.");
    }

    let certPem: string;
    try {
      const res = await this.fetchImpl(certUrl.toString());
      certPem = await res.text();
    } catch (err) {
      throw new NetworkError(this.name, err);
    }

    const stringToSign = snsStringToSign(msg);
    const algorithm = msg.SignatureVersion === "2" ? "RSA-SHA256" : "RSA-SHA1";
    const ok = createVerify(algorithm)
      .update(stringToSign, "utf8")
      .verify(certPem, msg.Signature, "base64");
    if (!ok) throw new WebhookSignatureError(this.name);
  }
}

/** SES tag names/values must match [a-zA-Z0-9_-]. */
function sanitizeTag(tag: string): string {
  return tag.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 256) || "tag";
}

/** RFC 2047 encoded-word for a header value, only when it contains non-ASCII. */
function encodeHeader(value: string): string {
  // eslint-disable-next-line no-control-regex
  if (/^[\x00-\x7F]*$/.test(value)) return value;
  return `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

/** Wrap a base64 string to 76-character lines per RFC 2045. */
function wrap64(b64: string): string {
  return b64.replace(/.{1,76}/g, "$&\r\n").trimEnd();
}

/** Build the SNS canonical string-to-sign from the message's signed fields. */
function snsStringToSign(msg: SnsEnvelope): string {
  const keys =
    msg.Type === "Notification"
      ? (["Message", "MessageId", "Subject", "Timestamp", "TopicArn", "Type"] as const)
      : (["Message", "MessageId", "SubscribeURL", "Timestamp", "Token", "TopicArn", "Type"] as const);
  let out = "";
  for (const key of keys) {
    const value = (msg as unknown as Record<string, unknown>)[key];
    if (value === undefined || value === null) continue; // Subject is optional
    out += `${key}\n${value}\n`;
  }
  return out;
}

function firstRecipient(n: SesNotification): string | undefined {
  return (
    n.bounce?.bouncedRecipients?.[0]?.emailAddress ??
    n.complaint?.complainedRecipients?.[0]?.emailAddress ??
    n.delivery?.recipients?.[0] ??
    n.mail?.destination?.[0]
  );
}

function mapSesEvent(kind: string): EmailEventType {
  switch (kind) {
    case "Delivery":
      return "delivered";
    case "Bounce":
      return "bounced";
    case "Complaint":
      return "complained";
    case "Open":
      return "opened";
    case "Click":
      return "clicked";
    case "Reject":
      return "dropped";
    case "DeliveryDelay":
      return "deferred";
    case "Send":
      return "unknown";
    default:
      return "unknown";
  }
}

// ── Minimal SNS + SES notification shapes (not exhaustive). ──────────────────
interface SnsEnvelope {
  Type: string;
  MessageId?: string;
  TopicArn?: string;
  Subject?: string;
  Message?: string;
  Timestamp?: string;
  Token?: string;
  SubscribeURL?: string;
  SignatureVersion?: string;
  Signature?: string;
  SigningCertURL?: string;
}
interface SesNotification {
  notificationType?: string;
  eventType?: string;
  mail?: { messageId?: string; destination?: string[] };
  bounce?: {
    bounceType?: string;
    bouncedRecipients?: Array<{ emailAddress?: string; diagnosticCode?: string }>;
  };
  complaint?: { complainedRecipients?: Array<{ emailAddress?: string }> };
  delivery?: { recipients?: string[] };
  click?: { link?: string };
}
