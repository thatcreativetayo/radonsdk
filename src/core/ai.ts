import { registerBuiltins } from "../builtins.js";
import {
  InvalidConfigError,
  LicenseRequiredError,
  ProviderNotConfiguredError,
  UnsupportedOperationError,
} from "../errors.js";
import { LicenseClient } from "../pro/license.js";
import { getFetch, type HttpClient } from "./http.js";
import type { ModelProvider } from "./provider.js";
import { getProviderLoader } from "./registry.js";
import { ChatStream, type RawStreamEvent } from "./stream.js";
import { isProProvider, PRO_FEATURES, type ProFeature } from "./tiers.js";
import type { RadonAIConfig } from "./config.js";
import type { ChatMessage, ChatOptions, ChatResult, EmbedOptions, EmbedResult } from "./types.js";

/**
 * The top-level SDK — the primary public API of `@radonsdk/ai`.
 *
 * Configure the providers you use; call `chat()` / `stream()` / `embed()` against
 * a single unified shape. Switching providers is a config change, never a code
 * change. One tool schema works across every provider; streaming is normalized;
 * and `native()` / `rawClient()` drop you into raw provider functionality when
 * you need something Radon hasn't wrapped.
 *
 * @example
 * const ai = new RadonAI({
 *   providers: { openai: {}, anthropic: {} }, // keys from RADON_OPENAI_API_KEY, etc.
 *   defaultProvider: "openai",
 * });
 *
 * const res = await ai.chat({
 *   messages: [{ role: "user", content: "Say hi in one word." }],
 * });
 * console.log(res.content);
 *
 * // Same code, different provider — a config/option change:
 * await ai.chat({ messages, provider: "anthropic" });
 */
export class RadonAI {
  private readonly config: RadonAIConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;

  /** Cache of instantiated providers, keyed by slug (lazy-loaded on first use). */
  private readonly instances = new Map<string, Promise<ModelProvider>>();
  private readonly configuredSlugs: string[];

  /** Pro-license state. `proConfigured` is true when any configured provider is Pro. */
  private readonly licenseClient?: LicenseClient;
  private readonly proConfigured: boolean;
  private licensed = false;

