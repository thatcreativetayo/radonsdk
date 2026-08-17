import {
  InvalidConfigError,
  LicenseRequiredError,
  ProviderNotConfiguredError,
} from "../errors.js";
import { registerBuiltins } from "../builtins.js";
import { HookRegistry } from "../hooks/registry.js";
import type { LifecycleHooks, Plugin, SendMiddleware } from "../hooks/registry.js";
import { WebhookRouter } from "../webhooks/router.js";
import type { HandleWebhookOptions } from "../webhooks/router.js";
import {
  InMemoryTemplateStore,
  assertValidTemplate,
  renderTemplate,
} from "../templates/store.js";
import type { EmailTemplate, TemplateStore } from "../templates/store.js";
import { interpolateFields } from "../templates/engine.js";
import { LicenseClient } from "../pro/license.js";
import { getFetch } from "./http.js";
import { getProviderLoader } from "./registry.js";
import { isProProvider } from "./tiers.js";
import type { ProFeature } from "./tiers.js";
import type { EmailProvider, ProviderContext } from "./provider.js";
import type { RadonEmailConfig } from "./config.js";
import type { BatchResult, EmailEvent, EmailMessage, SendResult, WebhookRequest } from "./types.js";

/** Options accepted by the operation methods to target a specific provider. */
export interface OperationOptions {
  /** Provider slug to use for this call; defaults to the configured default. */
  provider?: string;
}

/**
 * The top-level SDK — the primary public API of `@radonsdk/email`.
 *
 * Configure the providers you use; call `send()` / `sendBatch()` /
 * `templates.*` / `webhooks.handle()` against a single unified shape. Switching
 * providers is a config change, never a code change.
 *
 * ## Free vs Pro (two levels)
 * - **Free providers** (`resend`, `sendgrid`, `smtp`) + a single `send()` (incl.
 *   free `{{var}}` interpolation) need **no license and no `init()`**.
 * - **Pro providers** (the other 13) require a verified license.
 * - **Pro features** — `sendBatch()`, template management, and webhook
 *   normalization — require a verified license **even on a Free provider**.
 *
 * @example
 * const email = new RadonEmail({
 *   providers: { resend: {} },      // creds come from RADON_RESEND_API_KEY
 *   defaultFrom: "Acme <hello@acme.com>",
 * });
 *
 * await email.send({
 *   to: "ada@example.com",
 *   subject: "Welcome, {{name}}!",
 *   html: "<p>Hi {{name}}</p>",
 *   variables: { name: "Ada" },
 * });
 *
 * // Same code, different provider:
 * await email.send({ to: "ada@example.com", subject: "Hi", text: "…" }, { provider: "termii" });
 */
export class RadonEmail {
  /** The single dev-facing webhook entry point (Pro feature — gated). */
  readonly webhooks: WebhookRouter;

  private readonly config: RadonEmailConfig;
  private readonly defaultFrom?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;
  private readonly hooks: HookRegistry;
  private readonly templateStore: TemplateStore;

  /** Cache of instantiated providers, keyed by slug (lazy-loaded on first use). */
  private readonly instances = new Map<string, Promise<EmailProvider>>();
  private readonly configuredSlugs: string[];

  /** Pro-license state. `proConfigured` is true when any configured provider is Pro. */
  private readonly licenseClient?: LicenseClient;
  private readonly proConfigured: boolean;
  private licensed = false;

  constructor(config: RadonEmailConfig) {
    // Ensure the built-in adapters are registered before any provider resolves.
    // Custom registrations via registerProvider() still take precedence.
    registerBuiltins();

    this.config = config;
    this.defaultFrom = config.defaultFrom;
    this.fetchImpl = getFetch(config.fetch);
    this.now = config.now ?? (() => new Date());
    this.hooks = new HookRegistry(config.onEventError);
    this.templateStore = config.templateStore ?? new InMemoryTemplateStore();

    this.configuredSlugs = Object.keys(config.providers).map((s) => s.toLowerCase());
    if (this.configuredSlugs.length === 0) {
      throw new InvalidConfigError(
        "No providers configured. Add at least one to the `providers` config, e.g. { resend: {} }.",
      );
    }

    // A Radon Pro license is required when any configured provider is Pro-gated,
    // OR when a Pro feature (batch/templates/webhooks) is used — enforced at call
    // time. We build the license client whenever a key is available so features
    // can unlock even in a Free-provider-only setup.
    this.proConfigured = this.configuredSlugs.some(isProProvider);
    const licenseKey = config.license?.key ?? config.licenseKey ?? process.env.RADON_LICENSE_KEY;
    if (licenseKey) {
      this.licenseClient = new LicenseClient({
        licenseKey,
        verifyUrl: config.license?.verifyUrl,
        watermark: config.license?.watermark,
        fetch: config.license?.fetch ?? config.fetch,
      });
    }

    this.webhooks = new WebhookRouter(
      () => this.requireLicense("webhook normalization"),
      (slug) => this.provider(slug),
      () => this.configuredSlugs,
      this.hooks,
    );
  }

