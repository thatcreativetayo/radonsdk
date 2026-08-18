import { BaseProvider, bodyToBuffer } from "./base-provider.js";
import { ObjectNotFoundError, ProviderApiError, UnsupportedOperationError } from "../errors.js";
import { sha256Hex } from "./signature.js";
import { SigV4Signer, uriEncode, UNSIGNED_PAYLOAD } from "./sigv4.js";
import { encodeXmlEntities, xmlBlocks, xmlText } from "./xml.js";
import type { HttpClient } from "./http.js";
import type { ProviderCapabilities } from "./provider.js";
import type {
  GetUrlOptions,
  ListOptions,
  ListResult,
  Metadata,
  MultipartUpload,
  MultipartUploadOptions,
  ObjectMetadata,
  ObjectSummary,
  UploadBody,
  UploadInput,
  UploadResult,
  UploadedPart,
} from "./types.js";

/** The fully-resolved connection settings for one S3-compatible bucket. */
export interface S3Settings {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  region: string;
  bucket: string;
  /**
   * The object base URL — the prefix to which `/<encoded-key>` is appended. For
   * virtual-hosted style this includes the bucket in the host
   * (`https://bkt.s3.us-east-1.amazonaws.com`); for path style it includes the
   * bucket in the path (`https://s3.us-east-1.amazonaws.com/bkt`). No trailing slash.
   */
  baseUrl: string;
  /** Base for public object URLs. Defaults to `baseUrl`. */
  publicUrl: string;
}

/** What a concrete S3-family adapter must resolve from its options/env. */
export interface S3EndpointResolution {
  /** Object base URL (see {@link S3Settings.baseUrl}). No trailing slash. */
  baseUrl: string;
  /** The region used for SigV4 signing. */
  region: string;
  /** Public URL base, if the provider has a distinct CDN/public host. */
  publicUrl?: string;
}

/**
 * Shared implementation for every S3-compatible object store — Amazon S3,
 * Cloudflare R2, Backblaze B2, Wasabi, MinIO, DigitalOcean Spaces, Linode,
 * Vultr, IBM COS, Oracle, Scaleway, Alibaba OSS, Ceph, Storj, Filebase, Tigris.
 * They speak the same wire protocol (SigV4-signed REST + XML); they differ only
 * in host, region conventions, and virtual-hosted vs path-style addressing.
 *
 * A concrete adapter therefore reduces to: set `name`, `defaultRegion`, and
 * implement {@link endpointFor} (return the base URL, region, and public URL
 * from the resolved options). Everything else — signing, upload/download,
 * presigned URLs, listing with pagination, multipart/resumable upload, copy — is
 * inherited unchanged.
 *
 * Credentials resolve, like every Radon adapter, from provider options then
 * `RADON_<SLUG>_*` env vars: `ACCESS_KEY_ID`, `SECRET_ACCESS_KEY`, `BUCKET`,
 * `REGION`, optional `ENDPOINT`, `SESSION_TOKEN`, `PUBLIC_URL`.
 */
export abstract class S3CompatibleProvider extends BaseProvider {
  abstract override readonly name: string;
  /** Region assumed when neither options nor env supply one (e.g. "us-east-1", "auto"). */
  protected abstract readonly defaultRegion: string;

  readonly capabilities: ProviderCapabilities = {
    upload: true,
    delete: true,
    publicUrls: true,
    signedUrls: true,
    presignedUpload: true,
    list: true,
    metadata: true,
    multipart: true,
    copy: true,
  };

  private _settings?: S3Settings;
  private _signer?: SigV4Signer;

  /**
   * Resolve the object base URL, signing region, and public URL for this
   * provider from its options/env. Called once, lazily. `customEndpoint` is the
   * provider's `endpoint` option/env when the user overrode it.
   */
  protected abstract endpointFor(ctx: {
    region: string;
    bucket: string;
    customEndpoint?: string;
  }): S3EndpointResolution;

  /** Lazily resolve and cache connection settings. */
  protected settings(): S3Settings {
    if (this._settings) return this._settings;
    const accessKeyId = this.credential("accessKeyId");
    const secretAccessKey = this.credential("secretAccessKey");
    const sessionToken = this.optionalCredential("sessionToken");
    const bucket = this.credential("bucket");
    const region = this.option("region") ?? this.defaultRegion;
    const customEndpoint = this.optionalCredential("endpoint");
    const resolved = this.endpointFor({ region, bucket, customEndpoint });
    const baseUrl = resolved.baseUrl.replace(/\/+$/, "");
    this._settings = {
      accessKeyId,
      secretAccessKey,
      sessionToken,
      region: resolved.region,
      bucket,
      baseUrl,
      publicUrl: (this.optionalCredential("publicUrl") ?? resolved.publicUrl ?? baseUrl).replace(/\/+$/, ""),
    };
    return this._settings;
  }

