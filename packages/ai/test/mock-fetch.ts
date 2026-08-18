import type { ProviderContext } from "../src/core/provider.js";

/** A recorded outbound HTTP call, for asserting exactly what an adapter sent. */
export interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  /** Parsed body: an object for JSON bodies, or the raw string otherwise. */
  body: Record<string, unknown> | unknown;
  rawBody?: string;
}

/** A canned response the fake fetch should return for a matching request. */
export interface MockResponse {
  status?: number;
  json?: unknown;
  text?: string;
  /** Serve a Server-Sent Events stream from these raw event blocks (see {@link sse}). */
  sse?: string[];
  /** Response headers (e.g. retry-after). */
  headers?: Record<string, string>;
}

/** Matches a request to a canned response. `url` may be a substring or RegExp. */
export interface MockRoute {
  url: string | RegExp;
  method?: string;
  response: MockResponse | ((req: RecordedRequest) => MockResponse);
}

/**
 * A fetch double that records every request and replies from a route table.
 * Lets adapter tests assert the exact URL, auth header, and body an adapter
 * produces — verifying it speaks each provider's real wire format — and lets
 * streaming tests drive a canned SSE stream, all without any network access.
 */
export class MockFetch {
  readonly requests: RecordedRequest[] = [];

  constructor(private readonly routes: MockRoute[]) {}

  /** The `fetch`-compatible function to inject into a ProviderContext. */
  get fetch(): typeof fetch {
    return (async (
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ): Promise<Response> => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      const rawBody = typeof init?.body === "string" ? init.body : undefined;
      const headers = normalizeHeaders(init?.headers as HeadersInput);

      const recorded: RecordedRequest = {
        url,
        method,
        headers,
        body: parseBody(rawBody, headers["content-type"]),
        rawBody,
      };
      this.requests.push(recorded);

      const route = this.routes.find(
        (r) =>
          (r.method ? r.method.toUpperCase() === method : true) &&
          (typeof r.url === "string" ? url.includes(r.url) : r.url.test(url)),
      );
      if (!route) {
        return jsonResponse(404, { error: { message: `No mock route for ${method} ${url}` } });
      }
      const res = typeof route.response === "function" ? route.response(recorded) : route.response;

      if (res.sse !== undefined) {
        return sseResponse(res.sse, res.status ?? 200, res.headers);
      }
      if (res.text !== undefined) {
        return new Response(res.text, { status: res.status ?? 200, headers: res.headers });
      }
      return jsonResponse(res.status ?? 200, res.json ?? {}, res.headers);
    }) as typeof fetch;
  }

  /** The single most recent request (convenience for single-call adapters). */
  get last(): RecordedRequest {
    const r = this.requests[this.requests.length - 1];
    if (!r) throw new Error("No requests recorded.");
    return r;
  }
}

/** Build a ProviderContext wired to a MockFetch. */
export function mockContext(
  mock: MockFetch,
  options: Record<string, unknown> = {},
): ProviderContext {
  return {
    options,
    fetch: mock.fetch,
    now: () => new Date("2026-01-01T00:00:00Z"),
  };
}

/**
 * Build a raw SSE body string from event blocks. Each entry is the payload of
 * one event; a bare string becomes `data: <string>`, and an object `{event, data}`
 * becomes `event: <event>\ndata: <data>`. Blocks are separated by blank lines.
 */
export function sse(blocks: Array<string | { event?: string; data: string }>): string[] {
  return blocks.map((b) => {
    if (typeof b === "string") return `data: ${b}`;
    const lines: string[] = [];
    if (b.event) lines.push(`event: ${b.event}`);
    lines.push(`data: ${b.data}`);
    return lines.join("\n");
  });
}

function sseResponse(blocks: string[], status: number, headers?: Record<string, string>): Response {
  const body = blocks.map((b) => `${b}\n\n`).join("");
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(body));
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { "Content-Type": "text/event-stream", ...headers },
  });
}

function jsonResponse(status: number, body: unknown, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

type HeadersInput = Headers | string[][] | Record<string, string> | undefined;

function normalizeHeaders(headers: HeadersInput): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  if (headers instanceof Headers) {
    headers.forEach((v: string, k: string) => (out[k.toLowerCase()] = v));
  } else if (Array.isArray(headers)) {
    for (const [k, v] of headers) out[k!.toLowerCase()] = v!;
  } else {
    for (const [k, v] of Object.entries(headers)) out[k.toLowerCase()] = String(v);
  }
  return out;
}

function parseBody(raw: string | undefined, contentType?: string): Record<string, unknown> | unknown {
  if (!raw) return undefined;
  if (contentType?.includes("application/json")) {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  return raw;
}
