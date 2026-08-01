import { EmailSendError } from "../errors.js";
import {
  type BaseSenderOptions,
  type EmailMessage,
  type EmailSender,
  type SendResult,
  getFetch,
  resolveFrom,
} from "./types.js";

export interface SendgridSenderOptions extends BaseSenderOptions {
  /** SendGrid API key. */
  apiKey: string;
  baseUrl?: string;
}

/**
 * SendGrid email sender.
 *
 * Uses the SendGrid v3 mail-send HTTP API via `fetch` (no SDK dependency).
 *
 * @example
 * const send = sendgridSender({ apiKey: process.env.SENDGRID_API_KEY!, from: "auth@acme.com" });
 */
export function sendgridSender(options: SendgridSenderOptions): EmailSender {
  const fetchImpl = getFetch(options.fetch);
  const baseUrl = options.baseUrl ?? "https://api.sendgrid.com";

  return {
    async send(message: EmailMessage): Promise<SendResult> {
      const from = resolveFrom(message, options.from);
      const replyTo = message.replyTo ?? options.replyTo;

      const content: Array<{ type: string; value: string }> = [];
      if (message.text) content.push({ type: "text/plain", value: message.text });
      if (message.html) content.push({ type: "text/html", value: message.html });
      if (content.length === 0) {
        content.push({ type: "text/plain", value: "" });
      }

      let res: Response;
      try {
        res = await fetchImpl(`${baseUrl}/v3/mail/send`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${options.apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            personalizations: [{ to: [{ email: message.to }] }],
            from: { email: stripName(from) },
            subject: message.subject,
            content,
            ...(replyTo ? { reply_to: { email: stripName(replyTo) } } : {}),
          }),
        });
      } catch (err) {
        throw new EmailSendError("SendGrid request failed.", err);
      }

      if (!res.ok) {
        const detail = await safeText(res);
        throw new EmailSendError(`SendGrid responded ${res.status}: ${detail}`);
      }

      // SendGrid returns the message id in the X-Message-Id header.
      const id = res.headers.get("x-message-id") ?? undefined;
      return { id, provider: "sendgrid" };
    },
  };
}

/** SendGrid's `from.email` must be a bare address; strip a "Name <addr>" wrapper. */
function stripName(address: string): string {
  const match = address.match(/<([^>]+)>/);
  return match ? match[1]! : address.trim();
}

async function safeText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return "<no body>";
  }
}