  /** The provider used when a call doesn't name one. */
  get defaultProvider(): string {
    const explicit = this.config.defaultProvider?.toLowerCase();
    if (explicit) {
      if (!this.configuredSlugs.includes(explicit)) {
        throw new InvalidConfigError(
          `defaultProvider "${explicit}" is not in the configured providers (${this.configuredSlugs.join(", ")}).`,
        );
      }
      return explicit;
    }
    if (this.configuredSlugs.length === 1) return this.configuredSlugs[0]!;
    throw new InvalidConfigError(
      `Several providers are configured (${this.configuredSlugs.join(", ")}) but no \`defaultProvider\`. ` +
        `Set one, or pass { provider } to each call.`,
    );
  }

  /**
   * Verify the Pro license (if a Pro provider is configured or a license key is
   * present), then eagerly load and initialize every configured provider
   * (validating credentials and running each adapter's `init()`). Call this at
   * boot to fail fast and to unlock Pro providers and Pro features.
   *
   * Throws {@link LicenseRequiredError} if a Pro provider is configured without a
   * license key, or {@link LicenseInvalidError} if verification fails. A
   * Free-only setup that uses only single `send()` needs no license and may skip
   * `init()` entirely (providers load lazily).
   */
  async init(): Promise<void> {
    if (this.proConfigured && !this.licenseClient) {
      throw new LicenseRequiredError(this.firstProSlug());
    }
    if (this.licenseClient) {
      await this.licenseClient.verify(); // throws LicenseInvalidError on failure
      this.licensed = true;
    }
    await Promise.all(this.configuredSlugs.map((slug) => this.provider(slug)));
  }

  /** Whether the Pro tier is unlocked (a valid license was confirmed in init()). */
  get isLicensed(): boolean {
    return this.licensed;
  }

  /** The first configured Pro provider slug (for a clear error message). */
  private firstProSlug(): string {
    return this.configuredSlugs.find(isProProvider) ?? "pro";
  }

  /** Assert a Pro feature is unlocked, else throw a clear licensing error. */
  private requireLicense(feature: ProFeature): void {
    if (!this.licensed) throw new LicenseRequiredError(feature);
  }

  /**
   * Get (lazy-load, construct, `init()`, and cache) a configured provider by
   * slug. The adapter module is only imported the first time it's needed. Pro
   * providers require a license verified via `init()` — see {@link isProProvider}.
   */
  provider(slug?: string): Promise<EmailProvider> {
    const key = (slug ?? this.defaultProvider).toLowerCase();
    if (!this.configuredSlugs.includes(key)) throw new ProviderNotConfiguredError(key);
    // Gate: Pro providers only resolve once a license has been verified in init().
    if (isProProvider(key) && !this.licensed) throw new LicenseRequiredError(key);

    let existing = this.instances.get(key);
    if (existing) return existing;

    const created = this.loadProvider(key);
    this.instances.set(key, created);
    return created;
  }

  /** The escape hatch: the provider's own native client/context, if it exposes one. */
  async native(slug?: string): Promise<unknown> {
    const provider = await this.provider(slug);
    if (!provider.native) {
      throw new ProviderNotConfiguredError(`${provider.name}.native`);
    }
    return provider.native();
  }

  private async loadProvider(slug: string): Promise<EmailProvider> {
    const loader = getProviderLoader(slug);
    const Ctor = await loader();
    const context: ProviderContext = {
      options: (this.config.providers[slug] ?? {}) as Record<string, unknown>,
      defaultFrom: this.defaultFrom,
      fetch: this.fetchImpl,
      now: this.now,
    };
    const instance = new Ctor(context);
    if (instance.init) await instance.init();
    return instance;
  }

  // ─── operations ─────────────────────────────────────────────────────────

  /**
   * Send a single message. Runs registered send middleware, resolves the managed
   * template + `{{var}}` interpolation (both applied before the adapter sees the
   * message), then fires `onSent` / `onError`.
   */
  async send(message: EmailMessage, options: OperationOptions = {}): Promise<SendResult> {
    return this.hooks.runSendMiddleware(message, async (finalMessage) => {
      try {
        const prepared = await this.prepare(finalMessage);
        const provider = await this.provider(options.provider);
        const result = await provider.send(prepared);
        await this.hooks.emit("onSent", result);
        return result;
      } catch (err) {
        await this.hooks.emit("onError", err, finalMessage);
        throw err;
      }
    });
  }

