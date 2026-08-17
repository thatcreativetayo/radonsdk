import { InvalidConfigError, UnsupportedOperationError } from "../errors.js";
import type { EmailProvider } from "../core/provider.js";
import type { EmailEvent, WebhookRequest } from "../core/types.js";
import type { HookRegistry, LifecycleHooks } from "../hooks/registry.js";

/** Options for {@link WebhookRouter.handle}. */
export interface HandleWebhookOptions {
  /**
   * Which provider sent this webhook. Required when more than one provider is
   * configured; optional (inferred) when exactly one is.
   */
  provider?: string;
  /** Override the provider's configured webhook secret for this call. */
  secret?: string;
  /**
   * Dispatch the normalized events to registered lifecycle hooks (`onEmailEvent`,
   * `onBounced`, …). Default true. Set false to only parse.
   */
  dispatch?: boolean;
}

/**
 * The single dev-facing webhook entry point behind `email.webhooks`.
 *
 * `handle(req)` figures out which provider the request belongs to, calls that
 * adapter's `parseWebhook` (which verifies the signature and normalizes the
 * payload), then fans the resulting {@link EmailEvent}s out to any matching
 * lifecycle hooks. Providers batch many delivery events per POST, so this returns
 * an array. Signature verification lives inside each adapter; the caller only
 * ever sees one function and one normalized event shape.
 *
 * Webhook normalization is a Pro feature — the facade verifies the license
 * before delegating here (see `RadonEmail.webhooks`).
 */
export class WebhookRouter {
  constructor(
    private readonly gate: () => void,
    private readonly getProvider: (slug: string) => Promise<EmailProvider>,
    private readonly configuredSlugs: () => string[],
    private readonly hooks: HookRegistry,
  ) {}

  /**
   * Verify + normalize an inbound webhook and (by default) dispatch its events to
   * hooks. Throws {@link WebhookSignatureError} if the signature fails — treat any
   * throw as "reject the request with 400", and returned events as "respond 200".
   */
  async handle(
    request: WebhookRequest,
    options: HandleWebhookOptions = {},
  ): Promise<EmailEvent[]> {
    this.gate(); // webhook normalization is a Pro feature — throws LicenseRequiredError if unlicensed
    const slug = options.provider ?? this.inferProvider();
    const provider = await this.getProvider(slug);
    if (!provider.parseWebhook) {
      throw new UnsupportedOperationError(provider.name, "parseWebhook");
    }
    const events = await provider.parseWebhook(request, options.secret);

    if (options.dispatch !== false) {
      for (const event of events) await this.dispatch(event);
    }
    return events;
  }

  /** Fan a normalized event out to the type-specific hook and the catch-all. */
  private async dispatch(event: EmailEvent): Promise<void> {
    const map: Partial<Record<EmailEvent["type"], keyof LifecycleHooks>> = {
      bounced: "onBounced",
      complained: "onComplained",
      unsubscribed: "onUnsubscribed",
    };
    const specific = map[event.type];
    if (specific) await this.hooks.emit(specific, event as never);
    await this.hooks.emit("onEmailEvent", event);
  }

  private inferProvider(): string {
    const slugs = this.configuredSlugs();
    if (slugs.length === 1) return slugs[0]!;
    throw new InvalidConfigError(
      `Multiple providers are configured (${slugs.join(", ")}). ` +
        `Pass { provider } to webhooks.handle() so Radon knows which adapter should verify this request.`,
    );
  }
}
