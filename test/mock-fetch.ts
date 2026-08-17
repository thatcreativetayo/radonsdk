import type { ProviderContext } from "../src/core/provider.js";

/** A recorded outbound HTTP call, for asserting exactly what an adapter sent. */
export interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  /** Parsed body: an object for form/json bodies, or the raw string otherwise. */
  body: Record<string, unknown> | unknown;
  rawBody?: string;
}

/** A canned response the fake fetch should return for a matching request. */
export interface MockResponse {
  status?: number;
  json?: unknown;
  text?: string;
  /** Response headers (e.g. SendGrid's `x-message-id`). */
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
 * produces — verifying it speaks each provider's real wire format — without any
 * network access.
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
        body: isFormData(init?.body)
          ? formDataToObject(init!.body as FormData)
          : parseBody(rawBody, headers["content-type"]),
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
      const resHeaders = { "Content-Type": "application/json", ...(res.headers ?? {}) };
      if (res.text !== undefined) {
        return new Response(res.text, { status: res.status ?? 200, headers: res.headers });
      }
      return new Response(JSON.stringify(res.json ?? {}), {
        status: res.status ?? 200,
        headers: resHeaders,
      });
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
  defaultFrom = "Acme <hello@acme.com>",
): ProviderContext {
  return {
    options,
    defaultFrom,
    fetch: mock.fetch,
    now: () => new Date("2026-01-01T00:00:00Z"),
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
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
  if (contentType?.includes("application/x-www-form-urlencoded")) {
    return Object.fromEntries(new URLSearchParams(raw));
  }
  return raw;
}

function isFormData(body: unknown): body is FormData {
  return typeof FormData !== "undefined" && body instanceof FormData;
}

/**
 * Flatten a FormData for assertions: repeated keys collapse to an array; file
 * (Blob) values are recorded as `{ filename, size }` so tests can assert an
 * attachment was added without reading its bytes.
 */
function formDataToObject(form: FormData): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of form.entries()) {
    const v =
      typeof value === "string"
        ? value
        : { filename: (value as File).name, size: (value as Blob).size };
    if (key in out) {
      const existing = out[key];
      out[key] = Array.isArray(existing) ? [...existing, v] : [existing, v];
    } else {
      out[key] = v;
    }
  }
  return out;
}
