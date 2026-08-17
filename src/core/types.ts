/**
 * The shared vocabulary every email adapter speaks. These types are the public
 * contract: a caller writes against `EmailMessage`/`SendResult` once and the
 * exact same code drives Resend, SendGrid, Amazon SES, or Termii. Anything a
 * specific provider needs beyond this goes in `metadata` or `providerOptions` —
 * never as a new top-level method on the public API.
 */

/** Arbitrary consumer-defined data echoed back where the provider supports it. */
export type Metadata = Record<string, unknown>;

/**
 * An email address, either bare (`"ada@example.com"`) or with a display name
 * (`{ email, name }` → `"Ada <ada@example.com>"`). Adapters normalize this to
 * whatever wire format their provider wants (see {@link formatAddress} /
 * {@link addressEmail}).
 */
export type Address = string | { email: string; name?: string };

/** One or many recipients — every `to`/`cc`/`bcc` field accepts either. */
export type Recipients = Address | Address[];

/**
 * A file attached to an email. `content` is either a base64-encoded string or a
 * Node `Buffer`; adapters encode it to the provider's expected form. Set
 * `contentId` + `disposition: "inline"` for images referenced from the HTML via
 * `cid:`.
 */
export interface Attachment {
  /** File name shown to the recipient, e.g. "invoice.pdf". */
  filename: string;
  /** File bytes — a base64 string or a Buffer. */
  content: string | Buffer;
  /** MIME type, e.g. "application/pdf". Guessed from the filename when omitted. */
  contentType?: string;
  /** Content-ID for inline embedding (referenced as `cid:<id>` in the HTML). */
  contentId?: string;
  /** "attachment" (default) or "inline" for embedded images. */
  disposition?: "attachment" | "inline";
}

/**
 * A managed-template reference. The template must have been registered in the
 * Pro template store (`email.templates.register(...)`); at send time the facade
 * loads it and interpolates `variables` into its subject/html/text. For a
 * provider's OWN native template system (SendGrid dynamic templates, etc.), use
 * `providerOptions` instead — those are exposed via the escape hatch, not
 * reimplemented here.
 */
export interface TemplateRef {
  /** Id of a template registered in the template store. */
  id: string;
  /** Variables substituted into the template's `{{placeholders}}`. */
  variables?: Record<string, unknown>;
}

export interface EmailMessage {
  /** Recipient(s). Required. */
  to: Recipients;
  /**
   * Sender address. Optional here because the SDK/adapter is usually configured
   * with a default `from`; when set, it overrides that default for this message.
   */
  from?: Address;
  cc?: Recipients;
  bcc?: Recipients;
  replyTo?: Address;
  /** Subject line. Optional only when a managed template supplies it. */
  subject?: string;
  /** HTML body. At least one of `html` / `text` / `template` should be present. */
  html?: string;
  /** Plain-text body / fallback. */
  text?: string;
  /**
   * Variables for `{{var}}` interpolation into `subject`/`html`/`text`. This is
   * the FREE, provider-agnostic template primitive — interpolation happens in
   * the facade before the adapter ever sees the message.
   */
  variables?: Record<string, unknown>;
  /**
   * A managed template to render for this send (Pro: template management). The
   * stored template's content is interpolated with `template.variables` (merged
   * over `variables`) and used as the subject/html/text.
   */
  template?: TemplateRef;
  attachments?: Attachment[];
  /** Tags / categories for analytics & webhook filtering, where the provider supports them. */
  tags?: string[];
  /** Extra MIME headers, where the provider supports custom headers. */
  headers?: Record<string, string>;
  metadata?: Metadata;
  /** Schedule the send for a future time, where the provider supports it. */
  sendAt?: Date;
  /**
   * Escape hatch for provider-specific request fields that have no home in the
   * normalized shape (e.g. a SendGrid dynamic-template id, a Mailgun tracking
   * flag). Merged into the outgoing request by the adapter. Using this ties that
   * call to one provider — documented, but discouraged.
   */
  providerOptions?: Record<string, unknown>;
}

/** Normalized send status across every provider. */
export type SendStatus =
  | "sent" // handed to the provider / accepted for immediate delivery
  | "queued" // accepted, will be delivered asynchronously
  | "scheduled"; // accepted for a future `sendAt`

export interface SendResult {
  /** The provider's message id, when it returns one (correlates to webhook events). */
  id?: string;
  provider: string;
  status: SendStatus;
  /** Recipients the provider accepted, when it reports them. */
  accepted?: string[];
  /** Recipients the provider rejected, when it reports them. */
  rejected?: string[];
  /** The untouched provider response, for fields Radon doesn't normalize. */
  raw: unknown;
}

