import { BaseProvider } from "../core/base-provider.js";
import { parseSSE } from "../core/sse.js";
import type { HttpClient } from "../core/http.js";
import type { ProviderCapabilities } from "../core/provider.js";
import type { RawStreamEvent } from "../core/stream.js";
import {
  parseAnthropicContent,
  toAnthropicMessages,
  toAnthropicToolChoice,
  toAnthropicTools,
  type AnthropicContentBlock,
} from "../core/tools.js";
import type { ChatOptions, ChatResult, FinishReason, ResponseFormat, Usage } from "../core/types.js";

/** Anthropic requires `max_tokens`; use this when the caller doesn't set one. */
const DEFAULT_MAX_TOKENS = 4096;
/** Pinned Messages API version. */
const ANTHROPIC_VERSION = "2023-06-01";

/**
 * Anthropic (Claude) adapter — https://docs.anthropic.com/en/api/messages
 *
 * The Messages API differs from OpenAI in every structural way, which is exactly
 * why it's built early: proving the unified tool schema against both formats
 * validates the abstraction. Here the system prompt is a top-level `system`
 * param (not a message), content is an array of blocks, tool calls are `tool_use`
 * blocks (with an object `input`, not a JSON string), tool results are
 * `tool_result` blocks inside a *user* message, and streaming uses named SSE
 * events (`content_block_delta` with `input_json_delta` for tool args). All of
 * that is bridged in `core/tools.ts` + here, so the caller writes one shape.
 *
 * Talks to the REST API directly with `fetch` — no `@anthropic-ai/sdk` on the
 * normalized path; that SDK is only loaded (optionally) by `native()`.
 *
 * Credentials: `apiKey` option or `RADON_ANTHROPIC_API_KEY`. Free tier. No native
 * embeddings API (Anthropic recommends a dedicated embeddings provider) — `embed`
 * throws {@link UnsupportedOperationError}.
 */
export class AnthropicProvider extends BaseProvider {
  readonly name = "anthropic";
  readonly defaultModel = "claude-sonnet-4-6";
  readonly capabilities: ProviderCapabilities = {
    chat: true,
    streaming: true,
    tools: true,
    embeddings: false,
    vision: true,
    jsonMode: true, // best-effort via a system instruction — see DEFERRED.md
    models: [
      "claude-opus-4-8",
      "claude-sonnet-4-6",
      "claude-haiku-4-5-20251001",
    ],
  };

  private baseUrl(): string {
    return (this.options["baseUrl"] as string | undefined) ?? "https://api.anthropic.com/v1";
  }

  protected buildClient(): HttpClient {
    return this.http(this.baseUrl(), {
      "x-api-key": this.credential("apiKey"),
      "anthropic-version": ANTHROPIC_VERSION,
    });
  }

  override async chat(options: ChatOptions): Promise<ChatResult> {
    const model = this.resolveModel(options.model);
    const body = this.buildBody(model, options, false);
    const res = await this.rawClient().request<AnthropicResponse>("/messages", {
      method: "POST",
      json: body,
      signal: options.signal,
    });
    const { text, toolCalls } = parseAnthropicContent(res.content);
    return {
      id: res.id ?? "",
      provider: this.name,
      model: res.model ?? model,
      content: text,
      toolCalls,
      finishReason: mapAnthropicStop(res.stop_reason),
      usage: mapUsage(res.usage),
      raw: res,
    };
  }

  override async *streamChat(options: ChatOptions): AsyncGenerator<RawStreamEvent> {
    const model = this.resolveModel(options.model);
    const body = this.buildBody(model, options, true);
    const res = await this.rawClient().requestStream("/messages", {
      method: "POST",
      json: body,
      signal: options.signal,
    });

    let id = "";
    let outModel = model;
    let finishReason: FinishReason = "stop";
    let promptTokens = 0;
    let completionTokens = 0;

    for await (const record of parseSSE(res.body as ReadableStream<Uint8Array>, this.name)) {
      const evt = safeJson<AnthropicStreamEvent>(record.data);
      if (!evt) continue;

      switch (evt.type) {
        case "message_start":
          id = evt.message?.id ?? id;
          outModel = evt.message?.model ?? outModel;
          promptTokens = evt.message?.usage?.input_tokens ?? promptTokens;
          break;
        case "content_block_start":
          // A tool_use block begins: emit the call header (id + name); args follow.
          if (evt.content_block?.type === "tool_use") {
            yield {
              type: "tool_call",
              index: evt.index ?? 0,
              id: evt.content_block.id,
              name: evt.content_block.name,
            };
          }
          break;
        case "content_block_delta":
          if (evt.delta?.type === "text_delta" && evt.delta.text) {
            yield { type: "text", delta: evt.delta.text };
          } else if (evt.delta?.type === "input_json_delta") {
            yield {
              type: "tool_call",
              index: evt.index ?? 0,
              argumentsDelta: evt.delta.partial_json ?? "",
            };
          }
          break;
        case "message_delta":
          if (evt.delta?.stop_reason) finishReason = mapAnthropicStop(evt.delta.stop_reason);
          if (evt.usage?.output_tokens !== undefined) completionTokens = evt.usage.output_tokens;
          break;
        case "message_stop":
          break;
      }
    }

    const usage: Usage = {
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
    };
    yield { type: "finish", finishReason, usage, id, model: outModel };
  }

