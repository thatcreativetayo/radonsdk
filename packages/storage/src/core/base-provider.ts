import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { basename } from "node:path";
import { Readable } from "node:stream";
import { UnsupportedOperationError } from "../errors.js";
import { HttpClient } from "./http.js";
import type {
  MultipartUpload,
  MultipartUploadOptions,
  UploadResult,
  UploadedPart,
} from "./types.js";
import type { ProviderCapabilities, ProviderContext, StorageProvider } from "./provider.js";
import type { GetUrlOptions, ListOptions, ListResult, ObjectMetadata, Metadata, UploadBody, UploadInput } from "./types.js";

/**
 * Optional convenience base every built-in adapter extends. It is NOT part of
 * the public contract — an external provider can implement {@link StorageProvider}
 * directly — but it removes the repetitive parts: reading credentials from
 * options-then-env, resolving upload bodies (bytes/stream/path) to bytes,
 * inferring content types, building an {@link HttpClient}, and throwing the
 * correct typed error for operations a provider genuinely can't do (so nobody
 * is ever tempted to leave a bare `throw new Error("not implemented")`).
 */
export abstract class BaseProvider implements StorageProvider {
  abstract readonly name: string;
  abstract readonly capabilities: ProviderCapabilities;

  protected readonly mode: ProviderContext["mode"];
  protected readonly options: Record<string, unknown>;
  protected readonly fetchImpl: typeof fetch;
  protected readonly now: () => Date;

  constructor(protected readonly ctx: ProviderContext) {
    this.mode = ctx.mode;
    this.options = ctx.options;
    this.fetchImpl = ctx.fetch;
    this.now = ctx.now;
  }

  /** True when running against sandbox credentials/endpoints. */
  protected get isTest(): boolean {
    return this.mode === "test";
  }

  /**
   * Read a required credential from the provider options, then from the
   * `RADON_<SLUG>_<KEY>` env var. Throws a clear error listing both sources if
   * neither is set. Credentials are never persisted by Radon.
   */
  protected credential(key: string, envKey?: string): string {
    const fromOptions = this.options[key];
    if (typeof fromOptions === "string" && fromOptions) return fromOptions;
    const env = envKey ?? `RADON_${this.name.toUpperCase()}_${camelToScreamingSnake(key)}`;
    const fromEnv = process.env[env];
    if (fromEnv) return fromEnv;
    throw new UnsupportedOperationError(
      this.name,
      "authenticate",
      `Missing credential "${key}". Set it in the provider config or the ${env} environment variable.`,
    );
  }

  /** Optional credential — returns undefined instead of throwing when absent. */
  protected optionalCredential(key: string, envKey?: string): string | undefined {
    const fromOptions = this.options[key];
    if (typeof fromOptions === "string" && fromOptions) return fromOptions;
    const env = envKey ?? `RADON_${this.name.toUpperCase()}_${camelToScreamingSnake(key)}`;
    return process.env[env] || undefined;
  }

  /** A non-credential option value (string), from config or `RADON_<SLUG>_<KEY>`. */
  protected option(key: string, fallback?: string): string | undefined {
    return this.optionalCredential(key) ?? fallback;
  }

  /** Build an {@link HttpClient} bound to this provider's name and a base URL. */
  protected http(baseUrl: string, headers: Record<string, string> = {}): HttpClient {
    return new HttpClient(this.name, baseUrl, this.fetchImpl, headers);
  }

  // ── Every provider must implement these. ──────────────────────────────────
  abstract upload(input: UploadInput): Promise<UploadResult>;
  abstract delete(key: string): Promise<void>;
  abstract exists(key: string): Promise<boolean>;
  abstract getMetadata(key: string): Promise<ObjectMetadata>;
  abstract download(key: string): Promise<Buffer>;
  abstract getUrl(key: string, options?: GetUrlOptions): string | Promise<string>;
  abstract list(prefix?: string, options?: ListOptions): Promise<ListResult>;

