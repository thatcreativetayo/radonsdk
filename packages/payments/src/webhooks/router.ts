import { InvalidConfigError } from "../errors.js";
import type { PaymentProvider } from "../core/provider.js";
import type { NormalizedEvent, WebhookRequest } from "../core/types.js";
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
   * Dispatch the normalized event to registered lifecycle hooks
   * (`onPaymentSucceeded`, etc.). Default true. Set false to only parse.
   */
  dispatch?: boolean;
}

/**
 * The single dev-facing webhook entry point behind `payments.webhooks`.
 *
 * `handle(req)` figures out which provider the request belongs to, calls that
 * adapter's `parseWebhook` (which verifies the signature and normalizes the
 * payload), then fans the resulting {@link NormalizedEvent} out to any matching
 * lifecycle hooks. Signature verification lives inside each adapter; the caller
 * only ever sees one function and one normalized event shape.
 */
export class WebhookRouter {
  constructor(
    private readonly getProvider: (slug: string) => Promise<PaymentProvider>,
    private readonly configuredSlugs: () => string[],
    private readonly hooks: HookRegistry,
  ) {}

  /**
   * Verify + normalize an inbound webhook and (by default) dispatch it to hooks.
   * Throws {@link WebhookSignatureError} if the signature fails — treat any throw
   * as "reject the request with 400", and a returned event as "respond 200".
   */
  async handle(
    request: WebhookRequest,
    options: HandleWebhookOptions = {},
  ): Promise<NormalizedEvent> {
    const slug = options.provider ?? this.inferProvider();
    const provider = await this.getProvider(slug);
    const event = await provider.parseWebhook(request, options.secret);

    if (options.dispatch !== false) await this.dispatch(event);
    return event;
  }

  /** Fan a normalized event out to the type-specific hook and the catch-all. */
  private async dispatch(event: NormalizedEvent): Promise<void> {
    const map: Partial<Record<NormalizedEvent["type"], keyof LifecycleHooks>> = {
      "dispute.opened": "onDisputeOpened",
      "invoice.paid": "onInvoicePaid",
    };
    const specific = map[event.type];
    if (specific) await this.hooks.emit(specific, event as never);
    await this.hooks.emit("onWebhookEvent", event);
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
