/**
 * The shared vocabulary every provider adapter speaks. These types are the
 * public contract: a caller writes against `ChatMessage`/`ChatOptions`/
 * `ChatResult` once and the exact same code drives OpenAI, Anthropic, Gemini,
 * and the other seven providers. Anything a specific provider needs beyond this
 * goes in `metadata` or `providerOptions` — never as a new top-level method on
 * the public API.
 *
 * The single most important type is {@link Tool}: a developer defines a tool
 * ONCE, as a JSON-Schema-shaped object, and Radon translates it into each
 * provider's wildly different function-calling format (OpenAI's `function`
 * objects, Anthropic's `tool_use` blocks, Gemini's `functionDeclarations`) and
 * normalizes the calls that come back. See `core/tools.ts`.
 */

/** Arbitrary consumer-defined data attached to a request; not sent to providers. */
export type Metadata = Record<string, unknown>;

/** A JSON Schema object describing a tool's parameters (or a structured-output shape). */
export type JSONSchema = Record<string, unknown>;

// ─── messages ─────────────────────────────────────────────────────────────────

/** Who authored a message in a conversation. */
export type Role = "system" | "user" | "assistant" | "tool";

/**
 * An image supplied as multimodal input. Either a URL the provider fetches, or
 * inline base64 bytes with a MIME type. Vision is a Pro feature and is only
 * honored by providers whose `capabilities.vision` is true (and by
 * vision-capable models). See DEFERRED.md.
 */
export type ImageSource = { url: string } | { data: string; mimeType: string };

/** A single piece of a multimodal message. */
export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image"; source: ImageSource };

/**
 * One message in a conversation. `content` is either a plain string (the common
 * case) or an array of {@link ContentPart}s for multimodal input. An assistant
 * message that called tools carries `toolCalls`; a `role: "tool"` message
 * carries the result of one call, keyed back to it by `toolCallId`.
 */
export interface ChatMessage {
  role: Role;
  content: string | ContentPart[];
  /** Present on an assistant turn that invoked one or more tools. */
  toolCalls?: ToolCall[];
  /** On a `role: "tool"` message: which tool call this is the result of. */
  toolCallId?: string;
  /** Optional name — the tool/function name for a `role: "tool"` message. */
  name?: string;
}

// ─── tools / function-calling ──────────────────────────────────────────────────

/**
 * A tool the model may call. Define it ONCE; Radon translates `parameters`
 * (a JSON Schema) into each provider's own tool format. `execute` is optional
 * and only used by the convenience tool-runner helpers — the low-level API just
 * reports the {@link ToolCall}s the model made and lets you run them.
 */
export interface Tool {
  name: string;
  description?: string;
  /** JSON Schema for the tool's arguments object. */
  parameters: JSONSchema;
}

/**
 * How the model is allowed to use tools this turn. `"auto"` = model decides,
 * `"none"` = never call a tool, `"required"` = must call at least one, or force
 * a specific tool by name. Radon maps this onto each provider's own scheme
 * (OpenAI `tool_choice`, Anthropic `tool_choice.type`, Gemini
 * `functionCallingConfig.mode`).
 */
export type ToolChoice = "auto" | "none" | "required" | { name: string };

/**
 * A tool invocation the model produced, normalized across providers. `arguments`
 * is ALWAYS a parsed object — OpenAI streams it as a JSON string, Anthropic
 * sends an object, Gemini sends an object; Radon unifies them and surfaces
 * malformed JSON as {@link InvalidToolArgumentsError} rather than passing you a
 * broken string.
 */
