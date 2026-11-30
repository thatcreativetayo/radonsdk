import { describe, expect, it } from "vitest";
import {
  parseAnthropicContent,
  parseGeminiParts,
  parseOpenAIToolCalls,
  toAnthropicMessages,
  toAnthropicToolChoice,
  toAnthropicTools,
  toGeminiContents,
  toGeminiToolConfig,
  toGeminiTools,
  toOpenAIMessages,
  toOpenAIToolChoice,
  toOpenAITools,
} from "../src/core/tools.js";
import { InvalidToolArgumentsError } from "../src/errors.js";
import { ChatStream, type RawStreamEvent } from "../src/core/stream.js";
import type { ChatMessage, Tool } from "../src/core/types.js";

/**
 * THE crux suite: one unified {@link Tool} and one tool-calling conversation must
 * round-trip correctly through all three provider families — OpenAI, Anthropic,
 * Gemini — which structure function calling completely differently. If this
 * passes, the SDK's central promise ("write one tool, it works everywhere") holds.
 */

const weatherTool: Tool = {
  name: "get_weather",
  description: "Get the current weather for a city.",
  parameters: {
    type: "object",
    properties: { city: { type: "string", description: "City name" } },
    required: ["city"],
    additionalProperties: false,
  },
};

/** A full round-trip conversation: user → assistant tool call → tool result. */
const conversation: ChatMessage[] = [
  { role: "system", content: "You are a weather bot." },
  { role: "user", content: "Weather in Lagos?" },
  {
    role: "assistant",
    content: "",
    toolCalls: [{ id: "call_1", name: "get_weather", arguments: { city: "Lagos" } }],
  },
  { role: "tool", toolCallId: "call_1", name: "get_weather", content: '{"tempC":31}' },
];

describe("tool schema translation (request)", () => {
  it("OpenAI: wraps in a function object", () => {
    expect(toOpenAITools([weatherTool])).toEqual([
      {
        type: "function",
        function: {
          name: "get_weather",
          description: "Get the current weather for a city.",
          parameters: weatherTool.parameters,
        },
      },
    ]);
  });

  it("Anthropic: renames parameters → input_schema", () => {
    expect(toAnthropicTools([weatherTool])).toEqual([
      {
        name: "get_weather",
        description: "Get the current weather for a city.",
        input_schema: weatherTool.parameters,
      },
    ]);
  });

  it("Gemini: nests functionDeclarations and strips unsupported schema keys", () => {
    const tools = toGeminiTools([weatherTool])!;
    expect(tools).toHaveLength(1);
    const decl = tools[0]!.functionDeclarations[0]!;
    expect(decl.name).toBe("get_weather");
    // additionalProperties is not valid in Gemini's OpenAPI schema subset.
    expect(decl.parameters).not.toHaveProperty("additionalProperties");
    expect(decl.parameters).toMatchObject({
      type: "object",
      properties: { city: { type: "string", description: "City name" } },
      required: ["city"],
    });
  });

  it("empty/undefined tools produce undefined for every family", () => {
    expect(toOpenAITools()).toBeUndefined();
    expect(toOpenAITools([])).toBeUndefined();
    expect(toAnthropicTools([])).toBeUndefined();
    expect(toGeminiTools([])).toBeUndefined();
  });
});

describe("tool_choice translation", () => {
  it('maps "required"', () => {
    expect(toOpenAIToolChoice("required")).toBe("required");
    expect(toAnthropicToolChoice("required")).toEqual({ type: "any" });
    expect(toGeminiToolConfig("required")).toEqual({ functionCallingConfig: { mode: "ANY" } });
  });

  it('maps "none"', () => {
    expect(toOpenAIToolChoice("none")).toBe("none");
    expect(toAnthropicToolChoice("none")).toEqual({ type: "none" });
    expect(toGeminiToolConfig("none")).toEqual({ functionCallingConfig: { mode: "NONE" } });
  });

  it('maps "auto"', () => {
    expect(toOpenAIToolChoice("auto")).toBe("auto");
    expect(toAnthropicToolChoice("auto")).toEqual({ type: "auto" });
    expect(toGeminiToolConfig("auto")).toEqual({ functionCallingConfig: { mode: "AUTO" } });
  });

  it("forces a specific tool by name", () => {
    expect(toOpenAIToolChoice({ name: "get_weather" })).toEqual({
      type: "function",
      function: { name: "get_weather" },
    });
    expect(toAnthropicToolChoice({ name: "get_weather" })).toEqual({
      type: "tool",
      name: "get_weather",
    });
    expect(toGeminiToolConfig({ name: "get_weather" })).toEqual({
      functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["get_weather"] },
    });
  });

  it("undefined choice stays undefined", () => {
    expect(toOpenAIToolChoice()).toBeUndefined();
    expect(toAnthropicToolChoice()).toBeUndefined();
    expect(toGeminiToolConfig()).toBeUndefined();
  });
});

