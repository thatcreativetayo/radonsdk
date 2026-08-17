import { BaseProvider } from "../src/core/base-provider.js";
import { ObjectNotFoundError } from "../src/errors.js";
import type { ProviderCapabilities, ProviderContext } from "../src/core/provider.js";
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
} from "../src/core/types.js";
import { bodyToBuffer } from "../src/core/base-provider.js";

/**
 * A fully-working in-memory provider used across the core tests. It also serves
 * as the reference implementation of a bring-your-own provider: it implements
 * the exact public `StorageProvider` contract via `BaseProvider`, including the
 * optional multipart methods — no external API involved.
 */
export class FakeProvider extends BaseProvider {
  readonly name = "fake";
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

  /** The in-memory object store: key → bytes + content type. */
  readonly store = new Map<string, { body: Buffer; contentType: string; metadata: Record<string, string> }>();
  /** In-progress multipart sessions: uploadId → ordered part buffers. */
  private readonly multipart = new Map<string, Map<number, Buffer>>();
  private counter = 0;

  /** Simulate a failure on the next N operations (for failover tests). */
  failNext = 0;

  override async upload(input: UploadInput): Promise<UploadResult> {
    this.maybeFail();
    const key = this.normalizeKey(input.key);
    const body = await this.resolveBody(input);
    const contentType = this.inferContentType(input);
    this.store.set(key, { body, contentType, metadata: this.meta(input.metadata) as Record<string, string> });
    return {
      key,
      provider: this.name,
      size: body.length,
      contentType,
      url: `https://fake.local/${key}`,
      metadata: this.meta(input.metadata),
      raw: { simulated: true },
    };
  }

  override async delete(key: string): Promise<void> {
    this.store.delete(this.normalizeKey(key));
  }

  override async exists(key: string): Promise<boolean> {
    return this.store.has(this.normalizeKey(key));
  }

  override async getMetadata(key: string): Promise<ObjectMetadata> {
    const k = this.normalizeKey(key);
    const obj = this.store.get(k);
    if (!obj) throw new ObjectNotFoundError(this.name, k);
    return {
      key: k,
      size: obj.body.length,
      contentType: obj.contentType,
      lastModified: this.now(),
      metadata: obj.metadata,
      raw: { simulated: true },
    };
  }

  override async download(key: string): Promise<Buffer> {
    const k = this.normalizeKey(key);
    const obj = this.store.get(k);
    if (!obj) throw new ObjectNotFoundError(this.name, k);
    return obj.body;
  }

  override getUrl(key: string, options: GetUrlOptions = {}): string {
    const k = this.normalizeKey(key);
    if (options.signed) return `https://fake.local/${k}?sig=deadbeef&expires=${options.expiresIn ?? 3600}`;
    return `https://fake.local/${k}`;
  }

  override async list(prefix?: string, options: ListOptions = {}): Promise<ListResult> {
    const p = prefix ? this.normalizeKey(prefix) : "";
    const keys = [...this.store.keys()].filter((k) => k.startsWith(p)).sort();
    const start = options.cursor ? Number(options.cursor) : 0;
    const limit = options.limit ?? 1000;
    const page = keys.slice(start, start + limit);
    const hasMore = start + limit < keys.length;
    return {
      objects: page.map((key) => ({ key, size: this.store.get(key)!.body.length })),
      prefixes: [],
      cursor: hasMore ? String(start + limit) : undefined,
      hasMore,
    };
  }

  override async createMultipartUpload(
    key: string,
    _options?: MultipartUploadOptions,
  ): Promise<MultipartUpload> {
    const uploadId = `mp_${++this.counter}`;
    this.multipart.set(uploadId, new Map());
    return { key: this.normalizeKey(key), uploadId, provider: this.name };
  }

  override async uploadPart(
    upload: MultipartUpload,
    partNumber: number,
    body: UploadBody,
  ): Promise<UploadedPart> {
    const parts = this.multipart.get(upload.uploadId);
    if (!parts) throw new Error(`No such multipart upload ${upload.uploadId}`);
    const buf = await bodyToBuffer(body);
    parts.set(partNumber, buf);
    return { partNumber, etag: `etag-${partNumber}`, size: buf.length };
  }

  override async completeMultipartUpload(
    upload: MultipartUpload,
    parts: UploadedPart[],
  ): Promise<UploadResult> {
    const stored = this.multipart.get(upload.uploadId);
    if (!stored) throw new Error(`No such multipart upload ${upload.uploadId}`);
    const body = Buffer.concat(
      [...parts].sort((a, b) => a.partNumber - b.partNumber).map((p) => stored.get(p.partNumber)!),
    );
    this.store.set(upload.key, { body, contentType: "application/octet-stream", metadata: {} });
    this.multipart.delete(upload.uploadId);
    return {
      key: upload.key,
      provider: this.name,
      size: body.length,
      metadata: {},
      raw: { simulated: true, parts: parts.length },
    };
  }

  override async abortMultipartUpload(upload: MultipartUpload): Promise<void> {
    this.multipart.delete(upload.uploadId);
  }

  private maybeFail(): void {
    if (this.failNext > 0) {
      this.failNext--;
      throw new Error(`${this.name}: simulated failure`);
    }
  }
}

/** Build a ProviderContext for constructing an adapter directly in a test. */
export function testContext(options: Record<string, unknown> = {}): ProviderContext {
  return {
    mode: "test",
    options,
    fetch: globalThis.fetch,
    now: () => new Date("2026-01-01T00:00:00Z"),
  };
}
