import type { Readable } from "node:stream";

/**
 * The shared vocabulary every storage adapter speaks. These types are the
 * public contract: a caller writes against `UploadInput`/`UploadResult`,
 * `ObjectMetadata`, `ListResult`, … once and the exact same code drives S3,
 * Cloudflare R2, Supabase Storage, or the local filesystem. Anything a specific
 * provider needs beyond this goes in `metadata` or `providerOptions` — never as
 * a new top-level method on the public API.
 */

/** Arbitrary consumer-defined key/value data stored alongside an object. */
export type Metadata = Record<string, string>;

/**
 * Which credentials/endpoints an adapter targets. `test` is a hint most object
 * stores ignore (buckets are buckets); local and a few providers use it to pick
 * a sandbox root/endpoint. One flag flips every configured provider at once.
 */
export type Mode = "test" | "live";

/**
 * The bytes to store. An adapter accepts any of these interchangeably:
 *   - `Buffer` / `Uint8Array` — an in-memory blob.
 *   - `Readable`             — a Node stream (piped straight through where the
 *                              provider supports streaming uploads).
 *   - `string`               — treated as UTF-8 text.
 * To upload straight from a file on disk, set {@link UploadInput.path} instead
 * of `body` and the adapter reads it for you (stream where possible).
 */
export type UploadBody = Buffer | Uint8Array | Readable | string;

/**
 * A single upload. `key` is the destination object key (path within the
 * bucket/container); everything else is optional. Provide EITHER `body` (bytes/
 * stream/text) OR `path` (a local file to read) — exactly one.
 */
export interface UploadInput {
  /** Destination object key, e.g. "avatars/ada.png". Leading slashes are trimmed. */
  key: string;
  /** In-memory bytes, a stream, or UTF-8 text. Mutually exclusive with `path`. */
  body?: UploadBody;
  /** A local filesystem path to upload from. Mutually exclusive with `body`. */
  path?: string;
  /** MIME type, e.g. "image/png". Inferred from the key/path extension if omitted. */
  contentType?: string;
  /** Byte length, when known ahead of time (lets streaming uploads set Content-Length). */
  contentLength?: number;
  /** Cache-Control header stored with the object, e.g. "public, max-age=31536000". */
  cacheControl?: string;
  /** Content-Disposition, e.g. `attachment; filename="report.pdf"`. */
  contentDisposition?: string;
  /**
   * Canned access control. `private` (default) or `public-read`. Providers
   * without ACLs (bucket-level public/private) map this as closely as they can.
   */
  acl?: ObjectAcl;
  /** Arbitrary user metadata persisted with the object (x-amz-meta-* on S3, etc.). */
  metadata?: Metadata;
  /**
   * Escape hatch for provider-specific request fields with no home in the
   * normalized shape. Merged into the outgoing request by the adapter. Using
   * this ties that call to one provider — documented, but discouraged.
   */
  providerOptions?: Record<string, unknown>;
}

/** Canned object visibility. Providers map these to their nearest equivalent. */
export type ObjectAcl = "private" | "public-read";

/** The result of a successful {@link UploadInput} upload, normalized. */
export interface UploadResult {
  /** The stored object key. */
  key: string;
  /** Which provider stored it. */
  provider: string;
  /** Size in bytes, when the provider reports it. */
  size?: number;
  /** Entity tag (usually an MD5 or opaque hash) the provider assigned. */
  etag?: string;
  /** The stored content type. */
  contentType?: string;
  /** Object version id, for buckets with versioning enabled. */
  versionId?: string;
  /**
   * A public URL for the object when one is determinable without signing
   * (public bucket / CDN). Use `getUrl(key, { signed: true })` for private objects.
   */
  url?: string;
  /** User metadata echoed back. */
  metadata: Metadata;
  /** The untouched provider response, for fields Radon doesn't normalize. */
  raw: unknown;
}