  /** The SigV4 signer bound to this bucket's region/credentials. */
  protected signer(): SigV4Signer {
    if (this._signer) return this._signer;
    const s = this.settings();
    this._signer = new SigV4Signer({
      region: s.region,
      service: "s3",
      credentials: {
        accessKeyId: s.accessKeyId,
        secretAccessKey: s.secretAccessKey,
        sessionToken: s.sessionToken,
      },
      now: this.now,
    });
    return this._signer;
  }

  /** Full URL for an object key (key AWS-encoded, slashes preserved). */
  protected objectUrl(key: string): string {
    return `${this.settings().baseUrl}/${uriEncode(this.normalizeKey(key), false)}`;
  }

  /** A bare HttpClient (auth is applied per-request via signed headers). */
  private get client(): HttpClient {
    return this.http("");
  }

  // ─── core operations ──────────────────────────────────────────────────────

  async upload(input: UploadInput): Promise<UploadResult> {
    const key = this.normalizeKey(input.key);
    const body = await this.resolveBody(input);
    const contentType = this.inferContentType(input);
    const headers = this.objectWriteHeaders(input, contentType);
    headers["content-length"] = String(body.length);

    const url = this.objectUrl(key);
    const { headers: signed } = this.signer().sign({
      method: "PUT",
      url,
      headers,
      payloadHash: sha256Hex(body),
    });

    const res = await this.client.send(url, { method: "PUT", headers: signed, body });
    return {
      key,
      provider: this.name,
      size: body.length,
      etag: cleanEtag(res.headers.get("etag")),
      contentType,
      versionId: res.headers.get("x-amz-version-id") ?? undefined,
      url: input.acl === "public-read" ? this.publicObjectUrl(key) : undefined,
      metadata: this.meta(input.metadata),
      raw: { status: res.status, headers: headerObject(res.headers) },
    };
  }

  async delete(key: string): Promise<void> {
    const k = this.normalizeKey(key);
    const url = this.objectUrl(k);
    const { headers } = this.signer().sign({ method: "DELETE", url, payloadHash: sha256Hex("") });
    // S3 returns 204 whether or not the key existed — delete is idempotent.
    await this.client.send(url, { method: "DELETE", headers });
  }

  async exists(key: string): Promise<boolean> {
    const url = this.objectUrl(key);
    const { headers } = this.signer().sign({ method: "HEAD", url, payloadHash: sha256Hex("") });
    const res = await this.client.raw(url, { method: "HEAD", headers });
    if (res.status === 404 || res.status === 403) return false;
    if (!res.ok) await this.client.throwForStatus(res);
    return true;
  }

  async getMetadata(key: string): Promise<ObjectMetadata> {
    const k = this.normalizeKey(key);
    const url = this.objectUrl(k);
    const { headers } = this.signer().sign({ method: "HEAD", url, payloadHash: sha256Hex("") });
    const res = await this.client.raw(url, { method: "HEAD", headers });
    if (res.status === 404) throw new ObjectNotFoundError(this.name, k);
    if (!res.ok) await this.client.throwForStatus(res);

    const lastModified = res.headers.get("last-modified");
    return {
      key: k,
      size: Number(res.headers.get("content-length") ?? 0),
      contentType: res.headers.get("content-type") ?? undefined,
      etag: cleanEtag(res.headers.get("etag")),
      lastModified: lastModified ? new Date(lastModified) : undefined,
      cacheControl: res.headers.get("cache-control") ?? undefined,
      contentDisposition: res.headers.get("content-disposition") ?? undefined,
      versionId: res.headers.get("x-amz-version-id") ?? undefined,
      metadata: userMetadataFromHeaders(res.headers),
      raw: headerObject(res.headers),
    };
  }

  async download(key: string): Promise<Buffer> {
    const k = this.normalizeKey(key);
    const url = this.objectUrl(k);
    const { headers } = this.signer().sign({ method: "GET", url, payloadHash: sha256Hex("") });
    const res = await this.client.raw(url, { method: "GET", headers });
    if (res.status === 404) throw new ObjectNotFoundError(this.name, k);
    if (!res.ok) await this.client.throwForStatus(res);
    return Buffer.from(await res.arrayBuffer());
  }

  getUrl(key: string, options: GetUrlOptions = {}): string {
    const k = this.normalizeKey(key);
    const method = options.method ?? "GET";
    if (!options.signed && method === "GET") {
      return this.publicObjectUrl(k);
    }
    // Signed URL (GET download or PUT upload), query-string SigV4.
    const query: Record<string, string> = {};
    if (options.responseContentType) query["response-content-type"] = options.responseContentType;
    if (options.download) {
      const filename = typeof options.download === "string" ? options.download : basenameOf(k);
      query["response-content-disposition"] = `attachment; filename="${filename}"`;
    }
    return this.signer().presign({
      method,
      url: this.objectUrl(k),
      expiresIn: options.expiresIn ?? 3600,
      query,
    });
  }

