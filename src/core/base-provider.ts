import { SendError, UnsupportedOperationError } from "../errors.js";
import { HttpClient } from "./http.js";
import type { EmailProvider, ProviderCapabilities, ProviderContext } from "./provider.js";
import type {
  Address,
  BatchResult,
  EmailEvent,
  EmailMessage,
  SendResult,
  WebhookRequest,
} from "./types.js";

/**
 * Optional convenience base every built-in adapter extends. It is NOT part of
 * the public contract — an external provider can implement {@link EmailProvider}
 * directly — but it removes the repetitive parts: reading credentials from
 * options-then-env, defaulting the From address, building an {@link HttpClient},
 * and throwing the correct typed error for operations the provider genuinely
 * can't do (so nobody is ever tempted to leave a bare `throw new Error(...)`).
 */
export abstract class BaseProvider implements EmailProvider {
  abstract readonly name: string;
  abstract readonly capabilities: ProviderCapabilities;

  protected readonly options: Record<string, unknown>;
  protected readonly defaultFrom?: string;
  protected readonly fetchImpl: typeof fetch;
  protected readonly now: () => Date;

  constructor(protected readonly ctx: ProviderContext) {
    this.options = ctx.options;
    this.defaultFrom = ctx.defaultFrom;
    this.fetchImpl = ctx.fetch;
    this.now = ctx.now;
  }

  /**
   * Read a required credential from the provider options, then from the
   * `RADON_<SLUG>_<KEY>` env var. Throws a clear error listing both sources if
   * neither is set. Credentials are never persisted by Radon.
   */
  protected credential(key: string, envKey?: string): string {
    const fromOptions = this.options[key];
    if (typeof fromOptions === "string" && fromOptions) return fromOptions;
    const env = envKey ?? `RADON_${this.name.toUpperCase()}_${camelToScreamingSnake(key)}`;
    const fromEnv = process.env[env];
    if (fromEnv) return fromEnv;
    throw new UnsupportedOperationError(
      this.name,
      "authenticate",
      `Missing credential "${key}". Set it in the provider config or the ${env} environment variable.`,
    );
  }

  /** Optional credential — returns undefined instead of throwing when absent. */
  protected optionalCredential(key: string, envKey?: string): string | undefined {
    const fromOptions = this.options[key];
    if (typeof fromOptions === "string" && fromOptions) return fromOptions;
    const env = envKey ?? `RADON_${this.name.toUpperCase()}_${camelToScreamingSnake(key)}`;
    return process.env[env] || undefined;
  }

  /** The configured webhook secret (options.webhookSecret or RADON_<SLUG>_WEBHOOK_SECRET). */
  protected webhookSecret(): string | undefined {
    return this.optionalCredential("webhookSecret");
  }

  /** Build an {@link HttpClient} bound to this provider's name and a base URL. */
  protected http(baseUrl: string, headers: Record<string, string> = {}): HttpClient {
    return new HttpClient(this.name, baseUrl, this.fetchImpl, headers);
  }

  /**
   * Resolve the effective From address for a message: the message's own `from`,
   * else the SDK's configured `defaultFrom`. Throws a clear {@link SendError}
   * when neither is set (every provider needs a sender).
   */
  protected resolveFrom(message: EmailMessage): Address {
    const from = message.from ?? this.defaultFrom;
    if (!from) {
      throw new SendError(
        "No `from` address configured. Set `defaultFrom` in the RadonEmail config or `from` on the message.",
        { provider: this.name },
      );
    }
    return from;
  }

  // ── Every provider must implement this. ────────────────────────────────────
  abstract send(message: EmailMessage): Promise<SendResult>;

  // ── Optional operations default to a typed "unsupported" throw. Adapters ──
  //    that DO support them override these (and set the capability flag true). ─
  sendBatch(_messages: EmailMessage[]): Promise<BatchResult> {
    throw new UnsupportedOperationError(
      this.name,
      "sendBatch",
      "This provider has no native bulk endpoint; the SDK will send sequentially.",
    );
  }

  parseWebhook(
    _request: WebhookRequest,
    _secret?: string,
  ): EmailEvent[] | Promise<EmailEvent[]> {
    throw new UnsupportedOperationError(this.name, "parseWebhook");
  }

  /** The escape hatch. Overridden by adapters that expose a native client/context. */
  native(): unknown {
    throw new UnsupportedOperationError(
      this.name,
      "native",
      "This provider does not expose a native client; use `providerOptions` on a message instead.",
    );
  }
}

/** `apiKey` → `API_KEY`, `secretKey` → `SECRET_KEY`. */
function camelToScreamingSnake(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[-\s]+/g, "_")
    .toUpperCase();
}