  // ── Optional operations default to a typed "unsupported" throw. Adapters ──
  //    that DO support them override these (and set the capability flag true). ─
  createMultipartUpload(_key: string, _options?: MultipartUploadOptions): Promise<MultipartUpload> {
    throw new UnsupportedOperationError(this.name, "createMultipartUpload");
  }
  uploadPart(_upload: MultipartUpload, _partNumber: number, _body: UploadBody): Promise<UploadedPart> {
    throw new UnsupportedOperationError(this.name, "uploadPart");
  }
  completeMultipartUpload(_upload: MultipartUpload, _parts: UploadedPart[]): Promise<UploadResult> {
    throw new UnsupportedOperationError(this.name, "completeMultipartUpload");
  }
  abortMultipartUpload(_upload: MultipartUpload): Promise<void> {
    throw new UnsupportedOperationError(this.name, "abortMultipartUpload");
  }
  copy(_sourceKey: string, _destKey: string): Promise<UploadResult> {
    throw new UnsupportedOperationError(this.name, "copy");
  }

  /** Default escape hatch — adapters override to return their real native client. */
  native(): unknown {
    return { provider: this.name, http: this.http.bind(this) };
  }

  // ── shared helpers for adapters ────────────────────────────────────────────

  /** Merge caller metadata into a plain object (never undefined). */
  protected meta(metadata?: Metadata): Metadata {
    return { ...(metadata ?? {}) };
  }

  /**
   * Resolve an {@link UploadInput}'s `body`/`path` to a single in-memory
   * {@link Buffer}. Streams are drained; a `path` is read from disk; a string is
   * UTF-8 encoded. Providers that can stream large bodies should use
   * {@link openReadStream} instead of buffering.
   */
  protected async resolveBody(input: UploadInput): Promise<Buffer> {
    if (input.body !== undefined && input.path !== undefined) {
      throw new UnsupportedOperationError(
        this.name,
        "upload",
        "Provide EITHER `body` or `path`, not both.",
      );
    }
    if (input.path !== undefined) {
      const stream = createReadStream(input.path);
      return streamToBuffer(stream);
    }
    if (input.body === undefined) {
      throw new UnsupportedOperationError(
        this.name,
        "upload",
        "Nothing to upload — set `body` (bytes/stream/text) or `path`.",
      );
    }
    return bodyToBuffer(input.body);
  }

  /** Open a read stream for an upload's `path` (for streaming uploads). */
  protected openReadStream(path: string): Readable {
    return createReadStream(path);
  }

  /** File size of a local `path`, for setting Content-Length on streamed uploads. */
  protected async fileSize(path: string): Promise<number> {
    return (await stat(path)).size;
  }

  /**
   * Best-effort MIME type: explicit `contentType` wins, else inferred from the
   * key's (or path's) extension, else `application/octet-stream`.
   */
  protected inferContentType(input: UploadInput): string {
    if (input.contentType) return input.contentType;
    const name = input.path ? basename(input.path) : input.key;
    return contentTypeForName(name);
  }

  /** Strip leading slashes so keys are always bucket-relative. */
  protected normalizeKey(key: string): string {
    return key.replace(/^\/+/, "");
  }
}

/** Convert any accepted upload body to a Buffer (draining a stream if needed). */
export async function bodyToBuffer(body: UploadBody): Promise<Buffer> {
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (body instanceof Readable) return streamToBuffer(body);
  throw new TypeError("Unsupported upload body type.");
}

async function streamToBuffer(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    if (Buffer.isBuffer(chunk)) chunks.push(chunk);
    else if (typeof chunk === "string") chunks.push(Buffer.from(chunk, "utf8"));
    else chunks.push(Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks);
}

/** `apiKey` → `API_KEY`, `secretKey` → `SECRET_KEY`, `accountId` → `ACCOUNT_ID`. */
function camelToScreamingSnake(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[-\s]+/g, "_")
    .toUpperCase();
}

/**
 * A tiny extension → MIME map covering the common web/media/document types.
 * Deliberately not exhaustive — adapters and callers can always pass an explicit
 * `contentType`. Anything unknown falls back to `application/octet-stream`.
 */
const CONTENT_TYPES: Readonly<Record<string, string>> = {
  txt: "text/plain",
  csv: "text/csv",
  html: "text/html",
  htm: "text/html",
  css: "text/css",
  js: "text/javascript",
  mjs: "text/javascript",
  json: "application/json",
  xml: "application/xml",
  pdf: "application/pdf",
  zip: "application/zip",
  gz: "application/gzip",
  tar: "application/x-tar",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
};

/** MIME type for a filename by extension (default `application/octet-stream`). */
export function contentTypeForName(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot === -1) return "application/octet-stream";
  const ext = name.slice(dot + 1).toLowerCase();
  return CONTENT_TYPES[ext] ?? "application/octet-stream";
}
