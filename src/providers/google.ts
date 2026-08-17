import { BaseProvider } from "../core/base-provider.js";
import { InvalidConfigError } from "../errors.js";
import { parseSSE } from "../core/sse.js";
import type { HttpClient } from "../core/http.js";
import type { ProviderCapabilities } from "../core/provider.js";
import type { RawStreamEvent } from "../core/stream.js";
import {
  parseGeminiParts,
  sanitizeGeminiSchema,
  toGeminiContents,
  toGeminiToolConfig,
  toGeminiTools,
  type GeminiPart,
} from "../core/tools.js";
import type { ChatOptions, ChatResult, EmbedOptions, EmbedResult, FinishReason, ResponseFormat, Usage } from "../core/types.js";

/**
 * Google Gemini adapter — https://ai.google.dev/api
 *
 * Gemini's REST shape is unlike the other two families: messages are `contents`
 * with `parts` and roles `user`/`model`; the system prompt is `systemInstruction`;
 * tools are `functionDeclarations`; tool calls are `functionCall` parts (no id)
 * and results are `functionResponse` parts; sampling lives under
 * `generationConfig`. All of that is bridged in `core/tools.ts` + here.
 *
 * Talks to the REST API directly with `fetch` — the `@google/generative-ai` SDK
 * is only loaded (optionally) by `native()`. Pro tier.
 *
 * Credentials: `apiKey` option or `RADON_GOOGLE_API_KEY`.
 */
export class GoogleProvider extends BaseProvider {
  readonly name = "google";
  readonly defaultModel = "gemini-2.0-flash";
  private readonly defaultEmbeddingModel = "text-embedding-004";
  readonly capabilities: ProviderCapabilities = {
    chat: true,
    streaming: true,
    tools: true,
    embeddings: true,
    vision: true,
    jsonMode: true,
    models: ["gemini-2.0-flash", "gemini-2.0-flash-lite", "gemini-1.5-pro", "text-embedding-004"],
  };

  private baseUrl(): string {
    return (
      (this.options["baseUrl"] as string | undefined) ??
      "https://generativelanguage.googleapis.com/v1beta"
    );
  }

  protected buildClient(): HttpClient {
    return this.http(this.baseUrl(), { "x-goog-api-key": this.credential("apiKey") });
  }

  override async chat(options: ChatOptions): Promise<ChatResult> {
    const model = this.resolveModel(options.model);
    const body = this.buildBody(options);
    const res = await this.rawClient().request<GeminiResponse>(
      `/models/${model}:generateContent`,
      { method: "POST", json: body, signal: options.signal },
    );
    const candidate = res.candidates?.[0];
    const { text, toolCalls } = parseGeminiParts(candidate?.content?.parts);
    return {
      id: res.responseId ?? "",
      provider: this.name,
      model: res.modelVersion ?? model,
      content: text,
      toolCalls,
      finishReason: mapGeminiFinish(candidate?.finishReason, toolCalls.length),
      usage: mapUsage(res.usageMetadata),
      raw: res,
    };
  }

  override async *streamChat(options: ChatOptions): AsyncGenerator<RawStreamEvent> {
    const model = this.resolveModel(options.model);
    const body = this.buildBody(options);
    const res = await this.rawClient().requestStream(
      `/models/${model}:streamGenerateContent`,
      { method: "POST", json: body, query: { alt: "sse" }, signal: options.signal },
    );

    let finishReason: FinishReason = "stop";
    let usage: Usage | undefined;
    let id = "";
    let outModel = model;
    let toolIndex = 0;

    for await (const record of parseSSE(res.body as ReadableStream<Uint8Array>, this.name)) {
      const chunk = safeJson<GeminiResponse>(record.data);
      if (!chunk) continue;
      if (chunk.responseId) id = chunk.responseId;
      if (chunk.modelVersion) outModel = chunk.modelVersion;
      if (chunk.usageMetadata) usage = mapUsage(chunk.usageMetadata);

      const candidate = chunk.candidates?.[0];
      for (const part of candidate?.content?.parts ?? []) {
        if (typeof part.text === "string" && part.text) {
          yield { type: "text", delta: part.text };
        } else if (part.functionCall) {
          // Gemini streams a whole functionCall part (args aren't fragmented), so
          // emit the id/name and the complete JSON args in one tool_call event.
          yield {
            type: "tool_call",
            index: toolIndex++,
            id: `call_${toolIndex - 1}`,
            name: part.functionCall.name,
            argumentsDelta: JSON.stringify(part.functionCall.args ?? {}),
          };
        }
      }
      if (candidate?.finishReason) {
        finishReason = mapGeminiFinish(candidate.finishReason, toolIndex);
      }
    }

    yield { type: "finish", finishReason, usage, id, model: outModel };
  }