  constructor(config: RadonAIConfig) {
    // Ensure the built-in adapters are registered before any provider resolves.
    // Custom registrations via registerProvider() still take precedence.
    registerBuiltins();

    this.config = config;
    this.fetchImpl = getFetch(config.fetch);
    this.now = config.now ?? (() => new Date());

    this.configuredSlugs = Object.keys(config.providers).map((s) => s.toLowerCase());
    if (this.configuredSlugs.length === 0) {
      throw new InvalidConfigError(
        "No providers configured. Add at least one to the `providers` config, e.g. { openai: {} }.",
      );
    }

    this.proConfigured = this.configuredSlugs.some(isProProvider);

    // Create the license client whenever a key is present — not only when a Pro
    // *provider* is configured — because Pro *features* (embeddings, vision,
    // structured output, fallback) can be used on the Free providers too, and
    // they also require a verified license.
    const licenseKey = config.license?.key ?? config.licenseKey ?? process.env.RADON_LICENSE_KEY;
    if (licenseKey) {
      this.licenseClient = new LicenseClient({
        licenseKey,
        verifyUrl: config.license?.verifyUrl,
        watermark: config.license?.watermark,
        fetch: config.license?.fetch ?? config.fetch,
      });
    }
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

  /** The configured provider slugs. */
  get configuredProviders(): string[] {
    return [...this.configuredSlugs];
  }

  /**
   * Verify the Pro license (if a license key is set or a Pro provider is
   * configured), then eagerly load and initialize every configured provider
   * (running each adapter's `init()`) so misconfiguration fails fast at boot.
   *
   * Throws {@link LicenseRequiredError} if a Pro provider is configured without a
   * license key, or {@link LicenseInvalidError} if verification fails. A
   * Free-only setup with no Pro features needs no license and may skip `init()`
   * entirely (providers load lazily on first use).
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

  /**
   * Get (lazy-load, construct, `init()`, and cache) a configured provider by
   * slug. The adapter module is only imported the first time it's needed. Pro
   * providers require a license verified via `init()`.
   */
  provider(slug?: string): Promise<ModelProvider> {
    const key = this.assertConfigured(slug);
    // Gate: Pro providers only resolve once a license has been verified in init().
    if (isProProvider(key) && !this.licensed) throw new LicenseRequiredError(key);

    const existing = this.instances.get(key);
    if (existing) return existing;

    const created = this.loadProvider(key);
    this.instances.set(key, created);
    return created;
  }

  private async loadProvider(slug: string): Promise<ModelProvider> {
    const loader = getProviderLoader(slug);
    const Ctor = await loader();
    const instance = new Ctor({
      options: (this.config.providers[slug] ?? {}) as Record<string, unknown>,
      fetch: this.fetchImpl,
      now: this.now,
    });
    if (instance.init) await instance.init();
    return instance;
  }

  /** Validate + normalize a slug against the configured providers. */
  private assertConfigured(slug?: string): string {
    const key = (slug ?? this.defaultProvider).toLowerCase();
    if (!this.configuredSlugs.includes(key)) throw new ProviderNotConfiguredError(key);
    return key;
  }

  // ─── operations ─────────────────────────────────────────────────────────────

  /**
   * Run a chat completion against the unified shape. Honors `options.provider`,
   * and — as a Pro feature — `options.fallback` (try backup providers in order if
   * the primary fails). Feature gates (vision, structured output, fallback) are
   * checked before dispatch.
   */
  async chat(options: ChatOptions): Promise<ChatResult> {
    this.assertFeatureGates(options);

    const chain = [this.assertConfigured(options.provider), ...(options.fallback ?? [])];
    let lastError: unknown;
    for (const slug of chain) {
      try {
        const provider = await this.provider(slug);
        return await provider.chat(options);
      } catch (err) {
        lastError = err;
        // A license/config problem won't be fixed by trying another provider.
        if (err instanceof LicenseRequiredError || err instanceof InvalidConfigError) throw err;
      }
    }
    throw lastError;
  }

  /**
   * Stream a chat completion. Returns a {@link ChatStream} you can `for await`
   * over (text + tool-call deltas + a terminal assembled result) or call
   * `.final()` / `.textStream()` on. Feature gates are checked synchronously.
   *
   * Note: `options.fallback` is honored by {@link chat} only — a stream commits to
   * a single provider (its primary/`provider`).
   */
  stream(options: ChatOptions): ChatStream {
    this.assertFeatureGates(options);
    const slug = this.assertConfigured(options.provider);
    // Immediate, ergonomic error for a Pro provider used before init().
    if (isProProvider(slug) && !this.licensed) throw new LicenseRequiredError(slug);
    return new ChatStream(slug, options.model ?? "", this.streamSource(slug, options));
  }

  /** Async source feeding a {@link ChatStream}: resolve the provider, then delegate. */
  private async *streamSource(slug: string, options: ChatOptions): AsyncGenerator<RawStreamEvent> {
    const provider = await this.provider(slug);
    if (!provider.capabilities.streaming || !provider.streamChat) {
      throw new UnsupportedOperationError(slug, "streamChat");
    }
    yield* provider.streamChat(options);
  }

  /**
   * Produce embeddings (Pro feature). Throws {@link UnsupportedOperationError}
   * for providers without a native embeddings endpoint (Anthropic, Groq, …) —
   * see `provider.capabilities.embeddings` and DEFERRED.md.
   */
  async embed(options: EmbedOptions): Promise<EmbedResult> {
    this.assertFeatureLicensed("embeddings");
    const slug = this.assertConfigured(options.provider);
    const provider = await this.provider(slug);
    if (!provider.capabilities.embeddings || !provider.embed) {
      throw new UnsupportedOperationError(slug, "embed", "This provider has no embeddings API.");
    }
    return provider.embed(options);
  }

  // ─── escape hatches ───────────────────────────────────────────────────────────

  /**
   * The official provider SDK client (e.g. an `OpenAI` / `Anthropic` instance),
   * preconfigured with the same credentials Radon uses. Requires the provider's
   * optional peer dependency to be installed — throws
   * {@link NativeClientUnavailableError} with an install hint otherwise.
   */
  async native<T = unknown>(slug?: string): Promise<T> {
    const provider = await this.provider(slug);
    return provider.native<T>();
  }

  /** A preconfigured {@link HttpClient} for a provider (zero-install escape hatch). */
  async rawClient(slug?: string): Promise<HttpClient> {
    const provider = await this.provider(slug);
    return provider.rawClient();
  }

  // ─── gating helpers ─────────────────────────────────────────────────────────

  /** Enforce all applicable Pro-feature gates for a chat/stream request. */
  private assertFeatureGates(options: ChatOptions): void {
    if (options.responseFormat !== undefined && options.responseFormat !== "text") {
      this.assertFeatureLicensed("structuredOutput");
    }
    if (hasImageInput(options.messages)) {
      this.assertFeatureLicensed("vision");
    }
    if (options.fallback?.length) {
      this.assertFeatureLicensed("fallback");
    }
  }

  /** The feature-level half of the two-level gate: block Pro features until licensed. */
  private assertFeatureLicensed(feature: ProFeature): void {
    if (!this.licensed) throw new LicenseRequiredError(PRO_FEATURES[feature]);
  }
}

/** Convenience factory. Equivalent to `new RadonAI(config)`. */
export function createAI(config: RadonAIConfig): RadonAI {
  return new RadonAI(config);
}

/** True when any message carries an image content part (multimodal input). */
function hasImageInput(messages: ChatMessage[]): boolean {
  return messages.some(
    (m) => Array.isArray(m.content) && m.content.some((p) => p.type === "image"),
  );
}