  /** Assemble the `/messages` request body from unified options. */
  private buildBody(model: string, options: ChatOptions, stream: boolean): Record<string, unknown> {
    const { system, messages } = toAnthropicMessages(options.messages);
    const body: Record<string, unknown> = {
      model,
      messages,
      max_tokens: options.maxTokens ?? DEFAULT_MAX_TOKENS,
    };

    const systemPrompt = withJsonInstruction(system, options.responseFormat);
    if (systemPrompt) body["system"] = systemPrompt;

    const tools = toAnthropicTools(options.tools);
    if (tools) body["tools"] = tools;
    const toolChoice = toAnthropicToolChoice(options.toolChoice);
    if (toolChoice !== undefined) body["tool_choice"] = toolChoice;

    if (options.temperature !== undefined) body["temperature"] = options.temperature;
    if (options.topP !== undefined) body["top_p"] = options.topP;
    if (options.stop !== undefined) {
      body["stop_sequences"] = Array.isArray(options.stop) ? options.stop : [options.stop];
    }
    if (stream) body["stream"] = true;

    if (options.providerOptions) Object.assign(body, options.providerOptions);
    return body;
  }

  override async native<T = unknown>(): Promise<T> {
    return this.loadNative<T>("@anthropic-ai/sdk", (mod) => {
      const Ctor = (mod["default"] ?? mod["Anthropic"]) as new (opts: unknown) => unknown;
      return new Ctor({ apiKey: this.credential("apiKey"), baseURL: this.baseUrl() }) as T;
    });
  }
}

/**
 * Anthropic has no `response_format` param. For a JSON request, we append an
 * instruction to the system prompt (best-effort, documented in DEFERRED.md).
 * For a stricter guarantee, callers should force a tool via `toolChoice`.
 */
function withJsonInstruction(system: string | undefined, format?: ResponseFormat): string | undefined {
  if (format === undefined || format === "text") return system;
  const base = system ? `${system}\n\n` : "";
  if (format === "json") {
    return `${base}You must respond with a single valid JSON value and nothing else — no prose, no markdown code fences.`;
  }
  return (
    `${base}You must respond with a single valid JSON value and nothing else — no prose, no markdown code fences. ` +
    `It must conform to this JSON Schema:\n${JSON.stringify(format.schema)}`
  );
}

function mapAnthropicStop(reason: string | null | undefined): FinishReason {
  switch (reason) {
    case "end_turn":
    case "stop_sequence":
      return "stop";
    case "max_tokens":
      return "length";
    case "tool_use":
      return "tool_calls";
    default:
      return "stop";
  }
}

function mapUsage(usage: AnthropicUsage | undefined): Usage | undefined {
  if (!usage) return undefined;
  const promptTokens = usage.input_tokens ?? 0;
  const completionTokens = usage.output_tokens ?? 0;
  return { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens };
}

function safeJson<T>(text: string): T | undefined {
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}

// ─── minimal response shapes (not exhaustive) ─────────────────────────────────

interface AnthropicUsage {
  input_tokens?: number;
  output_tokens?: number;
}
interface AnthropicResponse {
  id?: string;
  model?: string;
  content?: AnthropicContentBlock[];
  stop_reason?: string | null;
  usage?: AnthropicUsage;
}
interface AnthropicStreamEvent {
  type: string;
  index?: number;
  message?: { id?: string; model?: string; usage?: AnthropicUsage };
  content_block?: { type?: string; id?: string; name?: string };
  delta?: {
    type?: string;
    text?: string;
    partial_json?: string;
    stop_reason?: string | null;
  };
  usage?: AnthropicUsage;
}
