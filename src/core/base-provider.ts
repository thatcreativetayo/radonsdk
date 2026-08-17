import { NativeClientUnavailableError, UnsupportedOperationError } from "../errors.js";
import { HttpClient } from "./http.js";
import type { ModelProvider, ProviderCapabilities, ProviderContext } from "./provider.js";
import type { RawStreamEvent } from "./stream.js";
import type { ChatOptions, ChatResult, EmbedOptions, EmbedResult } from "./types.js";

/**
 * Optional convenience base every built-in adapter extends. It is NOT part of
 * the public contract — an external provider can implement {@link ModelProvider}
 * directly — but it removes the repetitive parts: reading credentials from
 * options-then-env, building the shared {@link HttpClient}, resolving the model,
 * the two escape hatches (`rawClient()` + `native()`), and throwing the correct
 * typed error for operations a provider genuinely can't do (so nobody is ever
 * tempted to leave a bare `throw new Error("not implemented")`).
 */
export abstract class BaseProvider implements ModelProvider {
  abstract readonly name: string;
  abstract readonly capabilities: ProviderCapabilities;
  abstract readonly defaultModel: string;

  protected readonly options: Record<string, unknown>;
  protected readonly fetchImpl: typeof fetch;
  protected readonly now: () => Date;

  private _rawClient?: HttpClient;

  constructor(protected readonly ctx: ProviderContext) {
    this.options = ctx.options;
    this.fetchImpl = ctx.fetch;
    this.now = ctx.now;
  }

  // ── credentials (options first, then RADON_<SLUG>_<KEY>) ────────────────────

  /**
   * Read a required credential from the provider options, then from the
   * `RADON_<SLUG>_<KEY>` env var. Throws a clear error listing both sources if
   * neither is set. Credentials are never persisted by Radon.
   */
  protected credential(key: string, envKey?: string): string {
    const value = this.optionalCredential(key, envKey);
    if (value) return value;
    const env = envKey ?? this.envName(key);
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
    const env = envKey ?? this.envName(key);
    return process.env[env] || undefined;
  }

  /** `apiKey` → `RADON_OPENAI_API_KEY` (for slug "openai"). */
  protected envName(key: string): string {
    return `RADON_${this.name.toUpperCase()}_${camelToScreamingSnake(key)}`;
  }

  // ── model resolution ────────────────────────────────────────────────────────

  /** options.model → config defaultModel → adapter defaultModel. */
  protected resolveModel(model?: string): string {
    return model ?? (this.options["defaultModel"] as string | undefined) ?? this.defaultModel;
  }

  // ── HTTP + escape hatches ─────────────────────────────────────────────────────

  /** Build an {@link HttpClient} bound to this provider's name and a base URL. */
  protected http(baseUrl: string, headers: Record<string, string> = {}): HttpClient {
    return new HttpClient(this.name, baseUrl, this.fetchImpl, headers);
  }

  /**
   * Build the preconfigured client returned by {@link rawClient}. Subclasses
   * supply the base URL + auth headers here; it's the one place credentials are
   * wired for both the normalized API and the raw escape hatch.
   */
  protected abstract buildClient(): HttpClient;

  /** A preconfigured fetch client (base URL + auth ready). Zero-install escape hatch. */
  rawClient(): HttpClient {
    return (this._rawClient ??= this.buildClient());
  }

  /**
   * Default escape hatch: the raw client. Adapters that wrap an official SDK
   * override this to lazily construct that SDK (see {@link loadNative}); a
   * bring-your-own provider that doesn't wrap one still gets a working `native()`.
   */
  async native<T = unknown>(): Promise<T> {
    return this.rawClient() as unknown as T;
  }

  /**
   * Dynamically import an optional peer-dependency SDK and construct a client
   * from it. Throws {@link NativeClientUnavailableError} (with an install hint) if
   * the package isn't present. Used by adapters' `native()` overrides.
   */
  protected async loadNative<T>(
    packageName: string,
    build: (mod: Record<string, unknown>) => T,
  ): Promise<T> {
    let mod: Record<string, unknown>;
    try {
      mod = (await import(packageName)) as Record<string, unknown>;
    } catch (err) {
      throw new NativeClientUnavailableError(this.name, packageName, err);
    }
    return build(mod);
  }

  // ── required op ───────────────────────────────────────────────────────────────
  abstract chat(options: ChatOptions): Promise<ChatResult>;

  // ── optional ops default to a typed "unsupported" throw. Adapters that DO ──
  //    support them override these (and set the capability flag true). They are
  //    async / async-generator so a direct call rejects (not a sync throw). ────
  async *streamChat(_options: ChatOptions): AsyncGenerator<RawStreamEvent> {
    throw new UnsupportedOperationError(this.name, "streamChat");
  }
  async embed(_options: EmbedOptions): Promise<EmbedResult> {
    throw new UnsupportedOperationError(this.name, "embed");
  }
}

/** `apiKey` → `API_KEY`, `baseUrl` → `BASE_URL`. */
function camelToScreamingSnake(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[-\s]+/g, "_")
    .toUpperCase();
}
