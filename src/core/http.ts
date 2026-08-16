import { NetworkError, ProviderApiError } from "../errors.js";

/** Get a fetch implementation, defaulting to the global one (Node 18+). */
export function getFetch(custom?: typeof fetch): typeof fetch {
  const f = custom ?? globalThis.fetch;
  if (!f) {
    throw new Error(
      "No global `fetch` available. Use Node 18+ or pass a `fetch` implementation in the RadonPayments config.",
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

/** Basic-auth header value for `user:pass` style provider keys. */
export function basicAuth(user: string, pass = ""): string {
  return `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
}

export interface HttpRequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  headers?: Record<string, string>;
  /** JSON body — serialized and sent with `Content-Type: application/json`. */
  json?: unknown;
  /** Form body — serialized as `application/x-www-form-urlencoded`. */
  form?: Record<string, string | number | boolean | undefined>;
  /** Raw string body (adapter sets its own Content-Type header). */
  body?: string;
  /** Query params appended to the URL. */
  query?: Record<string, string | number | boolean | undefined>;
}

/**
 * A thin, provider-aware HTTP client shared by every adapter. It centralizes the
 * boring, error-prone parts — JSON/form encoding, non-2xx handling, and turning
 * transport failures into typed {@link NetworkError} / {@link ProviderApiError}
 * — so each adapter is just "build request, map response".
 *
 * It intentionally does NOT know about auth: each adapter passes its own auth
 * header. This is deliberately not an SDK dependency — plain `fetch` under the
 * hood, matching `@radonsdk/auth`'s "talk to the HTTP API directly" approach.
 */
export class HttpClient {
  constructor(
    private readonly provider: string,
    private readonly baseUrl: string,
    private readonly fetchImpl: typeof fetch,
    private readonly defaultHeaders: Record<string, string> = {},
  ) {}

  /** Perform a request and parse a JSON response. Throws typed errors on failure. */
  async request<T = unknown>(path: string, options: HttpRequestOptions = {}): Promise<T> {
    const url = this.buildUrl(path, options.query);
    const headers: Record<string, string> = { ...this.defaultHeaders, ...options.headers };

    let body: string | undefined;
    if (options.json !== undefined) {
      body = JSON.stringify(options.json);
      headers["Content-Type"] ??= "application/json";
      headers["Accept"] ??= "application/json";
    } else if (options.form !== undefined) {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(options.form)) {
        if (v !== undefined) params.append(k, String(v));
      }
      body = params.toString();
      headers["Content-Type"] ??= "application/x-www-form-urlencoded";
    } else if (options.body !== undefined) {
      body = options.body;
    }

    let res: Response;
    try {
      res = await this.fetchImpl(url, { method: options.method ?? "GET", headers, body });
    } catch (err) {
      throw new NetworkError(this.provider, err);
    }

    const text = await safeText(res);
    const parsed = text ? tryParseJson(text) : undefined;

    if (!res.ok) {
      throw new ProviderApiError(this.provider, this.describeError(parsed, text, res.status), {
        code: res.status === 401 || res.status === 403 ? "authentication_failed" : "provider_error",
        status: res.status,
        providerCode: extractProviderCode(parsed),
        raw: parsed ?? text,
      });
    }

    return parsed as T;
  }

  private buildUrl(path: string, query?: HttpRequestOptions["query"]): string {
    const base = path.startsWith("http") ? path : `${this.baseUrl}${path}`;
    if (!query) return base;
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined) params.append(k, String(v));
    }
    const qs = params.toString();
    return qs ? `${base}${base.includes("?") ? "&" : "?"}${qs}` : base;
  }

  private describeError(parsed: unknown, text: string, status: number): string {
    const msg = extractProviderMessage(parsed);
    return msg ?? `HTTP ${status}: ${text.slice(0, 500)}`;
  }
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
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
  for (const key of ["message", "detail", "error_description", "responseMessage"]) {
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
