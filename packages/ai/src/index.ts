/**
 * @radonsdk/ai — one unified, provider-agnostic API for 10 AI model providers
 * (OpenAI, Anthropic, Google Gemini, Groq, Mistral, DeepSeek, OpenRouter, Ollama,
 * xAI, Together AI).
 *
 * The core exported here contains no provider code. Adapters are loaded on demand
 * via dynamic import (see the registry) and are also importable directly from
 * `@radonsdk/ai/providers/<slug>`. Write `ai.chat()` once — one message shape, one
 * tool schema, normalized streaming — and swap providers via config. Drop to a
 * provider's raw/native client with `ai.native()` / `ai.rawClient()` whenever you
 * need something Radon hasn't wrapped.
 */

// ─── Top-level SDK (primary API) ────────────────────────────────────────────
export { RadonAI, createAI } from "./core/ai.js";
export type {
  RadonAIConfig,
  ProviderOptions,
  LicenseConfig,
  ProviderRegistration,
} from "./core/config.js";

// ─── Free / Pro tiers + license client ──────────────────────────────────────
export { FREE_PROVIDERS, isProProvider, PRO_FEATURES } from "./core/tiers.js";
export type { ProFeature } from "./core/tiers.js";
export { LicenseClient, maskEmail } from "./pro/license.js";
export type { LicenseClientOptions, LicenseStatus } from "./pro/license.js";

// ─── The provider contract (implement this for a bring-your-own provider) ────
export type {
  ModelProvider,
  ProviderCapabilities,
  ProviderConstructor,
  ProviderContext,
} from "./core/provider.js";
export { BaseProvider } from "./core/base-provider.js";
// The shared OpenAI-compatible base, re-exported for bring-your-own endpoints.
// It stays external to the core bundle (a runtime reference to its sibling
// entry), so importing the facade never pulls in provider code.
export { OpenAICompatibleProvider } from "./providers/openai-compatible.js";
export { registerProvider, hasProvider, knownProviders } from "./core/registry.js";
export type { ProviderLoader } from "./core/registry.js";

// ─── Shared types (the unified vocabulary) ──────────────────────────────────
export type {
  Metadata,
  JSONSchema,
  Role,
  ImageSource,
  ContentPart,
  ChatMessage,
  Tool,
  ToolChoice,
  ToolCall,
  ResponseFormat,
  ChatOptions,
  FinishReason,
  Usage,
  ChatResult,
  StreamChunk,
  EmbedOptions,
  EmbedResult,
} from "./core/types.js";

// ─── Streaming ──────────────────────────────────────────────────────────────
export { ChatStream } from "./core/stream.js";
export type { RawStreamEvent } from "./core/stream.js";

// ─── HTTP + SSE primitives (for BYO adapters / the rawClient escape hatch) ───
export { HttpClient, getFetch, safeText } from "./core/http.js";
export type { HttpRequestOptions } from "./core/http.js";
export { parseSSE } from "./core/sse.js";
export type { SSERecord } from "./core/sse.js";

// ─── Tool / message normalization helpers (for BYO adapters) ─────────────────
export {
  contentToString,
  parseToolArguments,
  // OpenAI family
  toOpenAITools,
  toOpenAIToolChoice,
  toOpenAIMessages,
  parseOpenAIToolCalls,
  // Anthropic
  toAnthropicTools,
  toAnthropicToolChoice,
  toAnthropicMessages,
  parseAnthropicContent,
  // Gemini
  toGeminiTools,
  toGeminiToolConfig,
  toGeminiContents,
  parseGeminiParts,
  sanitizeGeminiSchema,
} from "./core/tools.js";

// ─── Errors ─────────────────────────────────────────────────────────────────
export {
  AIError,
  InvalidConfigError,
  ProviderNotFoundError,
  ProviderNotConfiguredError,
  LicenseRequiredError,
  LicenseInvalidError,
  UnsupportedOperationError,
  AuthenticationError,
  ProviderApiError,
  RateLimitError,
  ContextLengthExceededError,
  NetworkError,
  InvalidToolArgumentsError,
  StreamError,
  NativeClientUnavailableError,
} from "./errors.js";
export type { AIErrorCode } from "./errors.js";