  override async embed(options: EmbedOptions): Promise<EmbedResult> {
    const model =
      options.model ??
      (this.options["defaultEmbeddingModel"] as string | undefined) ??
      this.defaultEmbeddingModel;
    const inputs = Array.isArray(options.input) ? options.input : [options.input];
    const modelPath = model.startsWith("models/") ? model : `models/${model}`;

    const res = await this.rawClient().request<GeminiBatchEmbedResponse>(
      `/${modelPath}:batchEmbedContents`,
      {
        method: "POST",
        json: {
          requests: inputs.map((text) => ({
            model: modelPath,
            content: { parts: [{ text }] },
            ...(options.dimensions ? { outputDimensionality: options.dimensions } : {}),
          })),
        },
        signal: options.signal,
      },
    );
    return {
      provider: this.name,
      model,
      embeddings: (res.embeddings ?? []).map((e) => e.values ?? []),
      raw: res,
    };
  }

  /** Assemble the generateContent request body from unified options. */
  private buildBody(options: ChatOptions): Record<string, unknown> {
    const { systemInstruction, contents } = toGeminiContents(options.messages);
    const body: Record<string, unknown> = { contents };
    if (systemInstruction) body["systemInstruction"] = systemInstruction;

    const tools = toGeminiTools(options.tools);
    if (tools) body["tools"] = tools;
    const toolConfig = toGeminiToolConfig(options.toolChoice);
    if (toolConfig) body["toolConfig"] = toolConfig;

    const generationConfig: Record<string, unknown> = {};
    if (options.temperature !== undefined) generationConfig["temperature"] = options.temperature;
    if (options.maxTokens !== undefined) generationConfig["maxOutputTokens"] = options.maxTokens;
    if (options.topP !== undefined) generationConfig["topP"] = options.topP;
    if (options.stop !== undefined) {
      generationConfig["stopSequences"] = Array.isArray(options.stop) ? options.stop : [options.stop];
    }
    applyResponseFormat(generationConfig, options.responseFormat);
    if (Object.keys(generationConfig).length) body["generationConfig"] = generationConfig;

    if (options.providerOptions) Object.assign(body, options.providerOptions);
    return body;
  }

  override async native<T = unknown>(): Promise<T> {
    return this.loadNative<T>("@google/generative-ai", (mod) => {
      const Ctor = (mod["GoogleGenerativeAI"] ?? mod["default"]) as new (key: string) => unknown;
      return new Ctor(this.credential("apiKey")) as T;
    });
  }
}

/** Apply JSON / structured-output settings to Gemini's generationConfig. */
function applyResponseFormat(generationConfig: Record<string, unknown>, format?: ResponseFormat): void {
  if (format === undefined || format === "text") return;
  generationConfig["responseMimeType"] = "application/json";
  if (typeof format === "object") {
    generationConfig["responseSchema"] = sanitizeGeminiSchema(format.schema);
  }
}

function mapGeminiFinish(reason: string | null | undefined, toolCallCount: number): FinishReason {
  if (toolCallCount > 0 && (!reason || reason === "STOP")) return "tool_calls";
  switch (reason) {
    case "STOP":
      return "stop";
    case "MAX_TOKENS":
      return "length";
    case "SAFETY":
    case "RECITATION":
    case "BLOCKLIST":
    case "PROHIBITED_CONTENT":
    case "SPII":
      return "content_filter";
    default:
      return reason ? "other" : "stop";
  }
}

function mapUsage(usage: GeminiUsageMetadata | undefined): Usage | undefined {
  if (!usage) return undefined;
  return {
    promptTokens: usage.promptTokenCount ?? 0,
    completionTokens: usage.candidatesTokenCount ?? 0,
    totalTokens: usage.totalTokenCount ?? 0,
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

interface GeminiUsageMetadata {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  totalTokenCount?: number;
}
interface GeminiResponse {
  responseId?: string;
  modelVersion?: string;
  candidates?: Array<{
    content?: { parts?: GeminiPart[]; role?: string };
    finishReason?: string | null;
  }>;
  usageMetadata?: GeminiUsageMetadata;
}
interface GeminiBatchEmbedResponse {
  embeddings?: Array<{ values?: number[] }>;
}
