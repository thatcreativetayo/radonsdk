/**
 * Pluggable email transport.
 *
 * Any email service implements this one method. The auth providers (email code,
 * magic link, password reset) all deliver mail through an `EmailSender`, so a
 * consumer swaps transports without touching provider logic.
 *
 * Built-in implementations live in separate modules so you only pull in what
 * you use:
 *   - `radon/senders/resend`    (default; via the Resend HTTP API)
 *   - `radon/senders/sendgrid`  (via the SendGrid v3 HTTP API)
 *   - `radon/senders/postmark`  (via the Postmark HTTP API)
 *   - `radon/senders/ses`       (via the AWS SDK)
 */
export interface EmailSender {
  send(message: EmailMessage): Promise<SendResult>;
}

export interface EmailMessage {
  /** Recipient address. */
  to: string;
  subject: string;
  /** HTML body. At least one of `html` / `text` should be present. */
  html?: string;
  /** Plain-text body / fallback. */
  text?: string;
  /**
   * Sender address. Optional here because most senders are constructed with a
   * default `from`; when set, it overrides that default for this message.
   */
  from?: string;
  replyTo?: string;
}

export interface SendResult {
  /** Provider-assigned message id, when the transport returns one. */
  id?: string;
  /** The transport that handled the send (e.g. "resend"). */
  provider: string;
}

/** Options shared by every built-in sender. */
export interface BaseSenderOptions {
  /** Default From address, e.g. "Acme <auth@acme.com>". Required unless every message sets `from`. */
  from?: string;
  /** Optional default Reply-To. */
  replyTo?: string;
  /**
   * Injectable fetch, primarily for testing the HTTP-based senders. Defaults to
   * the global `fetch` (Node 18+).
   */
  fetch?: typeof fetch;
}

/** Resolve the effective From address for a message, or throw a clear error. */
export function resolveFrom(
  message: EmailMessage,
  defaultFrom: string | undefined,
): string {
  const from = message.from ?? defaultFrom;
  if (!from) {
    throw new Error(
      "No `from` address configured. Pass `from` to the sender factory or on the message.",
    );
  }
  return from;
}

/** Get a fetch implementation, defaulting to the global one. */
export function getFetch(custom?: typeof fetch): typeof fetch {
  const f = custom ?? globalThis.fetch;
  if (!f) {
    throw new Error(
      "No global `fetch` available. Use Node 18+ or pass a `fetch` implementation to the sender.",
    );
  }
  return f;
}
