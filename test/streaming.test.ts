import { describe, expect, it } from "vitest";
import { OpenAIProvider } from "../src/providers/openai.js";
import { AnthropicProvider } from "../src/providers/anthropic.js";
import { ChatStream } from "../src/core/stream.js";
import { InvalidToolArgumentsError } from "../src/errors.js";
import { MockFetch, mockContext, sse } from "./mock-fetch.js";
import type { RawStreamEvent } from "../src/core/stream.js";

/**
 * Streaming normalization: text deltas and — the hard part — tool calls that
 * arrive in fragments must reassemble identically no matter how the provider
 * frames its SSE. OpenAI streams argument fragments across chunks; Anthropic
 * streams `input_json_delta.partial_json`. Both must yield the same normalized
 * {@link ChatStream} behavior and the same final {@link ChatResult}.
 */

describe("ChatStream reassembly (unit)", () => {
  async function* events(list: RawStreamEvent[]): AsyncGenerator<RawStreamEvent> {
    for (const e of list) yield e;
  }

  it("accumulates text and exposes it on .final()", async () => {
    const stream = new ChatStream(
      "test",
      "m",
      events([
        { type: "text", delta: "Hel" },
        { type: "text", delta: "lo" },
        { type: "finish", finishReason: "stop", id: "c1" },
      ]),
    );
    const deltas: string[] = [];
    for await (const chunk of stream) if (chunk.type === "text") deltas.push(chunk.delta);
    expect(deltas).toEqual(["Hel", "lo"]);
    const final = await stream.final();
    expect(final.content).toBe("Hello");
    expect(final.finishReason).toBe("stop");
  });

  it("stitches tool-call argument fragments into parsed arguments", async () => {
    const stream = new ChatStream(
      "test",
      "m",
      events([
        { type: "tool_call", index: 0, id: "call_1", name: "get_weather" },
        { type: "tool_call", index: 0, argumentsDelta: '{"ci' },
        { type: "tool_call", index: 0, argumentsDelta: 'ty":"Lagos"}' },
        { type: "finish", finishReason: "tool_calls", id: "c1" },
      ]),
    );
    const final = await stream.final();
    expect(final.toolCalls).toEqual([
      { id: "call_1", name: "get_weather", arguments: { city: "Lagos" } },
    ]);
  });

  it("throws InvalidToolArgumentsError on malformed streamed args", async () => {
    const stream = new ChatStream(
      "test",
      "m",
      events([
        { type: "tool_call", index: 0, id: "c", name: "bad", argumentsDelta: "{oops" },
        { type: "finish", finishReason: "tool_calls" },
      ]),
    );
    await expect(stream.final()).rejects.toBeInstanceOf(InvalidToolArgumentsError);
  });

  it("is single-consumption", async () => {
    const stream = new ChatStream("test", "m", events([{ type: "text", delta: "x" }]));
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    for await (const _ of stream) {
      /* consume */
    }
    await expect(async () => {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      for await (const _ of stream) {
        /* second pass */
      }
    }).rejects.toThrow(/already been consumed/);
  });
});

