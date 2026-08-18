import { InvalidToolArgumentsError } from "../errors.js";
import type { ChatResult, FinishReason, StreamChunk, ToolCall, Usage } from "./types.js";

/**
 * The low-level event an adapter's `streamChat()` yields. It is deliberately
 * "dumb": text and tool-call *fragments* plus a terminal `finish` carrying only
 * the provider-specific scalars (id/model/usage/finishReason/raw). The generic
 * reassembly — concatenating text, stitching tool-call argument fragments back
 * into whole JSON, parsing it, and building the final {@link ChatResult} — lives
 * once in {@link ChatStream}, so no adapter reimplements it (and every provider
 * streams tool calls identically from the consumer's point of view).
 */
export type RawStreamEvent =
  | { type: "text"; delta: string }
  | {
      type: "tool_call";
      index: number;
      id?: string;
      name?: string;
      argumentsDelta?: string;
    }
  | {
      type: "finish";
      finishReason: FinishReason;
      usage?: Usage;
      /** Provider completion id, if known. */
      id?: string;
      /** Model actually used, if the provider echoes it. */
      model?: string;
      /** The untouched terminal provider payload. */
      raw?: unknown;
    };

/** Internal accumulator for one tool call being streamed in fragments. */
interface ToolFragment {
  id?: string;
  name?: string;
  args: string;
}

/**
 * A normalized streaming chat response. It is an `AsyncIterable<StreamChunk>` —
 * `for await (const chunk of stream)` yields text deltas, tool-call deltas, and
 * a terminal `finish` chunk carrying the fully-assembled {@link ChatResult}.
 *
 * For the common "just stream the text" case, use {@link textStream}. For the
 * "stream but I also want the final object" case, iterate and read the `finish`
 * chunk's `message`, or call {@link final} (which drains the stream and returns
 * the assembled result). The stream is single-consumption.
 */
export class ChatStream implements AsyncIterable<StreamChunk> {
  private text = "";
  private readonly toolFragments = new Map<number, ToolFragment>();
  private result: ChatResult | null = null;
  private started = false;

  constructor(
    private readonly provider: string,
    private readonly model: string,
    private readonly source: AsyncIterable<RawStreamEvent>,
  ) {}

  async *[Symbol.asyncIterator](): AsyncIterator<StreamChunk> {
    if (this.started) {
      throw new Error(
        "This ChatStream has already been consumed. Streams are single-use — call chat() again for a fresh one.",
      );
    }
    this.started = true;

    for await (const ev of this.source) {
      switch (ev.type) {
        case "text": {
          if (!ev.delta) break;
          this.text += ev.delta;
          yield { type: "text", delta: ev.delta };
          break;
        }
        case "tool_call": {
          const frag = this.toolFragments.get(ev.index) ?? { args: "" };
          if (ev.id) frag.id = ev.id;
          if (ev.name) frag.name = ev.name;
          if (ev.argumentsDelta) frag.args += ev.argumentsDelta;
          this.toolFragments.set(ev.index, frag);
          yield {
            type: "tool_call",
            index: ev.index,
            id: ev.id,
            name: ev.name,
            argumentsDelta: ev.argumentsDelta,
          };
          break;
        }
        case "finish": {
          this.result = this.assemble(ev);
          yield {
            type: "finish",
            finishReason: ev.finishReason,
            usage: ev.usage,
            message: this.result,
          };
          break;
        }
      }
    }

    // Some providers just close the stream without an explicit terminal event.
    if (!this.result) {
      const message = this.assemble({ type: "finish", finishReason: "stop" });
      this.result = message;
      yield { type: "finish", finishReason: "stop", message };
    }
  }

  /** Yields only the text deltas — the common "print tokens as they arrive" case. */
  async *textStream(): AsyncGenerator<string> {
    for await (const chunk of this) {
      if (chunk.type === "text") yield chunk.delta;
    }
  }

  /**
   * Drain the stream (if not already consumed) and return the fully-assembled
   * {@link ChatResult}, with tool-call arguments reassembled and parsed. Safe to
   * call after iterating — it returns the same result object.
   */
  async final(): Promise<ChatResult> {
    if (this.result && this.started) return this.result;
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    for await (const _ of this) {
      /* drain */
    }
    return this.result as ChatResult;
  }

  /** Build the final result from accumulated text + tool-call fragments. */
  private assemble(ev: Extract<RawStreamEvent, { type: "finish" }>): ChatResult {
    const toolCalls = this.reassembleToolCalls();
    return {
      id: ev.id ?? "",
      provider: this.provider,
      model: ev.model ?? this.model,
      content: this.text,
      toolCalls,
      finishReason: ev.finishReason,
      usage: ev.usage,
      raw: ev.raw,
    };
  }

  /** Turn accumulated fragments into parsed {@link ToolCall}s, in index order. */
  private reassembleToolCalls(): ToolCall[] {
    const indices = [...this.toolFragments.keys()].sort((a, b) => a - b);
    const calls: ToolCall[] = [];
    for (const index of indices) {
      const frag = this.toolFragments.get(index)!;
      const name = frag.name ?? "";
      const raw = frag.args.trim();
      let args: Record<string, unknown>;
      if (!raw) {
        args = {};
      } else {
        try {
          args = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          throw new InvalidToolArgumentsError(this.provider, name, frag.args);
        }
      }
      calls.push({ id: frag.id ?? `call_${index}`, name, arguments: args });
    }
    return calls;
  }
}
