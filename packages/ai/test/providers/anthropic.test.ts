import { describe, expect, it } from "vitest";
import { AnthropicProvider } from "../../src/providers/anthropic.js";
import { UnsupportedOperationError } from "../../src/errors.js";
import { MockFetch, mockContext } from "../mock-fetch.js";
import type { Tool } from "../../src/core/types.js";

const CREDS = { apiKey: "sk-ant-123" };

const tool: Tool = {
  name: "get_weather",
  description: "Weather",
  parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
};

describe("AnthropicProvider.chat", () => {
  it("posts to /messages with x-api-key + version, system hoisted, max_tokens defaulted", async () => {
    const mock = new MockFetch([
      {
        url: "/messages",
        method: "POST",
        response: {
          json: {
            id: "msg_1",
            model: "claude-sonnet-4-6",
            content: [{ type: "text", text: "Hi there" }],
            stop_reason: "end_turn",
            usage: { input_tokens: 10, output_tokens: 3 },
          },
        },
      },
    ]);
    const anthropic = new AnthropicProvider(mockContext(mock, CREDS));
    const res = await anthropic.chat({
      messages: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "hi" },
      ],
    });

    expect(mock.last.url).toBe("https://api.anthropic.com/v1/messages");
    expect(mock.last.headers["x-api-key"]).toBe("sk-ant-123");
    expect(mock.last.headers["anthropic-version"]).toBe("2023-06-01");
    const body = mock.last.body as Record<string, unknown>;
    expect(body["system"]).toBe("Be brief.");
    expect(body["messages"]).toEqual([{ role: "user", content: [{ type: "text", text: "hi" }] }]);
    expect(body["max_tokens"]).toBe(4096); // required by Anthropic; Radon defaults it

    expect(res.content).toBe("Hi there");
    expect(res.provider).toBe("anthropic");
    expect(res.finishReason).toBe("stop");
    expect(res.usage).toEqual({ promptTokens: 10, completionTokens: 3, totalTokens: 13 });
  });

  it("sends tools as input_schema + tool_choice, and parses tool_use back", async () => {
    const mock = new MockFetch([
      {
        url: "/messages",
        response: {
          json: {
            id: "msg_2",
            model: "claude-sonnet-4-6",
            content: [
              { type: "text", text: "let me check" },
              { type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "Lagos" } },
            ],
            stop_reason: "tool_use",
            usage: { input_tokens: 20, output_tokens: 15 },
          },
        },
      },
    ]);
    const anthropic = new AnthropicProvider(mockContext(mock, CREDS));
    const res = await anthropic.chat({
      messages: [{ role: "user", content: "weather?" }],
      tools: [tool],
      toolChoice: { name: "get_weather" },
    });

    const body = mock.last.body as Record<string, unknown>;
    expect(body["tools"]).toEqual([
      { name: "get_weather", description: "Weather", input_schema: tool.parameters },
    ]);
    expect(body["tool_choice"]).toEqual({ type: "tool", name: "get_weather" });

    expect(res.content).toBe("let me check");
    expect(res.finishReason).toBe("tool_calls");
    expect(res.toolCalls).toEqual([{ id: "toolu_1", name: "get_weather", arguments: { city: "Lagos" } }]);
  });

  it("maps stop sequences and merges providerOptions", async () => {
    const mock = new MockFetch([
      { url: "/messages", response: { json: { id: "m", content: [{ type: "text", text: "x" }], stop_reason: "end_turn" } } },
    ]);
    const anthropic = new AnthropicProvider(mockContext(mock, CREDS));
    await anthropic.chat({
      messages: [{ role: "user", content: "hi" }],
      stop: "STOP",
      providerOptions: { top_k: 40 },
    });
    const body = mock.last.body as Record<string, unknown>;
    expect(body["stop_sequences"]).toEqual(["STOP"]);
    expect(body["top_k"]).toBe(40);
  });

  it("has no embeddings API (throws UnsupportedOperationError)", async () => {
    const anthropic = new AnthropicProvider(mockContext(new MockFetch([]), CREDS));
    expect(anthropic.capabilities.embeddings).toBe(false);
    await expect(anthropic.embed({ input: "x" })).rejects.toBeInstanceOf(UnsupportedOperationError);
  });
});
