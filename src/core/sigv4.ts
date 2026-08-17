import { hmacBytes, sha256Hex } from "./signature.js";

/**
 * AWS Signature Version 4 — the request-signing scheme used by Amazon S3 and
 * every S3-compatible store (Cloudflare R2, Backblaze B2, Wasabi, MinIO,
 * DigitalOcean Spaces, Scaleway, Storj, Filebase, Tigris, Ceph RGW, …). This one
 * file is the shared authentication primitive for the whole object-storage
 * family: a provider adapter just points it at the right host, region, and
 * bucket.
 *
 * Two signing modes, both implemented here:
 *   - {@link SigV4Signer.sign}     — the `Authorization` header form, used for
 *                                    server-side PUT/GET/HEAD/DELETE/POST calls.
 *   - {@link SigV4Signer.presign}  — the query-string form, used to mint signed,
 *                                    time-limited URLs (`getUrl({ signed: true })`)
 *                                    and presigned upload (`PUT`) URLs.
 *
 * Reference: https://docs.aws.amazon.com/general/latest/gr/sigv4-signing.html
 *
 * ── Key-encoding contract ────────────────────────────────────────────────────
 * The signer trusts `new URL(input.url).pathname` as the already-canonical
 * CanonicalURI. Adapters MUST build object URLs by encoding the key with the
 * exported {@link uriEncode}`(key, false)` and appending it to the endpoint, so
 * the path is AWS-canonical before it ever reaches the signer. This avoids the
 * classic double-encoding bug (`%20` → `%2520`). Query values are re-canonicalized
 * from decoded `searchParams`, so callers pass them normally.
 */

export const SIGV4_ALGORITHM = "AWS4-HMAC-SHA256";
export const UNSIGNED_PAYLOAD = "UNSIGNED-PAYLOAD";

export interface SigV4Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  /** Temporary-credential session token (STS). Sent as `x-amz-security-token`. */
  sessionToken?: string;
}

export interface SigV4SignerOptions {
  region: string;
  /** AWS service name. "s3" for object storage. */
  service?: string;
  credentials: SigV4Credentials;
  /** Injectable clock for deterministic timestamps in tests. Defaults to `new Date()`. */
  now?: () => Date;
}

export interface SignInput {
  method: string;
  /** Full request URL, with the object key already {@link uriEncode}d into the path. */
  url: string;
  /** Headers to send and sign. `host` is derived from the URL if omitted. */
  headers?: Record<string, string>;
  /** Request body, for the payload hash. Omit and set {@link payloadHash} for large/streamed bodies. */
  body?: Buffer | Uint8Array | string;
  /**
   * Precomputed payload hash (hex SHA-256), or {@link UNSIGNED_PAYLOAD}. Overrides
   * hashing `body`. Use `UNSIGNED_PAYLOAD` for streaming uploads over HTTPS.
   */
  payloadHash?: string;
}

export interface SignResult {
  /** The full header set to send: the caller's headers plus host, x-amz-date,
   * x-amz-content-sha256, the Authorization header, and (if any) the session token. */
  headers: Record<string, string>;
}

export interface PresignInput {
  method: string;
  /** Full request URL, with the object key already {@link uriEncode}d into the path. */
  url: string;
  /** URL lifetime in seconds (S3 caps this at 604800 = 7 days). */
  expiresIn: number;
  /** Extra headers to sign (rare for presigned URLs; `host` is always signed). */
  headers?: Record<string, string>;
  /**
   * Extra query params folded into the signed URL, e.g.
   * `response-content-disposition`, `response-content-type`. Signed, so they
   * can't be tampered with.
   */
  query?: Record<string, string>;
}

/** A configured SigV4 signer bound to one region/service/credential set. */
export class SigV4Signer {
  private readonly region: string;
  private readonly service: string;
  private readonly credentials: SigV4Credentials;
  private readonly now: () => Date;

  constructor(options: SigV4SignerOptions) {
    this.region = options.region;
    this.service = options.service ?? "s3";
    this.credentials = options.credentials;
    this.now = options.now ?? (() => new Date());
  }

