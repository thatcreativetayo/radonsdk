import { AuthenticationError, NetworkError, ProviderApiError } from "../errors.js";

/** Get a fetch implementation, defaulting to the global one (Node 18+). */
export function getFetch(custom?: typeof fetch): typeof fetch {
  const f = custom ?? globalThis.fetch;
  if (!f) {
    throw new Error(
      "No global `fetch` available. Use Node 18+ or pass a `fetch` implementation in the RadonStorage config.",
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

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";

/** A body an adapter can send: raw bytes or a string. Streams are buffered by the caller. */
export type HttpBody = Buffer | Uint8Array | string;

export interface HttpRequestOptions {
  method?: HttpMethod;
  headers?: Record<string, string>;
  /** Raw body bytes/string. For JSON, stringify and set Content-Type yourself, or use `json`. */
  body?: HttpBody;
  /** JSON body — serialized and sent with `Content-Type: application/json`. */
  json?: unknown;
  /** Query params appended to the URL. */
  query?: Record<string, string | number | boolean | undefined>;
}

/**
 * A thin, provider-aware HTTP client shared by every adapter. It centralizes the
 * boring, error-prone parts — query building, non-2xx handling, and turning
 * transport failures into typed {@link NetworkError} / {@link ProviderApiError}
 * — so each adapter is just "build request, map response". Unlike the payments
 * client it speaks binary: object bytes go up as `Buffer`, and {@link buffer}
 * pulls object bytes back down.
 *
 * It intentionally does NOT know about auth: each adapter passes its own signed
 * headers (via {@link import("./sigv4.js").signRequest} or a token). This is not
 * an SDK dependency — plain `fetch` under the hood, matching the rest of Radon.
 */
export class HttpClient {
  constructor(
    private readonly provider: string,
    private readonly baseUrl: string,
    private readonly fetchImpl: typeof fetch,
    private readonly defaultHeaders: Record<string, string> = {},
  ) {}

  /** Perform a request and return the raw {@link Response} WITHOUT throwing on
   * non-2xx (only on transport failure). Use for HEAD/exists checks that must
   * inspect the status code (404 vs 200) themselves. */
  async raw(path: string, options: HttpRequestOptions = {}): Promise<Response> {
    const { url, headers, body } = this.prepare(path, options);
    try {
      return await this.fetchImpl(url, {
        method: options.method ?? "GET",
        headers,
        body: body as Uint8Array | string | undefined,
      });
    } catch (err) {
      throw new NetworkError(this.provider, err);
    }
  }

  /** Perform a request, throwing a typed error on non-2xx, and return the {@link Response}. */
  async send(path: string, options: HttpRequestOptions = {}): Promise<Response> {
    const res = await this.raw(path, options);
    if (!res.ok) await this.throwForStatus(res);
    return res;
  }

  /** Perform a request and parse a JSON response. Throws typed errors on non-2xx. */
  async json<T = unknown>(path: string, options: HttpRequestOptions = {}): Promise<T> {
    const res = await this.send(path, options);
    const text = await safeText(res);
    return (text ? tryParseJson(text) : undefined) as T;
  }

  /** Perform a request and return the response body as text. Throws typed errors on non-2xx. */
  async text(path: string, options: HttpRequestOptions = {}): Promise<string> {
    const res = await this.send(path, options);
    return safeText(res);
  }

  /** Perform a request and return the response body as a {@link Buffer} (binary download). */
  async buffer(path: string, options: HttpRequestOptions = {}): Promise<Buffer> {
    const res = await this.send(path, options);
    const ab = await res.arrayBuffer();
    return Buffer.from(ab);
  }

  /** Turn a non-2xx {@link Response} into the right typed error and throw it. */
  async throwForStatus(res: Response): Promise<never> {
    const text = await safeText(res);
    const parsed = text ? tryParseJson(text) : undefined;
    const message = describeError(parsed, text, res.status);
    if (res.status === 401 || res.status === 403) {
      throw new AuthenticationError(this.provider, `[${this.provider}] ${message}`);
    }
    throw new ProviderApiError(this.provider, message, {
      status: res.status,
      providerCode: extractProviderCode(parsed),
      raw: parsed ?? text,
    });
  }

  /** Build the absolute URL, merged headers, and body for a request. */
  private prepare(
    path: string,
    options: HttpRequestOptions,
  ): { url: string; headers: Record<string, string>; body: HttpBody | undefined } {
    const url = this.buildUrl(path, options.query);
    const headers: Record<string, string> = { ...this.defaultHeaders, ...options.headers };
    let body = options.body;
    if (options.json !== undefined) {
      body = JSON.stringify(options.json);
      headers["Content-Type"] ??= "application/json";
      headers["Accept"] ??= "application/json";
    }
    return { url, headers, body };
  }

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
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function describeError(parsed: unknown, text: string, status: number): string {
  const msg = extractProviderMessage(parsed) ?? extractXmlMessage(text);
  return msg ?? `HTTP ${status}: ${text.slice(0, 500)}`;
}

/** Best-effort extraction of a human message from common JSON provider error shapes. */
function extractProviderMessage(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const b = body as Record<string, unknown>;
  const err = b["error"];
  if (typeof err === "string") return err;
  if (err && typeof err === "object") {
    const m = (err as Record<string, unknown>)["message"];
    if (typeof m === "string") return m;
  }
  for (const key of ["message", "detail", "error_description", "Message"]) {
    const v = b[key];
    if (typeof v === "string") return v;
  }
  return undefined;
}

/** S3-family errors are XML: `<Error><Code>…</Code><Message>…</Message></Error>`. */
function extractXmlMessage(text: string): string | undefined {
  const code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1];
  const message = /<Message>([^<]+)<\/Message>/.exec(text)?.[1];
  if (code && message) return `${code}: ${message}`;
  return message ?? code;
}

/** Best-effort extraction of a provider machine code from common error shapes. */
function extractProviderCode(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const b = body as Record<string, unknown>;
  for (const key of ["code", "error_code", "type", "Code"]) {
    const v = b[key];
    if (typeof v === "string") return v;
  }
  return undefined;
}
