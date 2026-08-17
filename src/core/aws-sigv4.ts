import { createHash, createHmac } from "node:crypto";

/**
 * Minimal AWS Signature Version 4 signer, implemented with `node:crypto` so the
 * SES and Pinpoint adapters can talk to AWS over plain `fetch` with ZERO extra
 * dependencies — no `@aws-sdk/*`. SigV4 is a symmetric HMAC-SHA256 scheme, so
 * this is a faithful, self-contained implementation rather than a reinvented
 * asymmetric one.
 *
 * Reference: https://docs.aws.amazon.com/general/latest/gr/sigv4-signed-request-examples.html
 *
 * Usage: build the request (method, url, body, base headers), call {@link signV4}
 * with the region/service/credentials and a clock, then send the returned
 * headers (which include `Authorization`, `X-Amz-Date`, and the payload hash).
 */

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  /** For temporary credentials (STS / assumed roles). */
  sessionToken?: string;
}

export interface SignV4Input {
  method: string;
  /** Full request URL (scheme + host + path + optional query). */
  url: string;
  region: string;
  /** AWS service name, e.g. "ses" or "mobiletargeting" (Pinpoint). */
  service: string;
  credentials: AwsCredentials;
  /** Request body exactly as it will be sent (string). Empty string if none. */
  body?: string;
  /** Base headers to include and sign (e.g. Content-Type). Host/date are added. */
  headers?: Record<string, string>;
  /** Signing time. Inject for deterministic tests; defaults to `new Date()`. */
  date?: Date;
}

/**
 * Sign a request and return the complete header set to send (the caller's base
 * headers plus `Host`, `X-Amz-Date`, `X-Amz-Content-Sha256`, an optional
 * `X-Amz-Security-Token`, and the `Authorization` header).
 */
export function signV4(input: SignV4Input): Record<string, string> {
  const url = new URL(input.url);
  const method = input.method.toUpperCase();
  const body = input.body ?? "";
  const date = input.date ?? new Date();

  const amzDate = toAmzDate(date); // 20260817T000000Z
  const dateStamp = amzDate.slice(0, 8); // 20260817
  const payloadHash = sha256Hex(body);

  // Assemble the headers we will sign. Header names are lowercased and sorted.
  const headers: Record<string, string> = {
    host: url.host,
    "x-amz-date": amzDate,
    "x-amz-content-sha256": payloadHash,
  };
  for (const [k, v] of Object.entries(input.headers ?? {})) {
    headers[k.toLowerCase()] = v;
  }
  if (input.credentials.sessionToken) {
    headers["x-amz-security-token"] = input.credentials.sessionToken;
  }

  const sortedHeaderNames = Object.keys(headers).sort();
  const canonicalHeaders =
    sortedHeaderNames.map((name) => `${name}:${headers[name]!.trim()}`).join("\n") + "\n";
  const signedHeaders = sortedHeaderNames.join(";");

  const canonicalRequest = [
    method,
    canonicalUri(url.pathname),
    canonicalQuery(url.searchParams),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const scope = `${dateStamp}/${input.region}/${input.service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const signingKey = deriveSigningKey(
    input.credentials.secretAccessKey,
    dateStamp,
    input.region,
    input.service,
  );
  const signature = hmac(signingKey, stringToSign).toString("hex");

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${scope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  // Return the wire headers (preserve the caller's original casing for base
  // headers; add the AWS ones with conventional casing).
  const out: Record<string, string> = { ...(input.headers ?? {}) };
  out["Host"] = url.host;
  out["X-Amz-Date"] = amzDate;
  out["X-Amz-Content-Sha256"] = payloadHash;
  if (input.credentials.sessionToken) out["X-Amz-Security-Token"] = input.credentials.sessionToken;
  out["Authorization"] = authorization;
  return out;
}

/** `YYYYMMDDTHHMMSSZ` in UTC. */
function toAmzDate(date: Date): string {
  return date.toISOString().replace(/[:-]|\.\d{3}/g, "");
}

function sha256Hex(data: string): string {
  return createHash("sha256").update(data, "utf8").digest("hex");
}

function hmac(key: string | Buffer, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function deriveSigningKey(
  secretKey: string,
  dateStamp: string,
  region: string,
  service: string,
): Buffer {
  const kDate = hmac(`AWS4${secretKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  return hmac(kService, "aws4_request");
}

// Exported for known-answer testing against AWS's documented SigV4 vectors.
export { deriveSigningKey as _deriveSigningKey };

/** Encode a URI path per SigV4 rules (each segment encoded, slashes preserved). */
function canonicalUri(pathname: string): string {
  if (!pathname || pathname === "/") return "/";
  return pathname
    .split("/")
    .map((segment) => encodeRfc3986(decodeURIComponent(segment)))
    .join("/");
}

/** Canonical query string: params sorted by key, each key/value RFC-3986 encoded. */
function canonicalQuery(params: URLSearchParams): string {
  const entries: Array<[string, string]> = [];
  for (const [k, v] of params) entries.push([k, v]);
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1));
  return entries.map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`).join("&");
}

/**
 * RFC 3986 percent-encoding as AWS requires — `encodeURIComponent` plus the four
 * characters it leaves unescaped (`!*'()`), which AWS wants encoded.
 */
function encodeRfc3986(str: string): string {
  return encodeURIComponent(str).replace(
    /[!*'()]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}
