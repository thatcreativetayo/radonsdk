import { BaseProvider } from "../src/core/base-provider.js";
import type { HttpClient } from "../src/core/http.js";
import type { ProviderCapabilities, ProviderContext } from "../src/core/provider.js";
import type { RawStreamEvent } from "../src/core/stream.js";
import type { ChatOptions, ChatResult, EmbedOptions, EmbedResult } from "../src/core/types.js";

/**
 * A fully-working in-memory provider used across the core/facade/licensing tests.
 * It also serves as the reference bring-your-own provider: it implements the
 * exact public {@link ModelProvider} contract via {@link BaseProvider} — chat,
 * streaming, tools, and embeddings — with no external API involved.
 */
export class FakeProvider extends BaseProvider {
  readonly name = "fake";
  readonly defaultModel = "fake-1";
  readonly capabilities: ProviderCapabilities = {
    chat: true,
    streaming: true,
    tools: true,
    embeddings: true,
    vision: true,
    jsonMode: true,
  };

  /** Records every chat so tests can assert what the provider actually saw. */
  readonly chats: ChatOptions[] = [];

  protected buildClient(): HttpClient {
    return this.http("https://fake.test", {});
  }

  override async chat(options: ChatOptions): Promise<ChatResult> {
    this.chats.push(options);
    return {
      id: "chat_1",
      provider: this.name,
      model: this.resolveModel(options.model),
      content: "ok",
      toolCalls: [],
      finishReason: "stop",
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      raw: { simulated: true },
    };
  }

  override async *streamChat(options: ChatOptions): AsyncGenerator<RawStreamEvent> {
    this.chats.push(options);
    yield { type: "text", delta: "he" };
    yield { type: "text", delta: "llo" };
    yield {
      type: "finish",
      finishReason: "stop",
      id: "chat_1",
      model: this.resolveModel(options.model),
      usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 },
    };
  }

  override async embed(options: EmbedOptions): Promise<EmbedResult> {
    const inputs = Array.isArray(options.input) ? options.input : [options.input];
    return {
      provider: this.name,
      model: options.model ?? "fake-embed",
      embeddings: inputs.map((_, i) => [i, i + 1, i + 2]),
      raw: { simulated: true },
    };
  }
}

/** Build a ProviderContext for constructing an adapter directly in a test. */
export function testContext(options: Record<string, unknown> = {}): ProviderContext {
  return {
    options,
    fetch: globalThis.fetch,
    now: () => new Date("2026-01-01T00:00:00Z"),
  };
}
