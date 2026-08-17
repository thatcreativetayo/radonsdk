import { describe, expect, it } from "vitest";
import { OpenAIProvider } from "../../src/providers/openai.js";
import { MockFetch, mockContext } from "../mock-fetch.js";
import type { Tool } from "../../src/core/types.js";

const CREDS = { apiKey: "sk-test-123" };

const tool: Tool = {
  name: "get_weather",
  description: "Weather",
  parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
};

describe("OpenAIProvider.chat", () => {
  it("posts to /chat/completions with Bearer auth and a normalized body", async () => {
    const mock = new MockFetch([
      {
        url: "/chat/completions",
        method: "POST",
        response: {
          json: {
            id: "cmpl_1",
            model: "gpt-4o",
            choices: [{ message: { content: "Hi there" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
          },
        },
      },
    ]);
    const openai = new OpenAIProvider(mockContext(mock, CREDS));
    const res = await openai.chat({
      messages: [{ role: "user", content: "hi" }],
      temperature: 0.5,
      maxTokens: 100,
    });

    expect(mock.last.url).toBe("https://api.openai.com/v1/chat/completions");
    expect(mock.last.headers["authorization"]).toBe("Bearer sk-test-123");
    const body = mock.last.body as Record<string, unknown>;
    expect(body["model"]).toBe("gpt-4o");
    expect(body["messages"]).toEqual([{ role: "user", content: "hi" }]);
    expect(body["temperature"]).toBe(0.5);
    expect(body["max_tokens"]).toBe(100);

    expect(res.content).toBe("Hi there");
    expect(res.provider).toBe("openai");
    expect(res.finishReason).toBe("stop");
    expect(res.usage).toEqual({ promptTokens: 5, completionTokens: 2, totalTokens: 7 });
  });

  it("sends tools + tool_choice and parses tool calls back", async () => {
    const mock = new MockFetch([
      {
        url: "/chat/completions",
        response: {
          json: {
            id: "cmpl_2",
            model: "gpt-4o",
            choices: [
              {
                message: {
                  content: null,
                  tool_calls: [
                    { id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Lagos"}' } },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          },
        },
      },
    ]);
    const openai = new OpenAIProvider(mockContext(mock, CREDS));
    const res = await openai.chat({
      messages: [{ role: "user", content: "weather?" }],
      tools: [tool],
      toolChoice: "required",
    });

    const body = mock.last.body as Record<string, unknown>;
    expect(body["tools"]).toEqual([
      { type: "function", function: { name: "get_weather", description: "Weather", parameters: tool.parameters } },
    ]);
    expect(body["tool_choice"]).toBe("required");

    expect(res.finishReason).toBe("tool_calls");
    expect(res.toolCalls).toEqual([{ id: "call_1", name: "get_weather", arguments: { city: "Lagos" } }]);
  });

  it("maps response_format for JSON mode", async () => {
    const mock = new MockFetch([
      { url: "/chat/completions", response: { json: { id: "c", choices: [{ message: { content: "{}" }, finish_reason: "stop" }] } } },
    ]);
    const openai = new OpenAIProvider(mockContext(mock, CREDS));
    await openai.chat({ messages: [{ role: "user", content: "hi" }], responseFormat: "json" });
    expect((mock.last.body as Record<string, unknown>)["response_format"]).toEqual({ type: "json_object" });
  });

  it("merges providerOptions (escape hatch) over Radon's own fields", async () => {
    const mock = new MockFetch([
      { url: "/chat/completions", response: { json: { id: "c", choices: [{ message: { content: "x" }, finish_reason: "stop" }] } } },
    ]);
    const openai = new OpenAIProvider(mockContext(mock, CREDS));
    await openai.chat({
      messages: [{ role: "user", content: "hi" }],
      providerOptions: { logprobs: true, top_logprobs: 5 },
    });
    const body = mock.last.body as Record<string, unknown>;
    expect(body["logprobs"]).toBe(true);
    expect(body["top_logprobs"]).toBe(5);
  });

  it("surfaces a provider error as a typed ProviderApiError", async () => {
    const mock = new MockFetch([
      {
        url: "/chat/completions",
        response: { status: 400, json: { error: { message: "bad model", code: "model_not_found" } } },
      },
    ]);
    const openai = new OpenAIProvider(mockContext(mock, CREDS));
    await expect(openai.chat({ messages: [{ role: "user", content: "hi" }] })).rejects.toMatchObject({
      provider: "openai",
      status: 400,
      providerCode: "model_not_found",
    });
  });

  it("maps 429 to a RateLimitError", async () => {
    const mock = new MockFetch([
      {
        url: "/chat/completions",
        response: { status: 429, json: { error: { message: "slow down" } }, headers: { "retry-after": "12" } },
      },
    ]);
    const openai = new OpenAIProvider(mockContext(mock, CREDS));
    await expect(openai.chat({ messages: [{ role: "user", content: "hi" }] })).rejects.toMatchObject({
      code: "rate_limited",
      retryAfterSec: 12,
    });
  });
});

describe("OpenAIProvider.embed", () => {
  it("posts to /embeddings and returns vectors in input order", async () => {
    const mock = new MockFetch([
      {
        url: "/embeddings",
        response: {
          json: {
            model: "text-embedding-3-small",
            data: [
              { index: 1, embedding: [0.4, 0.5] },
              { index: 0, embedding: [0.1, 0.2] },
            ],
            usage: { prompt_tokens: 4, total_tokens: 4 },
          },
        },
      },
    ]);
    const openai = new OpenAIProvider(mockContext(mock, CREDS));
    const res = await openai.embed({ input: ["a", "b"] });
    expect((mock.last.body as Record<string, unknown>)["model"]).toBe("text-embedding-3-small");
    // Sorted by index, so input order is preserved.
    expect(res.embeddings).toEqual([[0.1, 0.2], [0.4, 0.5]]);
  });
});

describe("OpenAIProvider misc", () => {
  it("respects a baseUrl override (e.g. Azure/proxy)", async () => {
    const mock = new MockFetch([
      { url: "/chat/completions", response: { json: { id: "c", choices: [{ message: { content: "x" }, finish_reason: "stop" }] } } },
    ]);
    const openai = new OpenAIProvider(mockContext(mock, { ...CREDS, baseUrl: "https://proxy.internal/v1" }));
    await openai.chat({ messages: [{ role: "user", content: "hi" }] });
    expect(mock.last.url).toBe("https://proxy.internal/v1/chat/completions");
  });

  it("declares its capabilities", () => {
    const openai = new OpenAIProvider(mockContext(new MockFetch([]), CREDS));
    expect(openai.capabilities.embeddings).toBe(true);
    expect(openai.capabilities.tools).toBe(true);
    expect(openai.defaultModel).toBe("gpt-4o");
  });
});
