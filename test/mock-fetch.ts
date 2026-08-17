import type { ProviderContext } from "../src/core/provider.js";

/** A recorded outbound HTTP call, for asserting exactly what an adapter sent. */
export interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  /** The request body as a string (form/json/xml) when present. */
  body?: string;
  /** The request body as raw bytes (for binary uploads). */
  bodyBytes?: Buffer;
}

/** A canned response the fake fetch should return for a matching request. */
export interface MockResponse {
  status?: number;
  json?: unknown;
  text?: string;
  /** Binary body (object downloads). */
  bytes?: Buffer;
  /** Response headers (lowercased on the way in). */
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
 * Lets adapter tests assert the exact URL, auth/signature headers, and body an
 * adapter produces — verifying it speaks each provider's real wire format —
 * without any network access. Unlike the payments mock it captures binary
 * bodies and can serve binary downloads.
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
      const { body, bodyBytes } = readBody(init?.body);
      const headers = normalizeHeaders(init?.headers as HeadersInput);

      const recorded: RecordedRequest = { url, method, headers, body, bodyBytes };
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
      const resHeaders = lowerHeaders(res.headers);
      if (res.bytes !== undefined) {
        return new Response(res.bytes, { status: res.status ?? 200, headers: resHeaders });
      }
      if (res.text !== undefined) {
        return new Response(res.text, { status: res.status ?? 200, headers: resHeaders });
      }
      return jsonResponse(res.status ?? 200, res.json ?? {}, resHeaders);
    }) as typeof fetch;
  }

  /** The single most recent request (convenience for single-call adapters). */
  get last(): RecordedRequest {
    const r = this.requests[this.requests.length - 1];
    if (!r) throw new Error("No requests recorded.");
    return r;
  }

  /** The i-th recorded request. */
  at(index: number): RecordedRequest {
    const r = this.requests[index];
    if (!r) throw new Error(`No request recorded at index ${index}.`);
    return r;
  }
}

/**
 * Build a ProviderContext wired to a MockFetch, with a FIXED clock so SigV4
 * signatures are deterministic across test runs.
 */
export function mockContext(
  mock: MockFetch,
  options: Record<string, unknown> = {},
  mode: "test" | "live" = "test",
): ProviderContext {
  return {
    mode,
    options,
    fetch: mock.fetch,
    now: () => new Date("2026-01-01T00:00:00Z"),
  };
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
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

function lowerHeaders(headers?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers ?? {})) out[k.toLowerCase()] = v;
  return out;
}

function readBody(body: unknown): { body?: string; bodyBytes?: Buffer } {
  if (body === undefined || body === null) return {};
  if (typeof body === "string") return { body };
  if (Buffer.isBuffer(body)) return { body: body.toString("utf8"), bodyBytes: body };
  if (body instanceof Uint8Array) {
    const buf = Buffer.from(body);
    return { body: buf.toString("utf8"), bodyBytes: buf };
  }
  return { body: String(body) };
}
