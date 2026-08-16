import { UnsupportedOperationError } from "../errors.js";
import { HttpClient } from "./http.js";
import type {
  CancelSubscriptionOptions,
  PaymentProvider,
  ProviderCapabilities,
  ProviderContext,
} from "./provider.js";
import type {
  ChargeInput,
  ChargeResult,
  Metadata,
  NormalizedEvent,
  RefundInput,
  RefundResult,
  SubscriptionInput,
  SubscriptionResult,
  WebhookRequest,
} from "./types.js";

/**
 * Optional convenience base every built-in adapter extends. It is NOT part of
 * the public contract — an external provider can implement {@link PaymentProvider}
 * directly — but it removes the repetitive parts: reading credentials from
 * options-then-env, defaulting capabilities, and throwing the correct typed
 * error for operations the provider genuinely can't do (so nobody is ever
 * tempted to leave a bare `throw new Error("not implemented")`).
 */
export abstract class BaseProvider implements PaymentProvider {
  abstract readonly name: string;
  abstract readonly capabilities: ProviderCapabilities;

  protected readonly mode: ProviderContext["mode"];
  protected readonly options: Record<string, unknown>;
  protected readonly fetchImpl: typeof fetch;
  protected readonly now: () => Date;

  constructor(protected readonly ctx: ProviderContext) {
    this.mode = ctx.mode;
    this.options = ctx.options;
    this.fetchImpl = ctx.fetch;
    this.now = ctx.now;
  }

  /** True when running against sandbox credentials/endpoints. */
  protected get isTest(): boolean {
    return this.mode === "test";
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

  // ── Every provider must implement these. ──────────────────────────────────
  abstract charge(input: ChargeInput): Promise<ChargeResult>;
  abstract refund(input: RefundInput): Promise<RefundResult>;
  abstract parseWebhook(
    request: WebhookRequest,
    secret?: string,
  ): NormalizedEvent | Promise<NormalizedEvent>;

  // ── Optional operations default to a typed "unsupported" throw. Adapters ──
  //    that DO support them override these (and set the capability flag true). ─
  retrieveCharge(_id: string): Promise<ChargeResult> {
    throw new UnsupportedOperationError(this.name, "retrieveCharge");
  }
  createSubscription(_input: SubscriptionInput): Promise<SubscriptionResult> {
    throw new UnsupportedOperationError(this.name, "createSubscription");
  }
  cancelSubscription(_id: string, _options?: CancelSubscriptionOptions): Promise<void> {
    throw new UnsupportedOperationError(this.name, "cancelSubscription");
  }
  retrieveSubscription(_id: string): Promise<SubscriptionResult> {
    throw new UnsupportedOperationError(this.name, "retrieveSubscription");
  }

  /** Merge caller metadata with defaults into a plain object (never undefined). */
  protected meta(metadata?: Metadata): Metadata {
    return { ...(metadata ?? {}) };
  }
}

/** `apiKey` → `API_KEY`, `secretKey` → `SECRET_KEY`. */
function camelToScreamingSnake(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[-\s]+/g, "_")
    .toUpperCase();
}
