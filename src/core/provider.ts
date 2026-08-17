import type { HttpClient } from "./http.js";
import type { RawStreamEvent } from "./stream.js";
import type { ChatOptions, ChatResult, EmbedOptions, EmbedResult } from "./types.js";

/**
 * What a provider can and can't do. Every adapter declares this statically so
 * callers (and the SDK facade) can introspect before calling — and so the "no
 * silent stubs" rule is enforceable: if `capabilities.embeddings` is false,
 * `embed()` throws a typed {@link UnsupportedOperationError}, never a bare
 * `throw new Error("not implemented")`.
 *
 * Note the honest caveat: `vision` and `jsonMode` are *provider-can-ever* flags.
 * Whether a specific request works also depends on the chosen model (e.g. only
 * some models are multimodal). See DEFERRED.md.
 */
export interface ProviderCapabilities {
  /** Can run chat completions. True for every provider (it's why they exist). */
  chat: boolean;
  /** Supports token streaming. */
  streaming: boolean;
  /** Supports normalized tool/function calling. */
  tools: boolean;
  /** Has a native embeddings endpoint. */
  embeddings: boolean;
  /** Can accept image input on at least some models. */
  vision: boolean;
  /** Supports a JSON / structured-output mode. */
  jsonMode: boolean;
  /** A non-exhaustive list of well-known model ids, for discovery/docs. */
  models?: string[];
}

/**
 * Everything the registry hands an adapter at construction time. Adapters read
 * their credentials from `options` first, then fall back to `RADON_<SLUG>_*` env
 * vars — Radon never stores or manages provider secrets itself (same philosophy
 * as the rest of the suite). `fetch`/`now` are injectable for testing.
 */
export interface ProviderContext {
  /** Provider-specific options from the app's `providers` config block. */
  options: Record<string, unknown>;
  /** Fetch implementation (defaults to global fetch). */
  fetch: typeof fetch;
  /** Clock, injectable for deterministic tests. */
  now: () => Date;
}

/** The shape of an adapter class the registry can construct. */
export interface ProviderConstructor {
  new (context: ProviderContext): ModelProvider;
}

/**
 * THE interface. All ten built-in adapters — and any bring-your-own provider —
 * implement exactly this. Provider-specific quirks (auth schemes, tool-call
 * formats, SSE framing) are absorbed inside the adapter; they never leak onto the
 * public API.
 *
 * Required everywhere: `chat`, the `name`/`capabilities`/`defaultModel`
 * descriptors, and the `native`/`rawClient` escape hatches (supplied for free by
 * {@link BaseProvider}). `streamChat` and `embed` are optional because not every
 * provider supports them — an adapter that can't simply omits them and the SDK
 * raises a clear {@link UnsupportedOperationError} naming the provider and op.
 */
export interface ModelProvider {
  /** Stable slug, e.g. "openai", "anthropic", "groq". Matches the config key. */
  readonly name: string;
  /** Static capability descriptor (see {@link ProviderCapabilities}). */
  readonly capabilities: ProviderCapabilities;
  /** Model used when a call doesn't specify one. Documented as "update as needed". */
  readonly defaultModel: string;

  /** Optional one-time async setup (e.g. fetch an OAuth token, validate config). */
  init?(): Promise<void>;

  /** Run a chat completion and return a normalized {@link ChatResult}. */
  chat(options: ChatOptions): Promise<ChatResult>;

  /**
   * Stream a chat completion as normalized {@link RawStreamEvent}s. The facade
   * wraps this in a {@link ChatStream} (which reassembles tool calls and builds
   * the final result), so adapters only emit raw text/tool-call fragments + a
   * terminal `finish` with the provider scalars.
   */
  streamChat?(options: ChatOptions): AsyncIterable<RawStreamEvent>;

  /** Produce embeddings (only when `capabilities.embeddings` is true). */
  embed?(options: EmbedOptions): Promise<EmbedResult>;

  // ── escape hatches (implemented by BaseProvider) ────────────────────────────
  /**
   * The official provider SDK client (e.g. an `OpenAI` or `Anthropic` instance),
   * lazily constructed with the same credentials/base URL Radon uses. Throws
   * {@link NativeClientUnavailableError} if the optional peer dependency isn't
   * installed. This is the primary escape hatch: drop to raw provider features
   * Radon hasn't wrapped, without leaving the Radon config.
   */
  native<T = unknown>(): Promise<T>;

  /**
   * A preconfigured {@link HttpClient} (base URL + auth headers ready) for hitting
   * provider endpoints directly with `fetch`. Always available — needs no
   * dependency — so it's the zero-install escape hatch.
   */
  rawClient(): HttpClient;
}
