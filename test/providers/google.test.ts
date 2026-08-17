import { describe, expect, it } from "vitest";
import { GoogleProvider } from "../../src/providers/google.js";
import { MockFetch, mockContext } from "../mock-fetch.js";
import type { Tool } from "../../src/core/types.js";

const CREDS = { apiKey: "gk-test-123" };

const tool: Tool = {
  name: "get_weather",
  description: "Weather",
  parameters: {
    type: "object",
    properties: { city: { type: "string" } },
    required: ["city"],
    additionalProperties: false,
  },
};

describe("GoogleProvider.chat", () => {
  it("posts to :generateContent with x-goog-api-key, systemInstruction, contents", async () => {
    const mock = new MockFetch([
      {
        url: ":generateContent",
        method: "POST",
        response: {
          json: {
            responseId: "resp_1",
            modelVersion: "gemini-2.0-flash",
            candidates: [{ content: { parts: [{ text: "Hi there" }], role: "model" }, finishReason: "STOP" }],
            usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 },
          },
        },
      },
    ]);
    const google = new GoogleProvider(mockContext(mock, CREDS));
    const res = await google.chat({
      messages: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "hi" },
      ],
    });

    expect(mock.last.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent",
    );
    expect(mock.last.headers["x-goog-api-key"]).toBe("gk-test-123");
    const body = mock.last.body as Record<string, unknown>;
    expect(body["systemInstruction"]).toEqual({ parts: [{ text: "Be brief." }] });
    expect(body["contents"]).toEqual([{ role: "user", parts: [{ text: "hi" }] }]);

    expect(res.content).toBe("Hi there");
    expect(res.provider).toBe("google");
    expect(res.finishReason).toBe("stop");
    expect(res.usage).toEqual({ promptTokens: 5, completionTokens: 2, totalTokens: 7 });
  });

  it("sends functionDeclarations + toolConfig and parses functionCall back", async () => {
    const mock = new MockFetch([
      {
        url: ":generateContent",
        response: {
          json: {
            responseId: "resp_2",
            candidates: [
              {
                content: { parts: [{ functionCall: { name: "get_weather", args: { city: "Lagos" } } }] },
                finishReason: "STOP",
              },
            ],
          },
        },
      },
    ]);
    const google = new GoogleProvider(mockContext(mock, CREDS));
    const res = await google.chat({
      messages: [{ role: "user", content: "weather?" }],
      tools: [tool],
      toolChoice: "required",
    });

    const body = mock.last.body as Record<string, unknown>;
    const tools = body["tools"] as Array<{ functionDeclarations: Array<{ name: string; parameters: Record<string, unknown> }> }>;
    expect(tools[0]!.functionDeclarations[0]!.name).toBe("get_weather");
    expect(tools[0]!.functionDeclarations[0]!.parameters).not.toHaveProperty("additionalProperties");
    expect(body["toolConfig"]).toEqual({ functionCallingConfig: { mode: "ANY" } });

    expect(res.finishReason).toBe("tool_calls");
    expect(res.toolCalls).toEqual([{ id: "call_0", name: "get_weather", arguments: { city: "Lagos" } }]);
  });

  it("maps JSON mode into generationConfig", async () => {
    const mock = new MockFetch([
      { url: ":generateContent", response: { json: { candidates: [{ content: { parts: [{ text: "{}" }] }, finishReason: "STOP" }] } } },
    ]);
    const google = new GoogleProvider(mockContext(mock, CREDS));
    await google.chat({ messages: [{ role: "user", content: "hi" }], responseFormat: "json", temperature: 0.2 });
    const gc = (mock.last.body as Record<string, unknown>)["generationConfig"] as Record<string, unknown>;
    expect(gc["responseMimeType"]).toBe("application/json");
    expect(gc["temperature"]).toBe(0.2);
  });

  it("embeds via :batchEmbedContents", async () => {
    const mock = new MockFetch([
      {
        url: ":batchEmbedContents",
        response: { json: { embeddings: [{ values: [0.1, 0.2] }, { values: [0.3, 0.4] }] } },
      },
    ]);
    const google = new GoogleProvider(mockContext(mock, CREDS));
    const res = await google.embed({ input: ["a", "b"] });
    expect(mock.last.url).toContain("/models/text-embedding-004:batchEmbedContents");
    expect(res.embeddings).toEqual([[0.1, 0.2], [0.3, 0.4]]);
  });
});