/** Result of a batch send — one {@link SendResult} per input message, in order. */
export interface BatchResult {
  results: SendResult[];
  /**
   * True if a native bulk endpoint sent them in one request; false if the SDK
   * fell back to sequential per-message sends (the provider has no batch API).
   */
  batched: boolean;
}

// ─── normalized webhook (delivery) events ─────────────────────────────────────

/**
 * The one event vocabulary every provider's delivery webhooks collapse into. A
 * dev writes a single `switch (event.type)` and it works no matter which
 * providers are live. Provider-specific event names are mapped inside the
 * adapter's `parseWebhook`; anything Radon doesn't model maps to `type:
 * "unknown"` with the original payload preserved in `raw`.
 */
export type EmailEventType =
  | "delivered"
  | "opened"
  | "clicked"
  | "bounced" // recipient's mail server rejected it (see `bounce.type`)
  | "complained" // recipient marked it as spam
  | "unsubscribed"
  | "dropped" // provider suppressed it before sending (invalid/suppressed address)
  | "deferred" // temporary failure, provider will retry
  | "failed" // permanent send failure
  | "unknown";

export interface EmailEvent {
  /** The normalized event type — branch on this. */
  type: EmailEventType;
  /** Which provider delivered the webhook. */
  provider: string;
  /** The provider's event id, for idempotent handling / dedupe (when present). */
  id?: string;
  /** The recipient address this event concerns. */
  recipient?: string;
  /** The message id this event concerns (correlates to {@link SendResult.id}). */
  messageId?: string;
  /** For `clicked` events: the URL that was clicked. */
  url?: string;
  /** For `bounced` events: hard vs soft, plus the provider's reason string. */
  bounce?: { type?: "hard" | "soft"; reason?: string };
  /** Tags/categories the original message carried, when the provider echoes them. */
  tags?: string[];
  /** The provider's original event name, e.g. "delivery" / "open", verbatim. */
  providerEventType: string;
  /** Event time as reported by the provider, when present (else receipt time). */
  occurredAt: Date;
  /** The full, untouched provider payload for this single event. */
  raw: unknown;
}

/**
 * A framework-agnostic view of an inbound webhook request. Adapters need the raw
 * body bytes/string (signatures are computed over the exact bytes, so a parsed
 * object won't do) and the headers.
 */
export interface WebhookRequest {
  /** The raw request body EXACTLY as received — string or Buffer, never parsed. */
  body: string | Buffer;
  /** Header map with lowercase keys. */
  headers: Record<string, string | string[] | undefined>;
}

// ─── address helpers ─────────────────────────────────────────────────────────

/** Format an {@link Address} as an RFC 5322 string: `"Name <email>"` or `"email"`. */
export function formatAddress(address: Address): string {
  if (typeof address === "string") return address;
  return address.name ? `${address.name} <${address.email}>` : address.email;
}

/** Extract the bare email from an {@link Address} (drops any display name). */
export function addressEmail(address: Address): string {
  if (typeof address === "string") {
    const match = address.match(/<([^>]+)>/);
    return match ? match[1]!.trim() : address.trim();
  }
  return address.email;
}

/** Extract the display name from an {@link Address}, if any. */
export function addressName(address: Address): string | undefined {
  if (typeof address === "string") {
    const match = address.match(/^\s*"?([^"<]*?)"?\s*</);
    const name = match?.[1]?.trim();
    return name || undefined;
  }
  return address.name;
}

/** Normalize a one-or-many recipients field to an array (empty when absent). */
export function toRecipientArray(recipients: Recipients | undefined): Address[] {
  if (recipients === undefined) return [];
  return Array.isArray(recipients) ? recipients : [recipients];
}

/**
 * Get an attachment's bytes as a base64 string. A `string` `content` is assumed
 * to be base64 already (as documented on {@link Attachment}); a `Buffer` is
 * encoded. This is the form nearly every HTTP email API wants.
 */
export function attachmentBase64(content: string | Buffer): string {
  return typeof content === "string" ? content : content.toString("base64");
}

/** Guess a MIME type from a filename extension, defaulting to octet-stream. */
export function guessContentType(filename: string): string {
  const ext = filename.slice(filename.lastIndexOf(".") + 1).toLowerCase();
  return MIME_TYPES[ext] ?? "application/octet-stream";
}

const MIME_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  csv: "text/csv",
  txt: "text/plain",
  html: "text/html",
  json: "application/json",
  zip: "application/zip",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ics: "text/calendar",
};