describe("OpenAI streaming (SSE wire format)", () => {
  const CREDS = { apiKey: "sk-test" };

  it("streams text deltas and assembles the final result", async () => {
    const mock = new MockFetch([
      {
        url: "/chat/completions",
        response: {
          sse: sse([
            '{"id":"cmpl_1","model":"gpt-4o","choices":[{"delta":{"content":"Hel"}}]}',
            '{"id":"cmpl_1","choices":[{"delta":{"content":"lo"}}]}',
            '{"id":"cmpl_1","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}',
            "[DONE]",
          ]),
        },
      },
    ]);
    const openai = new OpenAIProvider(mockContext(mock, CREDS));
    const stream = new ChatStream("openai", "gpt-4o", openai.streamChat({ messages: [{ role: "user", content: "hi" }] }));

    const text: string[] = [];
    for await (const chunk of stream) if (chunk.type === "text") text.push(chunk.delta);
    expect(text.join("")).toBe("Hello");

    const final = await stream.final();
    expect(final.content).toBe("Hello");
    expect(final.finishReason).toBe("stop");
    expect(final.usage).toEqual({ promptTokens: 3, completionTokens: 2, totalTokens: 5 });
    // Verify it actually asked for a stream.
    expect(mock.last.body).toMatchObject({ stream: true });
  });

  it("reassembles a streamed tool call", async () => {
    const mock = new MockFetch([
      {
        url: "/chat/completions",
        response: {
          sse: sse([
            '{"id":"c1","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"get_weather","arguments":""}}]}}]}',
            '{"id":"c1","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"city\\":"}}]}}]}',
            '{"id":"c1","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"Lagos\\"}"}}]}}]}',
            '{"id":"c1","choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
            "[DONE]",
          ]),
        },
      },
    ]);
    const openai = new OpenAIProvider(mockContext(mock, CREDS));
    const stream = new ChatStream("openai", "gpt-4o", openai.streamChat({ messages: [{ role: "user", content: "weather?" }] }));
    const final = await stream.final();
    expect(final.finishReason).toBe("tool_calls");
    expect(final.toolCalls).toEqual([
      { id: "call_1", name: "get_weather", arguments: { city: "Lagos" } },
    ]);
  });
});

describe("Anthropic streaming (named SSE events)", () => {
  const CREDS = { apiKey: "sk-ant-test" };

  it("streams text via content_block_delta and assembles usage", async () => {
    const mock = new MockFetch([
      {
        url: "/messages",
        response: {
          sse: sse([
            { event: "message_start", data: '{"type":"message_start","message":{"id":"msg_1","model":"claude-sonnet-4-6","usage":{"input_tokens":10}}}' },
            { event: "content_block_start", data: '{"type":"content_block_start","index":0,"content_block":{"type":"text"}}' },
            { event: "content_block_delta", data: '{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hel"}}' },
            { event: "content_block_delta", data: '{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"lo"}}' },
            { event: "message_delta", data: '{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}' },
            { event: "message_stop", data: '{"type":"message_stop"}' },
          ]),
        },
      },
    ]);
    const anthropic = new AnthropicProvider(mockContext(mock, CREDS));
    const stream = new ChatStream("anthropic", "claude-sonnet-4-6", anthropic.streamChat({ messages: [{ role: "user", content: "hi" }] }));

    const text: string[] = [];
    for await (const chunk of stream) if (chunk.type === "text") text.push(chunk.delta);
    expect(text.join("")).toBe("Hello");

    const final = await stream.final();
    expect(final.content).toBe("Hello");
    expect(final.finishReason).toBe("stop");
    expect(final.usage).toEqual({ promptTokens: 10, completionTokens: 5, totalTokens: 15 });
  });

  it("reassembles a streamed tool_use block from input_json_delta fragments", async () => {
    const mock = new MockFetch([
      {
        url: "/messages",
        response: {
          sse: sse([
            { event: "message_start", data: '{"type":"message_start","message":{"id":"msg_2","model":"claude-sonnet-4-6","usage":{"input_tokens":8}}}' },
            { event: "content_block_start", data: '{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"get_weather"}}' },
            { event: "content_block_delta", data: '{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"city\\":"}}' },
            { event: "content_block_delta", data: '{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"\\"Lagos\\"}"}}' },
            { event: "content_block_stop", data: '{"type":"content_block_stop","index":0}' },
            { event: "message_delta", data: '{"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":12}}' },
            { event: "message_stop", data: '{"type":"message_stop"}' },
          ]),
        },
      },
    ]);
    const anthropic = new AnthropicProvider(mockContext(mock, CREDS));
    const stream = new ChatStream("anthropic", "claude-sonnet-4-6", anthropic.streamChat({ messages: [{ role: "user", content: "weather?" }] }));
    const final = await stream.final();
    expect(final.finishReason).toBe("tool_calls");
    expect(final.toolCalls).toEqual([
      { id: "toolu_1", name: "get_weather", arguments: { city: "Lagos" } },
    ]);
  });
});