export interface ToolCall {
  /** Provider call id (synthesized for providers that don't supply one). */
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

// ─── structured output ─────────────────────────────────────────────────────────

/**
 * Requested output shape. `"text"` (default) is free-form; `"json"` asks for a
 * valid JSON object (JSON mode); `{ type: "json_schema", schema }` asks the
 * provider to conform to a schema where it can. Structured output is a Pro
 * feature and normalization is imperfect across providers — see DEFERRED.md for
 * exactly what each guarantees.
 */
export type ResponseFormat =
  | "text"
  | "json"
  | { type: "json_schema"; schema: JSONSchema; name?: string; strict?: boolean };

// ─── chat request / result ──────────────────────────────────────────────────────

/** A unified chat request. The one shape that drives all ten providers. */
export interface ChatOptions {
  /**
   * Model id (e.g. "gpt-4o", "claude-sonnet-4-6", "llama-3.3-70b-versatile").
   * Falls back to the provider's configured `defaultModel`. Model catalogs move
   * fast — this is always caller-controllable; the defaults are documented as
   * "update as needed", not a locked list.
   */
  model?: string;
  /** The conversation so far. */
  messages: ChatMessage[];
  /** Tools the model may call. Written once; translated per provider. */
  tools?: Tool[];
  /** How the model may use tools this turn. Default: provider default ("auto"). */
  toolChoice?: ToolChoice;
  /** Sampling temperature. */
  temperature?: number;
  /** Maximum tokens to generate. (Required by Anthropic — Radon supplies a default.) */
  maxTokens?: number;
  /** Nucleus-sampling top-p. */
  topP?: number;
  /** Stop sequence(s). */
  stop?: string | string[];
  /** Deterministic-sampling seed, where the provider supports it. */
  seed?: number;
  /** Penalize token frequency (OpenAI-family). */
  frequencyPenalty?: number;
  /** Penalize token presence (OpenAI-family). */
  presencePenalty?: number;
  /** Requested output shape. Non-"text" values are a Pro feature. */
  responseFormat?: ResponseFormat;
  /** Use this provider for this call instead of the configured default. */
  provider?: string;
  /**
   * Ordered provider slugs to try if the primary fails (Pro feature). Radon
   * calls each in turn until one succeeds. The primary is whatever `provider`
   * (or the default) resolves to; `fallback` lists the backups.
   */
  fallback?: string[];
  /**
   * Escape hatch for provider-specific request fields that have no home in the
   * normalized shape. Shallow-merged into the outgoing request body by the
   * adapter (after Radon's own fields, so it can override them). Using this ties
   * that call to one provider — documented, but discouraged.
   */
  providerOptions?: Record<string, unknown>;
  /** Abort signal, forwarded to the underlying fetch. */
  signal?: AbortSignal;
}

/** Why generation stopped, normalized across providers. */
export type FinishReason =
  | "stop" // natural end / stop sequence
  | "length" // hit max tokens
  | "tool_calls" // stopped to call tools
  | "content_filter" // blocked by a safety filter
  | "error"
  | "other";

/** Token accounting, normalized. Fields are 0 when a provider doesn't report them. */
export interface Usage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

/** A unified, non-streaming chat result. */
export interface ChatResult {
  /** The provider's id for this completion. */
  id: string;
  provider: string;
  model: string;
  /** Concatenated assistant text (empty string when the turn was only tool calls). */
  content: string;
  /** Tool calls the model made this turn ( `[]` when none). */
  toolCalls: ToolCall[];
  finishReason: FinishReason;
  usage?: Usage;
  /** The untouched provider response, for fields Radon doesn't normalize. */
  raw: unknown;
}

// ─── streaming ──────────────────────────────────────────────────────────────────

/**
 * One normalized event from a streaming response. Text arrives as `text` deltas;
 * tool calls arrive as `tool_call` deltas (providers stream them in fragments,
 * so `argumentsDelta` accumulates); the terminal `finish` chunk carries the
 * fully-assembled {@link ChatResult} (with tool-call arguments reassembled and
 * parsed). See `core/stream.ts`.
 */
export type StreamChunk =
  | { type: "text"; delta: string }
  | {
      type: "tool_call";
      /** Index of the tool call within this turn (0-based). */
      index: number;
      /** Call id, when the provider sends one (on the first fragment). */
      id?: string;
      /** Tool name, when the provider sends one (on the first fragment). */
      name?: string;
      /** A fragment of the JSON arguments string, to be concatenated. */
      argumentsDelta?: string;
    }
  | { type: "finish"; finishReason: FinishReason; usage?: Usage; message: ChatResult };

// ─── embeddings ─────────────────────────────────────────────────────────────────

/** A unified embeddings request (Pro feature; not all providers support it). */
export interface EmbedOptions {
  /** Embedding model id. Falls back to the provider's default embedding model. */
  model?: string;
  /** One string or a batch. */
  input: string | string[];
  /** Use this provider for this call instead of the default. */
  provider?: string;
  /** Requested output dimensionality, where the provider supports truncation. */
  dimensions?: number;
  /** Escape hatch merged into the outgoing request body. */
  providerOptions?: Record<string, unknown>;
  signal?: AbortSignal;
}

/** A unified embeddings result: one vector per input, in input order. */
export interface EmbedResult {
  provider: string;
  model: string;
  /** One embedding vector per input string, in the same order. */
  embeddings: number[][];
  usage?: Usage;
  /** The untouched provider response. */
  raw: unknown;
}
