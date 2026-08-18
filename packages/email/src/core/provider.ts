import type {
  BatchResult,
  EmailEvent,
  EmailMessage,
  SendResult,
  WebhookRequest,
} from "./types.js";

/**
 * What a provider can and can't do. Every adapter declares this statically so
 * callers (and the SDK facade) can introspect before calling — and so the "no
 * silent stubs" rule is enforceable: if `capabilities.batch` is false, the
 * facade sends sequentially instead of pretending a bulk endpoint exists, and if
 * `capabilities.webhooks` is false, `parseWebhook` throws a typed
 * `UnsupportedOperationError` rather than a bare `throw new Error(...)`.
 */
export interface ProviderCapabilities {
  /** Can send a single message. True for every provider (it's the reason they exist). */
  send: boolean;
  /** Has a native bulk-send endpoint (else the facade falls back to sequential). */
  batch: boolean;
  /** Has a native stored-template system (exposed via the escape hatch, not reimplemented). */
  templates: boolean;
  /** Supports file attachments. */
  attachments: boolean;
  /** Radon can parse & normalize this provider's delivery webhooks into {@link EmailEvent}s. */
  webhooks: boolean;
  /**
   * Radon cryptographically verifies this provider's webhook signatures before
   * normalizing (HMAC / ECDSA / SNS-RSA / Svix). When false but `webhooks` is
   * true, the provider ships no body signature — Radon still normalizes the
   * payload, but the consumer must secure the endpoint (e.g. a secret path or
   * basic auth), since there's nothing to verify. When there's no webhook at all,
   * both are false.
   */
  webhookSignature: boolean;
  /** Supports tags / categories on a message. */
  tags: boolean;
  /** Supports scheduling a send for a future time (`sendAt`). */
  scheduling: boolean;
  /** Supports CC recipients. */
  cc: boolean;
  /** Supports BCC recipients. */
  bcc: boolean;
  /** Supports a Reply-To address. */
  replyTo: boolean;
}

/**
 * Everything the registry hands an adapter at construction time. Adapters read
 * their credentials from `options` first, then fall back to `RADON_<SLUG>_*` env
 * vars — Radon never stores or manages provider secrets itself (same philosophy
 * as `@radonsdk/auth`). `fetch`/`now` are injectable for testing.
 */
export interface ProviderContext {
  /** Provider-specific options from the app's `providers` config block. */
  options: Record<string, unknown>;
  /** A default From address configured on the SDK, applied when a message omits one. */
  defaultFrom?: string;
  /** Fetch implementation (defaults to global fetch). */
  fetch: typeof fetch;
  /** Clock, injectable for deterministic tests. */
  now: () => Date;
}

/** The shape of an adapter class the registry can construct. */
export interface ProviderConstructor {
  new (context: ProviderContext): EmailProvider;
}

/**
 * THE interface. All 16 built-in adapters — and any bring-your-own provider —
 * implement exactly this. Provider-specific quirks are absorbed inside the
 * adapter; they never leak onto the public API.
 *
 * Required everywhere: `send`, and the `name` / `capabilities` descriptors.
 * `sendBatch`, `parseWebhook`, and `native` are optional because they're
 * genuinely universal only for some providers — an adapter that lacks a native
 * batch endpoint simply omits `sendBatch` (the facade sends sequentially), and
 * one without signed webhooks omits `parseWebhook` (the facade raises a clear
 * `UnsupportedOperationError`). Every gap is reflected in `capabilities`.
 */
export interface EmailProvider {
  /** Stable slug, e.g. "resend", "sendgrid", "termii". Matches the config key. */
  readonly name: string;
  /** Static capability descriptor (see {@link ProviderCapabilities}). */
  readonly capabilities: ProviderCapabilities;

  /** Optional one-time async setup (validate creds, fetch an auth token). */
  init?(): Promise<void>;

  // ── sending ─────────────────────────────────────────────────────────────
  /** Send a single message. The message is already template-interpolated by the facade. */
  send(message: EmailMessage): Promise<SendResult>;
  /**
   * Send many messages via the provider's native bulk endpoint. Only present
   * when `capabilities.batch` is true; otherwise the facade sends sequentially.
   */
  sendBatch?(messages: EmailMessage[]): Promise<BatchResult>;

  // ── webhooks ──────────────────────────────────────────────────────────────
  /**
   * Verify the signature on a raw delivery webhook and normalize it into zero or
   * more {@link EmailEvent}s (providers batch many events per POST). Throws
   * {@link WebhookSignatureError} if the signature doesn't verify — callers must
   * treat a throw as "reject the request". `secret` overrides the adapter's
   * configured webhook secret. Only present when `capabilities.webhooks` is true.
   */
  parseWebhook?(
    request: WebhookRequest,
    secret?: string,
  ): EmailEvent[] | Promise<EmailEvent[]>;

  // ── escape hatch ──────────────────────────────────────────────────────────
  /**
   * Return the provider's own configured client/context for anything the unified
   * API doesn't cover (native template calls, provider-specific endpoints). This
   * is the documented escape hatch; using it ties code to one provider.
   */
  native?(): unknown;
}
