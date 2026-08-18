import { BaseProvider } from "../core/base-provider.js";
import { InvalidConfigError } from "../errors.js";
import { parseSSE } from "../core/sse.js";
import type { HttpClient } from "../core/http.js";
import type { ProviderCapabilities } from "../core/provider.js";
import type { RawStreamEvent } from "../core/stream.js";
import {
  parseOpenAIToolCalls,
  toOpenAIMessages,
  toOpenAIToolChoice,
  toOpenAITools,
  type OpenAIResponseToolCall,
} from "../core/tools.js";
import type {
  ChatOptions,
  ChatResult,
  EmbedOptions,
  EmbedResult,
  FinishReason,
  ResponseFormat,
  Usage,
} from "../core/types.js";

/**
 * Shared base for every provider that speaks the **OpenAI Chat Completions wire
 * format** — OpenAI itself plus Groq, Mistral, DeepSeek, OpenRouter, xAI,
 * Together AI, and Ollama. They differ only by base URL, auth, default model,
 * capability flags, and the occasional extra header, so those eight adapters are
 * thin subclasses of this one engine.
 *
 * It implements the full contract against `/chat/completions` (+ `/embeddings`):
 * chat, streaming (SSE, including incrementally-streamed tool calls), tool
 * calling, vision, and JSON / structured-output mode. The `native()` escape hatch
 * defaults to constructing the official `openai` SDK pointed at the provider's
 * base URL (documented OpenAI-SDK compatibility); subclasses whose canonical SDK
 * is different (Groq, Mistral, Together) override {@link buildNativeClient}.
 *
 * This class is exported for bring-your-own OpenAI-compatible endpoints, but it
 * is NOT registered as a usable provider on its own.
 */
export abstract class OpenAICompatibleProvider extends BaseProvider {
  abstract override readonly name: string;
  abstract override readonly capabilities: ProviderCapabilities;
  abstract override readonly defaultModel: string;

  /** Default embedding model (providers that support embeddings set this). */
  protected readonly defaultEmbeddingModel?: string;
  /** Whether an API key is required. Ollama (local) sets this false. */
  protected readonly apiKeyRequired: boolean = true;
  /** Optional peer-dependency SDK used by `native()`. Default: the OpenAI SDK. */
  protected readonly nativePackage: string = "openai";

  /** The provider's default REST base URL (no trailing slash). */
  protected abstract defaultBaseUrl(): string;

  /** Effective base URL — `options.baseUrl` wins over the provider default. */
  protected baseUrl(): string {
    return (this.options["baseUrl"] as string | undefined) ?? this.defaultBaseUrl();
  }

  /** Extra default headers (e.g. OpenRouter attribution). Overridden as needed. */
  protected extraHeaders(): Record<string, string> {
    return {};
  }

  protected buildClient(): HttpClient {
    const headers: Record<string, string> = { ...this.extraHeaders() };
    const key = this.apiKeyRequired ? this.credential("apiKey") : this.optionalCredential("apiKey");
    if (key) headers["Authorization"] = `Bearer ${key}`;
    return this.http(this.baseUrl(), headers);
  }

  // ── chat ─────────────────────────────────────────────────────────────────────

  override async chat(options: ChatOptions): Promise<ChatResult> {
    const model = this.resolveModel(options.model);
    const body = this.buildChatBody(model, options, false);
    const res = await this.rawClient().request<OpenAIChatResponse>("/chat/completions", {
      method: "POST",
      json: body,
      signal: options.signal,
    });
    return this.toChatResult(res, model);
  }

  override async *streamChat(options: ChatOptions): AsyncGenerator<RawStreamEvent> {
    const model = this.resolveModel(options.model);
    const body = this.buildChatBody(model, options, true);
    const res = await this.rawClient().requestStream("/chat/completions", {
      method: "POST",
      json: body,
      signal: options.signal,
    });

    let usage: Usage | undefined;
    let finishReason: FinishReason = "stop";
    let id = "";
    let outModel = model;

    for await (const record of parseSSE(res.body as ReadableStream<Uint8Array>, this.name)) {
      const chunk = safeJson<OpenAIStreamChunk>(record.data);
      if (!chunk) continue;
      if (chunk.id) id = chunk.id;
      if (chunk.model) outModel = chunk.model;
      if (chunk.usage) usage = mapUsage(chunk.usage);

      const choice = chunk.choices?.[0];
      if (!choice) continue;
      const delta = choice.delta;
      if (delta?.content) yield { type: "text", delta: delta.content };
      for (const tc of delta?.tool_calls ?? []) {
        yield {
          type: "tool_call",
          index: tc.index ?? 0,
          id: tc.id,
          name: tc.function?.name,
          argumentsDelta: tc.function?.arguments,
        };
      }
      if (choice.finish_reason) {
        finishReason = mapOpenAIFinish(choice.finish_reason, delta?.tool_calls?.length ?? 0);
      }
    }

    yield { type: "finish", finishReason, usage, id, model: outModel };
  }

