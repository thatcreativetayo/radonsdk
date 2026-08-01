import { EmailSendError } from "../errors.js";
import {
  type EmailMessage,
  type EmailSender,
  type SendResult,
  resolveFrom,
} from "./types.js";

/**
 * Structural type for the AWS SESv2 client's `send` method. We type it locally
 * so this module never needs `@aws-sdk/client-sesv2` at build time — the SDK is
 * an optional peer dependency, dynamically imported only when this sender is
 * constructed without an injected client.
 */
export interface Sesv2Client {
  send(command: unknown): Promise<{ MessageId?: string }>;
}

export interface SesSenderOptions {
  /** Default From address. Required unless every message sets `from`. */
  from?: string;
  replyTo?: string;
  /**
   * An existing `SESv2Client` instance. If provided, no SDK import happens and
   * `region`/`credentials` are ignored.
   */
  client?: Sesv2Client;
  /** AWS region, used to construct a client when `client` is not provided. */
  region?: string;
  /** Optional explicit credentials; otherwise the SDK's default chain is used. */
  credentials?: { accessKeyId: string; secretAccessKey: string; sessionToken?: string };
}

/**
 * AWS SES email sender (via `@aws-sdk/client-sesv2`).
 *
 * SES uses SigV4 request signing, so this sender delegates to the official AWS
 * SDK rather than hand-rolling the signature. The SDK is loaded lazily: install
 * `@aws-sdk/client-sesv2` only if you use this sender.
 *
 * @example
 * const send = sesSender({ region: "us-east-1", from: "auth@acme.com" });
 * // or inject a pre-configured client:
 * const send = sesSender({ client: new SESv2Client({ region }), from: "auth@acme.com" });
 */
export function sesSender(options: SesSenderOptions): EmailSender {
  // Lazily resolved (and cached) so construction stays synchronous.
  let clientPromise: Promise<{ client: Sesv2Client; SendEmailCommand: new (input: unknown) => unknown }> | null =
    null;

  async function resolveClient() {
    if (!clientPromise) {
      clientPromise = (async () => {
        // @ts-ignore optional peer dependency, resolved at runtime only
        const mod: any = await import("@aws-sdk/client-sesv2").catch(() => {
          throw new EmailSendError(
            'The "@aws-sdk/client-sesv2" package is required for the SES sender. Run `npm install @aws-sdk/client-sesv2`.',
          );
        });
        const client: Sesv2Client =
          options.client ??
          new mod.SESv2Client({
            ...(options.region ? { region: options.region } : {}),
            ...(options.credentials ? { credentials: options.credentials } : {}),
          });
        return { client, SendEmailCommand: mod.SendEmailCommand };
      })();
    }
    return clientPromise;
  }

  return {
    async send(message: EmailMessage): Promise<SendResult> {
      const from = resolveFrom(message, options.from);
      const replyTo = message.replyTo ?? options.replyTo;
      const { client, SendEmailCommand } = await resolveClient();

      const body: Record<string, unknown> = {};
      if (message.html) body.Html = { Data: message.html, Charset: "UTF-8" };
      if (message.text) body.Text = { Data: message.text, Charset: "UTF-8" };

      const command = new SendEmailCommand({
        FromEmailAddress: from,
        Destination: { ToAddresses: [message.to] },
        ...(replyTo ? { ReplyToAddresses: [replyTo] } : {}),
        Content: {
          Simple: {
            Subject: { Data: message.subject, Charset: "UTF-8" },
            Body: body,
          },
        },
      });

      try {
        const res = await client.send(command);
        return { id: res.MessageId, provider: "ses" };
      } catch (err) {
        throw new EmailSendError("SES send failed.", err);
      }
    },
  };
}