  async list(prefix?: string, options: ListOptions = {}): Promise<ListResult> {
    const s = this.settings();
    const query: Record<string, string | number | undefined> = {
      "list-type": "2",
      prefix: prefix ? this.normalizeKey(prefix) : undefined,
      "max-keys": options.limit,
      "continuation-token": options.cursor,
      delimiter: options.delimiter,
    };
    const url = this.client.buildUrl(`${s.baseUrl}/`, query);
    const { headers } = this.signer().sign({ method: "GET", url, payloadHash: sha256Hex("") });
    const xml = await this.client.text(url, { method: "GET", headers });

    const objects: ObjectSummary[] = xmlBlocks(xml, "Contents").map((block) => {
      const modified = xmlText(block, "LastModified");
      return {
        key: xmlText(block, "Key") ?? "",
        size: Number(xmlText(block, "Size") ?? 0),
        etag: cleanEtag(xmlText(block, "ETag")),
        lastModified: modified ? new Date(modified) : undefined,
      };
    });
    const prefixes = xmlBlocks(xml, "CommonPrefixes")
      .map((block) => xmlText(block, "Prefix"))
      .filter((p): p is string => Boolean(p));
    const truncated = xmlText(xml, "IsTruncated") === "true";
    const cursor = xmlText(xml, "NextContinuationToken");

    return { objects, prefixes, cursor: truncated ? cursor : undefined, hasMore: truncated };
  }

  override async copy(sourceKey: string, destKey: string): Promise<UploadResult> {
    const s = this.settings();
    const src = this.normalizeKey(sourceKey);
    const dest = this.normalizeKey(destKey);
    const url = this.objectUrl(dest);
    // x-amz-copy-source is /<bucket>/<encoded-source-key>.
    const copySource = `/${s.bucket}/${uriEncode(src, false)}`;
    const { headers } = this.signer().sign({
      method: "PUT",
      url,
      headers: { "x-amz-copy-source": copySource },
      payloadHash: sha256Hex(""),
    });
    const xml = await this.client.text(url, { method: "PUT", headers });
    return {
      key: dest,
      provider: this.name,
      etag: cleanEtag(xmlText(xml, "ETag")),
      metadata: {},
      raw: xml,
    };
  }

  // ─── multipart / resumable ──────────────────────────────────────────────

  override async createMultipartUpload(
    key: string,
    options: MultipartUploadOptions = {},
  ): Promise<MultipartUpload> {
    const k = this.normalizeKey(key);
    const contentType = options.contentType ?? this.inferContentType({ key: k });
    const headers = this.objectWriteHeaders(
      { acl: options.acl, cacheControl: options.cacheControl, contentDisposition: options.contentDisposition, metadata: options.metadata },
      contentType,
    );
    const url = `${this.objectUrl(k)}?uploads`;
    const { headers: signed } = this.signer().sign({ method: "POST", url, headers, payloadHash: sha256Hex("") });
    const xml = await this.client.text(url, { method: "POST", headers: signed });
    const uploadId = xmlText(xml, "UploadId");
    if (!uploadId) {
      throw new ProviderApiError(this.name, "Multipart upload did not return an UploadId.", { raw: xml });
    }
    return { key: k, uploadId, provider: this.name };
  }

  override async uploadPart(
    upload: MultipartUpload,
    partNumber: number,
    body: UploadBody,
  ): Promise<UploadedPart> {
    const buf = await bodyToBuffer(body);
    const url = this.client.buildUrl(this.objectUrl(upload.key), {
      partNumber,
      uploadId: upload.uploadId,
    });
    const { headers } = this.signer().sign({
      method: "PUT",
      url,
      headers: { "content-length": String(buf.length) },
      payloadHash: sha256Hex(buf),
    });
    const res = await this.client.send(url, { method: "PUT", headers, body: buf });
    const etag = cleanEtag(res.headers.get("etag"));
    if (!etag) {
      throw new ProviderApiError(this.name, `Part ${partNumber} did not return an ETag.`);
    }
    return { partNumber, etag, size: buf.length };
  }