/** Object metadata as returned by {@link StorageProvider.getMetadata}. */
export interface ObjectMetadata {
  key: string;
  /** Size in bytes. */
  size: number;
  contentType?: string;
  etag?: string;
  /** Last-modified time as reported by the provider. */
  lastModified?: Date;
  cacheControl?: string;
  contentDisposition?: string;
  versionId?: string;
  /** User metadata stored with the object. */
  metadata: Metadata;
  /** The untouched provider response. */
  raw: unknown;
}

/** Options for {@link StorageProvider.getUrl}. */
export interface GetUrlOptions {
  /**
   * When true, return a signed, time-limited URL that grants access to a private
   * object. When false/omitted, return a plain public URL (only useful for
   * public buckets/objects). Providers without public URLs always sign.
   */
  signed?: boolean;
  /** Signed-URL lifetime in seconds. Default 3600 (1 hour). Ignored for public URLs. */
  expiresIn?: number;
  /**
   * HTTP method the signed URL authorizes. `GET` (download, default) or `PUT`
   * (direct browser upload to that key). PUT requires `signed: true`.
   */
  method?: "GET" | "PUT";
  /**
   * Force a download with this filename (sets response-content-disposition on
   * the signed URL where supported). `true` uses the object's own name.
   */
  download?: boolean | string;
  /** Override the response Content-Type on the signed URL, where supported. */
  responseContentType?: string;
  /** Provider-specific escape hatch merged into URL generation. */
  providerOptions?: Record<string, unknown>;
}

/** Options for {@link StorageProvider.list}. */
export interface ListOptions {
  /**
   * Max objects to return in this page. Providers cap this (S3 at 1000); the
   * adapter forwards it and reports `hasMore`/`cursor` for the rest.
   */
  limit?: number;
  /** Opaque continuation token from a previous {@link ListResult.cursor}. */
  cursor?: string;
  /**
   * Group keys sharing a prefix up to this delimiter (usually "/") into
   * {@link ListResult.prefixes} instead of returning them as objects — i.e. a
   * "list folders, not files" view.
   */
  delimiter?: string;
}

/** One object in a {@link ListResult}. */
export interface ObjectSummary {
  key: string;
  size: number;
  etag?: string;
  lastModified?: Date;
}

/** A single page of {@link StorageProvider.list} results. */
export interface ListResult {
  /** The objects in this page. */
  objects: ObjectSummary[];
  /**
   * Common prefixes ("folders") when a `delimiter` was supplied — keys grouped
   * up to the delimiter, with the shared prefix returned here instead.
   */
  prefixes: string[];
  /** Continuation token for the next page; pass it back as `options.cursor`. Undefined when done. */
  cursor?: string;
  /** True when more objects exist beyond this page. */
  hasMore: boolean;
}

// ─── Resumable / multipart upload (Pro feature) ───────────────────────────────

/**
 * A handle to an in-progress multipart/resumable upload. Opaque to callers —
 * pass it back to `uploadPart`/`completeMultipartUpload`/`abortMultipartUpload`.
 * The provider stores whatever it needs (upload id, key, part list) here.
 */
export interface MultipartUpload {
  /** The object key being assembled. */
  key: string;
  /** The provider's upload id for this session. */
  uploadId: string;
  /** Which provider owns this session. */
  provider: string;
  /** Provider-specific state carried between calls. */
  raw?: unknown;
}

/** A part uploaded via {@link StorageProvider.uploadPart}. Collected for completion. */
export interface UploadedPart {
  /** 1-based part number. Parts are ordered by this at completion. */
  partNumber: number;
  /** The part's entity tag, returned by the provider and required to complete. */
  etag: string;
  /** Size of this part in bytes. */
  size?: number;
}

/** Options accepted when starting a multipart upload. */
export interface MultipartUploadOptions {
  contentType?: string;
  cacheControl?: string;
  contentDisposition?: string;
  acl?: ObjectAcl;
  metadata?: Metadata;
  providerOptions?: Record<string, unknown>;
}