  /** Sign a request with the `Authorization` header form. */
  sign(input: SignInput): SignResult {
    const url = new URL(input.url);
    const { amzDate, dateStamp } = amzDates(this.now());

    const payloadHash =
      input.payloadHash ?? sha256Hex(input.body !== undefined ? toBuffer(input.body) : "");

    // Assemble the headers that will be both sent and signed.
    const headers: Record<string, string> = { ...(input.headers ?? {}) };
    setIfAbsent(headers, "host", url.host);
    headers["x-amz-date"] = amzDate;
    headers["x-amz-content-sha256"] = payloadHash;
    if (this.credentials.sessionToken) {
      headers["x-amz-security-token"] = this.credentials.sessionToken;
    }

    const { canonicalHeaders, signedHeaders } = canonicalizeHeaders(headers);
    const canonicalRequest = [
      input.method.toUpperCase(),
      url.pathname || "/",
      canonicalQueryString(url.searchParams),
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join("\n");

    const scope = `${dateStamp}/${this.region}/${this.service}/aws4_request`;
    const stringToSign = [
      SIGV4_ALGORITHM,
      amzDate,
      scope,
      sha256Hex(canonicalRequest),
    ].join("\n");

    const signature = this.computeSignature(dateStamp, stringToSign);
    headers["authorization"] =
      `${SIGV4_ALGORITHM} Credential=${this.credentials.accessKeyId}/${scope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`;

    return { headers };
  }

  /** Produce a signed, time-limited URL (query-string auth form). */
  presign(input: PresignInput): string {
    const url = new URL(input.url);
    const { amzDate, dateStamp } = amzDates(this.now());
    const scope = `${dateStamp}/${this.region}/${this.service}/aws4_request`;

    const headers: Record<string, string> = { ...(input.headers ?? {}) };
    setIfAbsent(headers, "host", url.host);
    const { canonicalHeaders, signedHeaders } = canonicalizeHeaders(headers);

    // X-Amz-* params are part of the signed query string.
    url.searchParams.set("X-Amz-Algorithm", SIGV4_ALGORITHM);
    url.searchParams.set("X-Amz-Credential", `${this.credentials.accessKeyId}/${scope}`);
    url.searchParams.set("X-Amz-Date", amzDate);
    url.searchParams.set("X-Amz-Expires", String(input.expiresIn));
    url.searchParams.set("X-Amz-SignedHeaders", signedHeaders);
    if (this.credentials.sessionToken) {
      url.searchParams.set("X-Amz-Security-Token", this.credentials.sessionToken);
    }
    for (const [k, v] of Object.entries(input.query ?? {})) {
      url.searchParams.set(k, v);
    }

    const canonicalRequest = [
      input.method.toUpperCase(),
      url.pathname || "/",
      canonicalQueryString(url.searchParams),
      canonicalHeaders,
      signedHeaders,
      UNSIGNED_PAYLOAD,
    ].join("\n");

    const stringToSign = [
      SIGV4_ALGORITHM,
      amzDate,
      scope,
      sha256Hex(canonicalRequest),
    ].join("\n");

    const signature = this.computeSignature(dateStamp, stringToSign);
    // The signature itself is NOT part of the canonical query — append it last.
    return `${url.origin}${url.pathname}?${canonicalQueryString(url.searchParams)}&X-Amz-Signature=${signature}`;
  }

  /** Derive the date/region/service signing key and HMAC the string-to-sign. */
  private computeSignature(dateStamp: string, stringToSign: string): string {
    const kDate = hmacBytes("sha256", `AWS4${this.credentials.secretAccessKey}`, dateStamp);
    const kRegion = hmacBytes("sha256", kDate, this.region);
    const kService = hmacBytes("sha256", kRegion, this.service);
    const kSigning = hmacBytes("sha256", kService, "aws4_request");
    return hmacBytes("sha256", kSigning, stringToSign).toString("hex");
  }
}

/**
 * AWS-flavored RFC 3986 percent-encoding. Unreserved chars (`A-Za-z0-9-_.~`)
 * pass through; everything else becomes uppercase `%XX`. Space → `%20` (never
 * `+`). Set `encodeSlash: false` to preserve `/` — used for object-key paths so
 * `a/b/c.png` stays a path; the default (true) is for query components.
 */
export function uriEncode(input: string, encodeSlash = true): string {
  const bytes = Buffer.from(input, "utf8");
  let out = "";
  for (const b of bytes) {
    if (
      (b >= 0x41 && b <= 0x5a) || // A-Z
      (b >= 0x61 && b <= 0x7a) || // a-z
      (b >= 0x30 && b <= 0x39) || // 0-9
      b === 0x2d || // -
      b === 0x2e || // .
      b === 0x5f || // _
      b === 0x7e // ~
    ) {
      out += String.fromCharCode(b);
    } else if (b === 0x2f) {
      out += encodeSlash ? "%2F" : "/";
    } else {
      out += "%" + b.toString(16).toUpperCase().padStart(2, "0");
    }
  }
  return out;
}

/** `YYYYMMDDTHHMMSSZ` (amzDate) and `YYYYMMDD` (dateStamp) from a Date. */
export function amzDates(date: Date): { amzDate: string; dateStamp: string } {
  const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return { amzDate, dateStamp: amzDate.slice(0, 8) };
}

/**
 * Build the canonical query string: each key/value AWS-uriEncoded, sorted by
 * encoded key (byte order), joined with `&`. `searchParams` values are already
 * decoded, so we re-encode them to the canonical form.
 */
function canonicalQueryString(params: URLSearchParams): string {
  const pairs: [string, string][] = [];
  for (const [k, v] of params) {
    pairs.push([uriEncode(k), uriEncode(v)]);
  }
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1));
  return pairs.map(([k, v]) => `${k}=${v}`).join("&");
}

/**
 * Build canonical headers + the signed-headers list. Names lowercased, values
 * trimmed with internal whitespace runs collapsed, sorted by name. Every header
 * passed in is signed (AWS requires at least `host` and all `x-amz-*`).
 */
function canonicalizeHeaders(headers: Record<string, string>): {
  canonicalHeaders: string;
  signedHeaders: string;
} {
  const entries = Object.entries(headers).map(
    ([k, v]) => [k.toLowerCase(), String(v).trim().replace(/\s+/g, " ")] as const,
  );
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const canonicalHeaders = entries.map(([k, v]) => `${k}:${v}\n`).join("");
  const signedHeaders = entries.map(([k]) => k).join(";");
  return { canonicalHeaders, signedHeaders };
}

function toBuffer(body: Buffer | Uint8Array | string): Buffer {
  if (typeof body === "string") return Buffer.from(body, "utf8");
  return Buffer.isBuffer(body) ? body : Buffer.from(body);
}

function setIfAbsent(headers: Record<string, string>, name: string, value: string): void {
  const exists = Object.keys(headers).some((k) => k.toLowerCase() === name.toLowerCase());
  if (!exists) headers[name] = value;
}
