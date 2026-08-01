import { EmailSendError } from "../errors.js";
import {
  type BaseSenderOptions,
  type EmailMessage,
  type EmailSender,
  type SendResult,
  getFetch,
  resolveFrom,
} from "./types.js";

export interface ResendSenderOptions extends BaseSenderOptions {
  /** Resend API key (starts with "re_"). */
  apiKey: string;
  /** Override the API base URL (for testing/self-host). */
  baseUrl?: string;
}

/**
 * Resend email sender — the default transport.
 *
 * Talks to the Resend HTTP API directly with `fetch`, so no SDK dependency is
 * required. Get an API key at https://resend.com.
 *
 * @example
 * const send = resendSender({ apiKey: process.env.RESEND_API_KEY!, from: "Acme <auth@acme.com>" });
 */
export function resendSender(options: ResendSenderOptions): EmailSender {
  const fetchImpl = getFetch(options.fetch);
  const baseUrl = options.baseUrl ?? "https://api.resend.com";

  return {
    async send(message: EmailMessage): Promise<SendResult> {
      const from = resolveFrom(message, options.from);
      const replyTo = message.replyTo ?? options.replyTo;

      let res: Response;
      try {
        res = await fetchImpl(`${baseUrl}/emails`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${options.apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            from,
            to: message.to,
            subject: message.subject,
            html: message.html,
            text: message.text,
            reply_to: replyTo,
          }),
        });
      } catch (err) {
        throw new EmailSendError("Resend request failed.", err);
      }

      if (!res.ok) {
        const detail = await safeText(res);
        throw new EmailSendError(
          `Resend responded ${res.status}: ${detail}`,
        );
      }

      const body = (await res.json().catch(() => ({}))) as { id?: string };
      return { id: body.id, provider: "resend" };
    },
  };
}

async function safeText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return "<no body>";
  }
}