  override async completeMultipartUpload(
    upload: MultipartUpload,
    parts: UploadedPart[],
  ): Promise<UploadResult> {
    const ordered = [...parts].sort((a, b) => a.partNumber - b.partNumber);
    const xmlBody =
      `<CompleteMultipartUpload>` +
      ordered
        .map(
          (p) =>
            `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${encodeXmlEntities(quoteEtag(p.etag))}</ETag></Part>`,
        )
        .join("") +
      `</CompleteMultipartUpload>`;
    const url = this.client.buildUrl(this.objectUrl(upload.key), { uploadId: upload.uploadId });
    const { headers } = this.signer().sign({
      method: "POST",
      url,
      headers: { "content-type": "application/xml" },
      body: xmlBody,
      payloadHash: sha256Hex(xmlBody),
    });
    const xml = await this.client.text(url, { method: "POST", headers, body: xmlBody });
    // S3 can return a 200 with an <Error> body for a failed completion.
    if (xml.includes("<Error>")) {
      throw new ProviderApiError(this.name, xmlText(xml, "Message") ?? "Multipart completion failed.", { raw: xml });
    }
    return {
      key: upload.key,
      provider: this.name,
      etag: cleanEtag(xmlText(xml, "ETag")),
      url: undefined,
      metadata: {},
      raw: xml,
    };
  }

  override async abortMultipartUpload(upload: MultipartUpload): Promise<void> {
    const url = this.client.buildUrl(this.objectUrl(upload.key), { uploadId: upload.uploadId });
    const { headers } = this.signer().sign({ method: "DELETE", url, payloadHash: sha256Hex("") });
    await this.client.send(url, { method: "DELETE", headers });
  }

  // ─── escape hatch ─────────────────────────────────────────────────────────

  /**
   * The provider's native machinery: the resolved {@link S3Settings}, the
   * {@link SigV4Signer}, and helpers to sign/presign arbitrary requests and mint
   * object URLs — everything you need to call the S3 API directly for anything
   * the unified surface doesn't cover, staying zero-dependency.
   */
  override native(): S3NativeClient {
    return {
      provider: this.name,
      settings: this.settings(),
      signer: this.signer(),
      http: this.http(""),
      objectUrl: (key: string) => this.objectUrl(key),
    };
  }

  // ─── helpers ──────────────────────────────────────────────────────────────

  /** Public URL for a key (from the configured/derived public base). */
  protected publicObjectUrl(key: string): string {
    return `${this.settings().publicUrl}/${uriEncode(this.normalizeKey(key), false)}`;
  }

  /** Build the write headers common to PUT-object and create-multipart. */
  private objectWriteHeaders(
    input: Pick<UploadInput, "contentType" | "cacheControl" | "contentDisposition" | "acl" | "metadata">,
    contentType: string,
  ): Record<string, string> {
    const headers: Record<string, string> = { "content-type": contentType };
    if (input.cacheControl) headers["cache-control"] = input.cacheControl;
    if (input.contentDisposition) headers["content-disposition"] = input.contentDisposition;
    if (input.acl) headers["x-amz-acl"] = input.acl;
    for (const [k, v] of Object.entries(input.metadata ?? {})) {
      headers[`x-amz-meta-${k.toLowerCase()}`] = v;
    }
    return headers;
  }

  /** Marks UNSIGNED_PAYLOAD available to subclasses that stream. */
  protected get unsignedPayload(): string {
    return UNSIGNED_PAYLOAD;
  }

  /** Guard for subclasses that turn off a capability (e.g. no public URLs). */
  protected assertCapable(op: keyof ProviderCapabilities, hint?: string): void {
    if (!this.capabilities[op]) throw new UnsupportedOperationError(this.name, op, hint);
  }
}

/** The shape {@link S3CompatibleProvider.native} returns. */
export interface S3NativeClient {
  provider: string;
  settings: S3Settings;
  signer: SigV4Signer;
  http: HttpClient;
  objectUrl: (key: string) => string;
}

/** Strip the surrounding quotes S3 puts around ETags; undefined stays undefined. */
function cleanEtag(etag: string | null | undefined): string | undefined {
  if (!etag) return undefined;
  return etag.replace(/^"|"$/g, "");
}

/** Ensure an ETag is quoted for the CompleteMultipartUpload body. */
function quoteEtag(etag: string): string {
  return etag.startsWith('"') ? etag : `"${etag}"`;
}

/** Collect `x-amz-meta-*` response headers into a user metadata object. */
function userMetadataFromHeaders(headers: Headers): Metadata {
  const out: Metadata = {};
  headers.forEach((value, key) => {
    if (key.toLowerCase().startsWith("x-amz-meta-")) {
      out[key.slice("x-amz-meta-".length)] = value;
    }
  });
  return out;
}

/** Flatten a Headers object to a plain record for `raw`. */
function headerObject(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => (out[key] = value));
  return out;
}

function basenameOf(key: string): string {
  const idx = key.lastIndexOf("/");
  return idx === -1 ? key : key.slice(idx + 1);
}