  /** Assemble the `/chat/completions` request body from unified options. */
  protected buildChatBody(
    model: string,
    options: ChatOptions,
    stream: boolean,
  ): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model,
      messages: toOpenAIMessages(options.messages),
    };
    const tools = toOpenAITools(options.tools);
    if (tools) body["tools"] = tools;
    const toolChoice = toOpenAIToolChoice(options.toolChoice);
    if (toolChoice !== undefined) body["tool_choice"] = toolChoice;

    if (options.temperature !== undefined) body["temperature"] = options.temperature;
    if (options.maxTokens !== undefined) body["max_tokens"] = options.maxTokens;
    if (options.topP !== undefined) body["top_p"] = options.topP;
    if (options.stop !== undefined) body["stop"] = options.stop;
    if (options.seed !== undefined) body["seed"] = options.seed;
    if (options.frequencyPenalty !== undefined) body["frequency_penalty"] = options.frequencyPenalty;
    if (options.presencePenalty !== undefined) body["presence_penalty"] = options.presencePenalty;

    const responseFormat = toOpenAIResponseFormat(options.responseFormat);
    if (responseFormat) body["response_format"] = responseFormat;

    if (stream) {
      body["stream"] = true;
      // Ask for usage in the final chunk (OpenAI + most compatible providers).
      body["stream_options"] = { include_usage: true };
    }

    // Escape hatch: raw provider fields win over Radon's own.
    if (options.providerOptions) Object.assign(body, options.providerOptions);
    return body;
  }

  protected toChatResult(res: OpenAIChatResponse, model: string): ChatResult {
    const choice = res.choices?.[0];
    const message = choice?.message;
    const toolCalls = parseOpenAIToolCalls(this.name, message?.tool_calls);
    return {
      id: res.id ?? "",
      provider: this.name,
      model: res.model ?? model,
      content: message?.content ?? "",
      toolCalls,
      finishReason: mapOpenAIFinish(choice?.finish_reason, toolCalls.length),
      usage: mapUsage(res.usage),
      raw: res,
    };
  }

  // ── embeddings ─────────────────────────────────────────────────────────────

  override async embed(options: EmbedOptions): Promise<EmbedResult> {
    const model =
      options.model ??
      (this.options["defaultEmbeddingModel"] as string | undefined) ??
      this.defaultEmbeddingModel;
    if (!model) {
      throw new InvalidConfigError(
        `No embedding model for "${this.name}". Pass \`model\` to embed() or set \`defaultEmbeddingModel\` in the provider config.`,
      );
    }
    const input = Array.isArray(options.input) ? options.input : [options.input];
    const body: Record<string, unknown> = { model, input };
    if (options.dimensions !== undefined) body["dimensions"] = options.dimensions;
    if (options.providerOptions) Object.assign(body, options.providerOptions);

    const res = await this.rawClient().request<OpenAIEmbeddingResponse>("/embeddings", {
      method: "POST",
      json: body,
      signal: options.signal,
    });
    const embeddings = (res.data ?? [])
      .slice()
      .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
      .map((d) => d.embedding);
    return {
      provider: this.name,
      model: res.model ?? model,
      embeddings,
      usage: mapUsage(res.usage),
      raw: res,
    };
  }

  // ── native escape hatch ────────────────────────────────────────────────────

  override async native<T = unknown>(): Promise<T> {
    return this.loadNative<T>(this.nativePackage, (mod) => this.buildNativeClient(mod) as T);
  }

  /**
   * Construct the official SDK client. Default = the `openai` SDK pointed at this
   * provider's base URL (OpenAI-SDK compatibility). Subclasses whose canonical
   * SDK differs (Groq, Mistral, Together) override this.
   */
  protected buildNativeClient(mod: Record<string, unknown>): unknown {
    const apiKey = this.apiKeyRequired
      ? this.credential("apiKey")
      : this.optionalCredential("apiKey") ?? "";
    const Ctor = (mod["default"] ?? mod["OpenAI"]) as new (opts: unknown) => unknown;
    return new Ctor({ apiKey, baseURL: this.baseUrl() });
  }
}

// ─── mapping helpers ─────────────────────────────────────────────────────────

/** Map an OpenAI `response_format` from the unified {@link ResponseFormat}. */
export function toOpenAIResponseFormat(format?: ResponseFormat): unknown {
  if (format === undefined || format === "text") return undefined;
  if (format === "json") return { type: "json_object" };
  return {
    type: "json_schema",
    json_schema: {
      name: format.name ?? "response",
      schema: format.schema,
      strict: format.strict ?? true,
    },
  };
}

/** Map an OpenAI finish_reason to the normalized {@link FinishReason}. */
export function mapOpenAIFinish(reason: string | null | undefined, toolCallCount: number): FinishReason {
  switch (reason) {
    case "stop":
      return "stop";
    case "length":
      return "length";
    case "tool_calls":
    case "function_call":
      return "tool_calls";
    case "content_filter":
      return "content_filter";
    default:
      return toolCallCount > 0 ? "tool_calls" : "stop";
  }
}

/** Normalize an OpenAI usage block. */
export function mapUsage(usage: OpenAIUsage | undefined): Usage | undefined {
  if (!usage) return undefined;
  return {
    promptTokens: usage.prompt_tokens ?? 0,
    completionTokens: usage.completion_tokens ?? 0,
    totalTokens: usage.total_tokens ?? (usage.prompt_tokens ?? 0) + (usage.completion_tokens ?? 0),
  };
}

function safeJson<T>(text: string): T | undefined {
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}

// ─── minimal response shapes (not exhaustive) ─────────────────────────────────

interface OpenAIUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}
interface OpenAIChatResponse {
  id?: string;
  model?: string;
  choices?: Array<{
    message?: { content?: string | null; tool_calls?: OpenAIResponseToolCall[] };
    finish_reason?: string | null;
  }>;
  usage?: OpenAIUsage;
}
interface OpenAIStreamChunk {
  id?: string;
  model?: string;
  usage?: OpenAIUsage;
  choices?: Array<{
    delta?: {
      content?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason?: string | null;
  }>;
}
interface OpenAIEmbeddingResponse {
  model?: string;
  data?: Array<{ index?: number; embedding: number[] }>;
  usage?: OpenAIUsage;
}
