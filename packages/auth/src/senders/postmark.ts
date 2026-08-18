import { EmailSendError } from "../errors.js";
import {
  type BaseSenderOptions,
  type EmailMessage,
  type EmailSender,
  type SendResult,
  getFetch,
  resolveFrom,
} from "./types.js";

export interface PostmarkSenderOptions extends BaseSenderOptions {
  /** Postmark Server API token. */
  serverToken: string;
  /** Optional Postmark message stream. Defaults to "outbound". */
  messageStream?: string;
  baseUrl?: string;
}

/**
 * Postmark email sender.
 *
 * Uses the Postmark HTTP API via `fetch` (no SDK dependency).
 *
 * @example
 * const send = postmarkSender({ serverToken: process.env.POSTMARK_TOKEN!, from: "auth@acme.com" });
 */
export function postmarkSender(options: PostmarkSenderOptions): EmailSender {
  const fetchImpl = getFetch(options.fetch);
  const baseUrl = options.baseUrl ?? "https://api.postmarkapp.com";

  return {
    async send(message: EmailMessage): Promise<SendResult> {
      const from = resolveFrom(message, options.from);
      const replyTo = message.replyTo ?? options.replyTo;

      let res: Response;
      try {
        res = await fetchImpl(`${baseUrl}/email`, {
          method: "POST",
          headers: {
            "X-Postmark-Server-Token": options.serverToken,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({
            From: from,
            To: message.to,
            Subject: message.subject,
            HtmlBody: message.html,
            TextBody: message.text,
            ReplyTo: replyTo,
            MessageStream: options.messageStream ?? "outbound",
          }),
        });
      } catch (err) {
        throw new EmailSendError("Postmark request failed.", err);
      }

      const body = (await res.json().catch(() => ({}))) as {
        MessageID?: string;
        Message?: string;
        ErrorCode?: number;
      };

      // Postmark signals errors with a non-zero ErrorCode (often with HTTP 422).
      if (!res.ok || (body.ErrorCode && body.ErrorCode !== 0)) {
        throw new EmailSendError(
          `Postmark error ${body.ErrorCode ?? res.status}: ${body.Message ?? "unknown"}`,
        );
      }

      return { id: body.MessageID, provider: "postmark" };
    },
  };
}
