import {
  AuthenticationError,
  ContextLengthExceededError,
  NetworkError,
  ProviderApiError,
  RateLimitError,
} from "../errors.js";

/** Get a fetch implementation, defaulting to the global one (Node 18+). */
export function getFetch(custom?: typeof fetch): typeof fetch {
  const f = custom ?? globalThis.fetch;
  if (!f) {
    throw new Error(
      "No global `fetch` available. Use Node 18+ or pass a `fetch` implementation in the RadonAI config.",
    );
  }
  return f;
}

/** Read a response body as text without throwing. */
export async function safeText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return "<no body>";
  }
}

export interface HttpRequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  headers?: Record<string, string>;
  /** JSON body — serialized and sent with `Content-Type: application/json`. */
  json?: unknown;
  /** Raw string body (adapter sets its own Content-Type header). */
  body?: string;
  /** Query params appended to the URL. */
  query?: Record<string, string | number | boolean | undefined>;
  /** Abort signal forwarded to fetch. */
  signal?: AbortSignal;
}

/**
 * A thin, provider-aware HTTP client shared by every adapter. It centralizes the
 * boring, error-prone parts — JSON encoding, non-2xx handling, and turning
 * transport failures into typed {@link NetworkError} / {@link ProviderApiError} /
 * {@link RateLimitError} / {@link AuthenticationError} — so each adapter is just
 * "build request, map response".
 *
 * It intentionally does NOT know about auth: each adapter passes its own auth
 * header(s). This is deliberately not an SDK dependency — plain `fetch` under the
 * hood, matching the rest of the Radon suite's "talk to the HTTP API directly"
 * approach. The same instance is what a consumer gets from the `rawClient()`
 * escape hatch, so `request` / `requestStream` are the low-level primitives they
 * can reach for when the normalized API doesn't cover something.
 */
export class HttpClient {
  constructor(
    readonly provider: string,
    readonly baseUrl: string,
    private readonly fetchImpl: typeof fetch,
    readonly defaultHeaders: Record<string, string> = {},
  ) {}

  /** Perform a request and parse a JSON response. Throws typed errors on failure. */
  async request<T = unknown>(path: string, options: HttpRequestOptions = {}): Promise<T> {
    const res = await this.raw(path, options);
    const text = await safeText(res);
    const parsed = text ? tryParseJson(text) : undefined;

    if (!res.ok) throw this.toError(parsed, text, res);
    return parsed as T;
  }

  /**
   * Perform a request and return the raw {@link Response} WITHOUT reading the
   * body — used for streaming (the caller consumes `res.body`). Non-2xx
   * responses are read and turned into the same typed errors as {@link request}.
   */
  async requestStream(path: string, options: HttpRequestOptions = {}): Promise<Response> {
    const res = await this.raw(path, options);
    if (!res.ok) {
      const text = await safeText(res);
      throw this.toError(text ? tryParseJson(text) : undefined, text, res);
    }
    if (!res.body) {
      throw new ProviderApiError(this.provider, "The streaming response had no body.", {
        status: res.status,
        code: "stream_error",
      });
    }
    return res;
  }

  /** Low-level: build + send the request, returning the raw Response (may be non-2xx). */
  private async raw(path: string, options: HttpRequestOptions): Promise<Response> {
    const url = this.buildUrl(path, options.query);
    const headers: Record<string, string> = { ...this.defaultHeaders, ...options.headers };

    let body: string | undefined;
    if (options.json !== undefined) {
      body = JSON.stringify(options.json);
      headers["Content-Type"] ??= "application/json";
      headers["Accept"] ??= "application/json";
    } else if (options.body !== undefined) {
      body = options.body;
    }

    try {
      return await this.fetchImpl(url, {
        method: options.method ?? "GET",
        headers,
        body,
        signal: options.signal,
      });
    } catch (err) {
      throw new NetworkError(this.provider, err);
    }
  }

  /** Build a full URL from a path (or absolute URL) + optional query params. */
  buildUrl(path: string, query?: HttpRequestOptions["query"]): string {
    const base = path.startsWith("http") ? path : `${this.baseUrl}${path}`;
    if (!query) return base;
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined) params.append(k, String(v));
    }
    const qs = params.toString();
    return qs ? `${base}${base.includes("?") ? "&" : "?"}${qs}` : base;
  }

  /** Map a non-2xx response to the most specific typed error we can. */
  private toError(parsed: unknown, text: string, res: Response): Error {
    const message = extractProviderMessage(parsed) ?? `HTTP ${res.status}: ${text.slice(0, 500)}`;
    const providerCode = extractProviderCode(parsed);

    if (res.status === 429) {
      const retryAfter = Number(res.headers.get("retry-after"));
      return new RateLimitError(this.provider, Number.isFinite(retryAfter) ? retryAfter : undefined);
    }
    if (res.status === 401 || res.status === 403) {
      return new AuthenticationError(this.provider, `[${this.provider}] ${message}`);
    }
    if (looksLikeContextLength(message, providerCode)) {
      return new ContextLengthExceededError(this.provider, message);
    }
    return new ProviderApiError(this.provider, message, {
      status: res.status,
      providerCode,
      raw: parsed ?? text,
    });
  }
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** True when a provider error reads like a context-window overflow. */
function looksLikeContextLength(message: string, code?: string): boolean {
  const m = message.toLowerCase();
  return (
    code === "context_length_exceeded" ||
    m.includes("context length") ||
    m.includes("context window") ||
    m.includes("maximum context") ||
    m.includes("too many tokens") ||
    (m.includes("token") && m.includes("maximum") && m.includes("exceed"))
  );
}

/** Best-effort extraction of a human message from common provider error shapes. */
function extractProviderMessage(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const b = body as Record<string, unknown>;
  // { error: { message } } | { error: "..." } | { message } | { detail } | { errors: [...] }
  const err = b["error"];
  if (typeof err === "string") return err;
  if (err && typeof err === "object") {
    const m = (err as Record<string, unknown>)["message"];
    if (typeof m === "string") return m;
  }
  for (const key of ["message", "detail", "error_description"]) {
    const v = b[key];
    if (typeof v === "string") return v;
  }
  const errors = b["errors"];
  if (Array.isArray(errors) && errors.length) {
    const first = errors[0] as Record<string, unknown>;
    const m = first?.["message"] ?? first?.["detail"];
    if (typeof m === "string") return m;
  }
  return undefined;
}

/** Best-effort extraction of a provider machine code from common error shapes. */
function extractProviderCode(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const b = body as Record<string, unknown>;
  const err = b["error"];
  if (err && typeof err === "object") {
    const c = (err as Record<string, unknown>)["code"] ?? (err as Record<string, unknown>)["type"];
    if (typeof c === "string") return c;
  }
  for (const key of ["code", "error_code", "type"]) {
    const v = b[key];
    if (typeof v === "string") return v;
  }
  return undefined;
}