  /**
   * Send many messages. **Pro feature** (requires a verified license, even on a
   * Free provider). Uses the provider's native bulk endpoint when it has one
   * (`capabilities.batch`), else falls back to sequential per-message sends — the
   * result's `batched` flag says which happened.
   */
  async sendBatch(messages: EmailMessage[], options: OperationOptions = {}): Promise<BatchResult> {
    this.requireLicense("batch sending");
    const provider = await this.provider(options.provider);
    const prepared = await Promise.all(messages.map((m) => this.prepare(m)));

    let result: BatchResult;
    if (provider.capabilities.batch && provider.sendBatch) {
      result = await provider.sendBatch(prepared);
    } else {
      // Graceful fallback: sequential sends, preserving order.
      const results: SendResult[] = [];
      for (const message of prepared) results.push(await provider.send(message));
      result = { results, batched: false };
    }
    for (const r of result.results) await this.hooks.emit("onSent", r);
    return result;
  }

  /**
   * Managed template store (**Pro feature**: managing templates requires a
   * verified license). Sends that reference a stored template (`message.template`)
   * work as long as the template exists — which required a Pro action to create.
   */
  readonly templates = {
    /** Register (or replace) a template. Pro. */
    register: async (template: EmailTemplate): Promise<void> => {
      this.requireLicense("template management");
      assertValidTemplate(template);
      await this.templateStore.set(template);
    },
    /** Update an existing template (same as register). Pro. */
    update: async (template: EmailTemplate): Promise<void> => {
      this.requireLicense("template management");
      assertValidTemplate(template);
      await this.templateStore.set(template);
    },
    /** Delete a template by id. Pro. Returns true if one was removed. */
    delete: async (id: string): Promise<boolean> => {
      this.requireLicense("template management");
      return this.templateStore.delete(id);
    },
    /** List all registered templates. Pro. */
    list: async (): Promise<EmailTemplate[]> => {
      this.requireLicense("template management");
      return this.templateStore.list();
    },
    /** Get one template by id. Pro. */
    get: async (id: string): Promise<EmailTemplate | undefined> => {
      this.requireLicense("template management");
      return this.templateStore.get(id);
    },
  };

  /**
   * Apply managed-template rendering and inline `{{var}}` interpolation to a
   * message, returning a new message the adapter can send verbatim. Inline
   * interpolation is free; using a stored template requires it to have been
   * registered (a Pro action), so no license check is needed here.
   */
  private async prepare(message: EmailMessage): Promise<EmailMessage> {
    let prepared = message;

    // 1. Managed template: load stored content, then interpolate with variables.
    if (message.template) {
      const variables = { ...(message.variables ?? {}), ...(message.template.variables ?? {}) };
      const rendered = await renderTemplate(this.templateStore, message.template.id, variables);
      prepared = {
        ...prepared,
        subject: message.subject ?? rendered.subject,
        html: message.html ?? rendered.html,
        text: message.text ?? rendered.text,
        template: undefined,
      };
    } else if (message.variables) {
      // 2. Inline interpolation over the message's own subject/html/text (free).
      const { subject, html, text } = interpolateFields(
        { subject: message.subject, html: message.html, text: message.text },
        message.variables,
      );
      prepared = { ...prepared, subject, html, text };
    }

    return prepared;
  }

  // ─── plugins / hooks ──────────────────────────────────────────────────────

  /** Install a plugin (a bundle of hooks + send middleware). */
  use(plugin: Plugin): this {
    this.hooks.use(plugin);
    return this;
  }

  /** Register a single lifecycle hook. Returns an unsubscribe function. */
  on<E extends keyof LifecycleHooks>(event: E, handler: NonNullable<LifecycleHooks[E]>): () => void {
    return this.hooks.on(event, handler);
  }

  /** Add send middleware directly (an around-style `(message, next) => …`). */
  useMiddleware(middleware: SendMiddleware): this {
    this.hooks.useMiddleware(middleware);
    return this;
  }
}

/** Convenience factory. Equivalent to `new RadonEmail(config)`. */
export function createEmail(config: RadonEmailConfig): RadonEmail {
  return new RadonEmail(config);
}

// Re-export for consumers that want the webhook-handler option type from here.
export type { HandleWebhookOptions, WebhookRequest, EmailEvent };