describe("message translation (a full tool round-trip)", () => {
  it("OpenAI: system message, JSON-string tool args, role:tool result", () => {
    expect(toOpenAIMessages(conversation)).toEqual([
      { role: "system", content: "You are a weather bot." },
      { role: "user", content: "Weather in Lagos?" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "get_weather", arguments: '{"city":"Lagos"}' },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: '{"tempC":31}' },
    ]);
  });

  it("Anthropic: hoisted system, tool_use block, tool_result in a user turn", () => {
    const { system, messages } = toAnthropicMessages(conversation);
    expect(system).toBe("You are a weather bot.");
    expect(messages).toEqual([
      { role: "user", content: [{ type: "text", text: "Weather in Lagos?" }] },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "call_1", name: "get_weather", input: { city: "Lagos" } }],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "call_1", content: '{"tempC":31}' }],
      },
    ]);
  });

  it("Gemini: systemInstruction, model functionCall, user functionResponse (object)", () => {
    const { systemInstruction, contents } = toGeminiContents(conversation);
    expect(systemInstruction).toEqual({ parts: [{ text: "You are a weather bot." }] });
    expect(contents).toEqual([
      { role: "user", parts: [{ text: "Weather in Lagos?" }] },
      { role: "model", parts: [{ functionCall: { name: "get_weather", args: { city: "Lagos" } } }] },
      {
        role: "user",
        parts: [{ functionResponse: { name: "get_weather", response: { tempC: 31 } } }],
      },
    ]);
  });

  it("Anthropic merges consecutive tool results into a single user turn", () => {
    const msgs: ChatMessage[] = [
      { role: "user", content: "two things" },
      {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "a", name: "t1", arguments: {} },
          { id: "b", name: "t2", arguments: {} },
        ],
      },
      { role: "tool", toolCallId: "a", content: "r1" },
      { role: "tool", toolCallId: "b", content: "r2" },
    ];
    const { messages } = toAnthropicMessages(msgs);
    // The two tool results collapse into ONE user turn with two tool_result blocks.
    const lastTurn = messages[messages.length - 1] as { role: string; content: unknown[] };
    expect(lastTurn.role).toBe("user");
    expect(lastTurn.content).toEqual([
      { type: "tool_result", tool_use_id: "a", content: "r1" },
      { type: "tool_result", tool_use_id: "b", content: "r2" },
    ]);
  });
});

describe("multimodal message translation (vision)", () => {
  const withImage: ChatMessage[] = [
    {
      role: "user",
      content: [
        { type: "text", text: "What is this?" },
        { type: "image", source: { data: "BASE64", mimeType: "image/png" } },
      ],
    },
  ];

  it("OpenAI: image_url with a data URI", () => {
    const [msg] = toOpenAIMessages(withImage) as Array<{ content: unknown[] }>;
    expect(msg!.content).toEqual([
      { type: "text", text: "What is this?" },
      { type: "image_url", image_url: { url: "data:image/png;base64,BASE64" } },
    ]);
  });

  it("Anthropic: base64 image source block", () => {
    const { messages } = toAnthropicMessages(withImage);
    const msg = messages[0] as { content: unknown[] };
    expect(msg.content).toEqual([
      { type: "text", text: "What is this?" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "BASE64" } },
    ]);
  });

  it("Gemini: inlineData part", () => {
    const { contents } = toGeminiContents(withImage);
    const msg = contents[0] as { parts: unknown[] };
    expect(msg.parts).toEqual([
      { text: "What is this?" },
      { inlineData: { mimeType: "image/png", data: "BASE64" } },
    ]);
  });
});

describe("tool-call response parsing (provider → unified)", () => {
  it("OpenAI: parses the JSON-string arguments into an object", () => {
    const calls = parseOpenAIToolCalls("openai", [
      { id: "call_9", type: "function", function: { name: "get_weather", arguments: '{"city":"Lagos"}' } },
    ]);
    expect(calls).toEqual([{ id: "call_9", name: "get_weather", arguments: { city: "Lagos" } }]);
  });

  it("OpenAI: empty argument string becomes an empty object", () => {
    const calls = parseOpenAIToolCalls("openai", [
      { id: "call_9", function: { name: "noop", arguments: "" } },
    ]);
    expect(calls[0]!.arguments).toEqual({});
  });

  it("OpenAI: malformed arguments throw InvalidToolArgumentsError with the raw string", () => {
    try {
      parseOpenAIToolCalls("openai", [{ id: "x", function: { name: "bad", arguments: "{not json" } }]);
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(InvalidToolArgumentsError);
      expect((err as InvalidToolArgumentsError).rawArguments).toBe("{not json");
      expect((err as InvalidToolArgumentsError).toolName).toBe("bad");
    }
  });

  it.each(["null", "[]", "42", '"hello"', "true", "false"])(
    "OpenAI: rejects valid JSON that is not an object (%s)",
    (raw) => {
      expect(() =>
        parseOpenAIToolCalls("openai", [
          { id: "bad", function: { name: "invalid_root", arguments: raw } },
        ]),
      ).toThrow(InvalidToolArgumentsError);
    },
  );

  it.each(["null", "[]", "42", '"hello"', "true", "false"])(
    "streaming: rejects valid JSON that is not an object (%s)",
    async (raw) => {
      const source: AsyncIterable<RawStreamEvent> = {
        async *[Symbol.asyncIterator]() {
          yield { type: "tool_call", index: 0, name: "invalid_root", argumentsDelta: raw };
          yield { type: "finish", finishReason: "tool_calls" };
        },
      };

      const stream = new ChatStream("openai", "test-model", source);
      await expect(stream.final()).rejects.toBeInstanceOf(InvalidToolArgumentsError);
    },
  );

  it("Anthropic: extracts text + tool_use blocks (input is already an object)", () => {
    const { text, toolCalls } = parseAnthropicContent([
      { type: "text", text: "Let me check. " },
      { type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "Lagos" } },
    ]);
    expect(text).toBe("Let me check. ");
    expect(toolCalls).toEqual([{ id: "toolu_1", name: "get_weather", arguments: { city: "Lagos" } }]);
  });

  it("Gemini: extracts functionCall parts and synthesizes call ids", () => {
    const { text, toolCalls } = parseGeminiParts([
      { text: "Checking..." },
      { functionCall: { name: "get_weather", args: { city: "Lagos" } } },
    ]);
    expect(text).toBe("Checking...");
    expect(toolCalls).toEqual([{ id: "call_0", name: "get_weather", arguments: { city: "Lagos" } }]);
  });
});
