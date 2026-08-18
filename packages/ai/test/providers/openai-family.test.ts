import { describe, expect, it } from "vitest";
import { GroqProvider } from "../../src/providers/groq.js";
import { MistralProvider } from "../../src/providers/mistral.js";
import { DeepSeekProvider } from "../../src/providers/deepseek.js";
import { OpenRouterProvider } from "../../src/providers/openrouter.js";
import { XaiProvider } from "../../src/providers/xai.js";
import { TogetherProvider } from "../../src/providers/together.js";
import { OllamaProvider } from "../../src/providers/ollama.js";
import { OpenAICompatibleProvider } from "../../src/providers/openai-compatible.js";
import { MockFetch, mockContext } from "../mock-fetch.js";
import type { ProviderContext } from "../../src/core/provider.js";

/**
 * The eight-strong OpenAI-compatible family shares one engine (chat/stream/tools/
 * embeddings), so instead of repeating the full OpenAI suite for each, this
 * asserts what actually differs per adapter: base URL, auth, default model,
 * embeddings support, and any extra headers. The shared engine's behavior is
 * covered by openai.test.ts + streaming.test.ts.
 */

const chatOk = {
  url: "/chat/completions",
  response: {
    json: { id: "c", model: "m", choices: [{ message: { content: "ok" }, finish_reason: "stop" }] },
  },
};

async function assertChatHitsUrl(
  provider: { chat: (o: { messages: { role: "user"; content: string }[] }) => Promise<unknown> },
  mock: MockFetch,
  expectedUrl: string,
) {
  await provider.chat({ messages: [{ role: "user", content: "hi" }] });
  expect(mock.last.url).toBe(expectedUrl);
}

describe("OpenAI-compatible family — endpoints, auth, defaults", () => {
  it("Groq: groq base URL, Bearer auth, no embeddings", async () => {
    const mock = new MockFetch([chatOk]);
    const groq = new GroqProvider(mockContext(mock, { apiKey: "gsk_1" }));
    await assertChatHitsUrl(groq, mock, "https://api.groq.com/openai/v1/chat/completions");
    expect(mock.last.headers["authorization"]).toBe("Bearer gsk_1");
    expect(groq.defaultModel).toBe("llama-3.3-70b-versatile");
    expect(groq.capabilities.embeddings).toBe(false);
  });

  it("Mistral: mistral base URL + embeddings support", async () => {
    const mock = new MockFetch([chatOk]);
    const mistral = new MistralProvider(mockContext(mock, { apiKey: "m_1" }));
    await assertChatHitsUrl(mistral, mock, "https://api.mistral.ai/v1/chat/completions");
    expect(mistral.capabilities.embeddings).toBe(true);
    expect(mistral.defaultModel).toBe("mistral-large-latest");
  });

  it("DeepSeek: deepseek base URL", async () => {
    const mock = new MockFetch([chatOk]);
    const deepseek = new DeepSeekProvider(mockContext(mock, { apiKey: "d_1" }));
    await assertChatHitsUrl(deepseek, mock, "https://api.deepseek.com/v1/chat/completions");
    expect(deepseek.defaultModel).toBe("deepseek-chat");
  });

  it("OpenRouter: base URL + optional attribution headers", async () => {
    const mock = new MockFetch([chatOk]);
    const or = new OpenRouterProvider(
      mockContext(mock, { apiKey: "or_1", referer: "https://myapp.com", title: "My App" }),
    );
    await assertChatHitsUrl(or, mock, "https://openrouter.ai/api/v1/chat/completions");
    expect(mock.last.headers["http-referer"]).toBe("https://myapp.com");
    expect(mock.last.headers["x-title"]).toBe("My App");
  });

  it("xAI: x.ai base URL", async () => {
    const mock = new MockFetch([chatOk]);
    const xai = new XaiProvider(mockContext(mock, { apiKey: "xai_1" }));
    await assertChatHitsUrl(xai, mock, "https://api.x.ai/v1/chat/completions");
    expect(xai.defaultModel).toBe("grok-3");
  });

  it("Together: together base URL + embeddings support", async () => {
    const mock = new MockFetch([chatOk]);
    const together = new TogetherProvider(mockContext(mock, { apiKey: "t_1" }));
    await assertChatHitsUrl(together, mock, "https://api.together.xyz/v1/chat/completions");
    expect(together.capabilities.embeddings).toBe(true);
  });

  it("Ollama: localhost base URL and works with NO api key", async () => {
    const mock = new MockFetch([chatOk]);
    const ollama = new OllamaProvider(mockContext(mock, {})); // no apiKey
    await assertChatHitsUrl(ollama, mock, "http://localhost:11434/v1/chat/completions");
    // No Authorization header when no key is configured (local server).
    expect(mock.last.headers["authorization"]).toBeUndefined();
  });

  it("Ollama: respects a baseUrl override for a remote host", async () => {
    const mock = new MockFetch([chatOk]);
    const ollama = new OllamaProvider(mockContext(mock, { baseUrl: "http://gpu-box:11434/v1" }));
    await assertChatHitsUrl(ollama, mock, "http://gpu-box:11434/v1/chat/completions");
  });
});

describe("OpenAICompatibleProvider is reusable for a BYO endpoint", () => {
  class CustomProvider extends OpenAICompatibleProvider {
    readonly name = "custom";
    readonly defaultModel = "custom-model";
    readonly capabilities = {
      chat: true,
      streaming: true,
      tools: true,
      embeddings: false,
      vision: false,
      jsonMode: true,
    };
    protected defaultBaseUrl(): string {
      return "https://llm.mycompany.internal/v1";
    }
  }

  it("drives a custom OpenAI-compatible gateway", async () => {
    const mock = new MockFetch([chatOk]);
    const ctx: ProviderContext = mockContext(mock, { apiKey: "internal" });
    const custom = new CustomProvider(ctx);
    await custom.chat({ messages: [{ role: "user", content: "hi" }] });
    expect(mock.last.url).toBe("https://llm.mycompany.internal/v1/chat/completions");
    expect(mock.last.headers["authorization"]).toBe("Bearer internal");
  });
});
