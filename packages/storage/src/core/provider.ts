import type { Mode } from "./types.js";
import type {
  GetUrlOptions,
  ListOptions,
  ListResult,
  MultipartUpload,
  MultipartUploadOptions,
  ObjectMetadata,
  UploadBody,
  UploadInput,
  UploadResult,
  UploadedPart,
} from "./types.js";

/**
 * What a provider can and can't do. Every adapter declares this statically so
 * callers (and the SDK facade) can introspect before calling — and so the "no
 * silent stubs" rule is enforceable: if `capabilities.signedUrls` is false,
 * `getUrl(key, { signed: true })` throws a typed `UnsupportedOperationError`,
 * never a bare `throw new Error("not implemented")`.
 */
export interface ProviderCapabilities {
  /** Can store objects. True for every provider (it's the reason they exist). */
  upload: boolean;
  /** Can delete objects by key. */
  delete: boolean;
  /** Can produce a plain public URL (object/bucket is or can be public). */
  publicUrls: boolean;
  /** Can produce a signed, time-limited URL for a private object. */
  signedUrls: boolean;
  /** Can presign a `PUT` URL for direct browser-to-provider upload. */
  presignedUpload: boolean;
  /** Can list objects by prefix, with pagination. */
  list: boolean;
  /** Can report per-object metadata (size, content type, timestamps). */
  metadata: boolean;
  /** Supports resumable/chunked (multipart) uploads for large files. */
  multipart: boolean;
  /** Can copy an object server-side without re-uploading its bytes. */
  copy: boolean;
}

/**
 * Everything the registry hands an adapter at construction time. Adapters read
 * their credentials from `options` first, then fall back to `RADON_<SLUG>_*`
 * env vars — Radon never stores or manages provider secrets itself (same
 * philosophy as `@radonsdk/auth`). `mode` decides sandbox vs live endpoints
 * where a provider distinguishes them; `fetch`/`now` are injectable for testing.
 */
export interface ProviderContext {
  mode: Mode;
  /** Provider-specific options from the app's `providers` config block. */
  options: Record<string, unknown>;
  /** Fetch implementation (defaults to global fetch). */
  fetch: typeof fetch;
  /** Clock, injectable for deterministic tests (and for SigV4 timestamps). */
  now: () => Date;
}

/** The shape of an adapter class the registry can construct. */
export interface ProviderConstructor {
  new (context: ProviderContext): StorageProvider;
}

/**
 * THE interface. Every built-in adapter — and any bring-your-own provider —
 * implements exactly this. Provider-specific quirks (auth schemes, virtual-
 * hosted vs path-style URLs, XML vs JSON responses, native SDK oddities) are
 * absorbed inside the adapter; they never leak onto the public API.
 *
 * Required everywhere: `upload`, `delete`, `getUrl`, `exists`, `getMetadata`,
 * `list`, and the `name` / `capabilities` descriptors. The multipart methods
 * are optional because resumable upload is genuinely universal only for some
 * providers — an adapter that can't do them omits them, and the SDK facade
 * raises a clear `UnsupportedOperationError` naming the provider and operation.
 */
export interface StorageProvider {
  /** Stable slug, e.g. "s3", "r2", "supabase". Matches the config key. */
  readonly name: string;
  /** Static capability descriptor (see {@link ProviderCapabilities}). */
  readonly capabilities: ProviderCapabilities;

  /** Optional one-time async setup (validate creds, open a connection, mkdir). */
  init?(): Promise<void>;

  // ── core object operations ────────────────────────────────────────────────
  /** Store an object. Accepts bytes/stream/text via `body`, or a local `path`. */
  upload(input: UploadInput): Promise<UploadResult>;
  /** Delete an object by key. A no-op (not an error) if the key doesn't exist. */
  delete(key: string): Promise<void>;
  /** True if an object exists at `key`. */
  exists(key: string): Promise<boolean>;
  /** Fetch an object's metadata. Throws {@link ObjectNotFoundError} if absent. */
  getMetadata(key: string): Promise<ObjectMetadata>;
  /** Download an object's bytes into memory. Throws {@link ObjectNotFoundError} if absent. */
  download(key: string): Promise<Buffer>;
  /**
   * Build a URL for `key`. With `{ signed: true }` returns a time-limited signed
   * URL for a private object (or a presigned `PUT` for direct upload); otherwise
   * a plain public URL. May be sync (pure signing) or async (providers that mint
   * URLs via an API call) — hence the union return type.
   */
  getUrl(key: string, options?: GetUrlOptions): string | Promise<string>;
  /** List objects under `prefix`, paginated. */
  list(prefix?: string, options?: ListOptions): Promise<ListResult>;

  // ── multipart / resumable (optional — see `capabilities.multipart`) ─────────
  /** Begin a multipart upload; returns a handle to feed the other multipart calls. */
  createMultipartUpload?(
    key: string,
    options?: MultipartUploadOptions,
  ): Promise<MultipartUpload>;
  /** Upload one part (1-based `partNumber`). Return value is collected for completion. */
  uploadPart?(
    upload: MultipartUpload,
    partNumber: number,
    body: UploadBody,
  ): Promise<UploadedPart>;
  /** Finish a multipart upload, assembling the parts into the final object. */
  completeMultipartUpload?(
    upload: MultipartUpload,
    parts: UploadedPart[],
  ): Promise<UploadResult>;
  /** Abort a multipart upload, discarding any uploaded parts. */
  abortMultipartUpload?(upload: MultipartUpload): Promise<void>;

  // ── optional extras ─────────────────────────────────────────────────────
  /** Copy an object server-side (no byte round-trip). See `capabilities.copy`. */
  copy?(sourceKey: string, destKey: string): Promise<UploadResult>;

  /**
   * Escape hatch to the provider's underlying client. Radon is zero-dependency
   * and hand-rolls each provider's wire protocol, so `native()` returns the
   * adapter's own low-level machinery — its {@link import("./http.js").HttpClient},
   * request signer, and resolved endpoint/bucket config — for anything the
   * unified API doesn't cover. The exact shape is per-provider and typed by each
   * adapter's own `NativeClient` export; here it is `unknown` on the contract.
   */
  native(): unknown;
}
