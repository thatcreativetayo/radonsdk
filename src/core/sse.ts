import { StreamError } from "../errors.js";

/**
 * One parsed Server-Sent Events record. `event` is the SSE `event:` field (used
 * by Anthropic's stream: `message_start`, `content_block_delta`, …); OpenAI-style
 * streams omit it and put everything in `data:`. `data` is the concatenated
 * `data:` payload for the record (still a raw string — the caller JSON-parses it).
 */
export interface SSERecord {
  event?: string;
  data: string;
}

/**
 * Decode a `fetch` response body (a byte stream) into SSE records.
 *
 * Every streaming LLM provider Radon targets speaks SSE, differing only in
 * whether they set the `event:` field and how they signal completion (OpenAI/
 * OpenAI-compatible send a literal `data: [DONE]`; Anthropic sends a
 * `message_stop` event; Gemini with `?alt=sse` just ends the stream). This
 * parser handles the transport uniformly — buffering partial chunks, splitting
 * on blank lines, joining multi-line `data:` fields per the SSE spec — and yields
 * one {@link SSERecord} per event. Each adapter maps records to normalized
 * {@link StreamChunk}s; `[DONE]` sentinels are filtered here.
 *
 * @param body     The response body stream (`res.body`).
 * @param provider Provider slug, for error attribution.
 */
export async function* parseSSE(
  body: ReadableStream<Uint8Array>,
  provider: string,
): AsyncGenerator<SSERecord> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });

      // SSE events are separated by a blank line. Normalize CRLF → LF first.
      let sepIndex: number;
      buffer = buffer.replace(/\r\n/g, "\n");
      while ((sepIndex = buffer.indexOf("\n\n")) !== -1) {
        const rawEvent = buffer.slice(0, sepIndex);
        buffer = buffer.slice(sepIndex + 2);
        const record = parseEvent(rawEvent);
        if (record) yield record;
      }
    }

    // Flush any trailing event not terminated by a blank line.
    const tail = buffer.trim();
    if (tail) {
      const record = parseEvent(tail);
      if (record) yield record;
    }
  } catch (err) {
    // A caller-initiated abort is surfaced verbatim (it's not a stream defect).
    if (err instanceof Error && err.name === "AbortError") throw err;
    throw new StreamError(provider, "The response stream ended unexpectedly.", err);
  } finally {
    reader.releaseLock();
  }
}

/**
 * Parse one raw SSE event block (the text between blank lines) into a record.
 * Returns null for comment-only blocks (`: keep-alive`) and for the OpenAI
 * `[DONE]` sentinel, which callers treat as "stream finished, not an event".
 */
function parseEvent(rawEvent: string): SSERecord | null {
  let event: string | undefined;
  const dataLines: string[] = [];

  for (const line of rawEvent.split("\n")) {
    if (!line || line.startsWith(":")) continue; // blank or comment
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    // Per the SSE spec, a single leading space after the colon is stripped.
    let val = colon === -1 ? "" : line.slice(colon + 1);
    if (val.startsWith(" ")) val = val.slice(1);

    if (field === "event") event = val;
    else if (field === "data") dataLines.push(val);
    // `id:` and `retry:` are ignored — no provider we target relies on them.
  }

  if (dataLines.length === 0) return null;
  const data = dataLines.join("\n");
  if (data === "[DONE]") return null; // OpenAI-family end sentinel
  return { event, data };
}
