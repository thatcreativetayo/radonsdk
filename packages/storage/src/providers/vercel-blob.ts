import { BaseProvider } from "../core/base-provider.js";
import { ObjectNotFoundError, UnsupportedOperationError } from "../errors.js";
import type { HttpClient } from "../core/http.js";
import type { ProviderCapabilities } from "../core/provider.js";
import type {
  GetUrlOptions,
  ListOptions,
  ListResult,
  ObjectMetadata,
  ObjectSummary,
  UploadInput,
  UploadResult,
} from "../core/types.js";

/**
 * Vercel Blob — https://vercel.com/docs/vercel-blob
 *
 * Vercel's simple, public-by-default blob store. Talks to the Blob HTTP API
 * directly with a `BLOB_READ_WRITE_TOKEN` (Bearer) — no `@vercel/blob`
 * dependency. Every blob gets a public CDN URL returned on upload; there are no
 * private/signed URLs (the model is public URLs with unguessable ids).
 *
 * Because blob URLs embed a random store id, this adapter resolves a `key`
 * (pathname) to its full blob URL via a prefix list when an operation needs the
 * URL (delete/metadata/getUrl).
 *
 * Options / env: `token` (`RADON_VERCEL_BLOB_TOKEN`, i.e. BLOB_READ_WRITE_TOKEN).
 *
 * Pro tier — requires a Radon Pro license.
 *
 * NOTE: the `x-api-version` and endpoint host below match the current public API;
 * they are marked `VERIFY vs live` as Vercel iterates the wire format.
 */
export class VercelBlobProvider extends BaseProvider {
  readonly name = "vercel-blob";
  readonly capabilities: ProviderCapabilities = {
    upload: true,
    delete: true,
    publicUrls: true,
    signedUrls: false, // Vercel blobs are public-by-URL; no signing
    presignedUpload: false,
    list: true,
    metadata: true,
    multipart: false,
    copy: false,
  };

  // VERIFY vs live: current Blob API version header.
  private readonly apiVersion = "7";
  private readonly base = "https://blob.vercel-storage.com";

  private get client(): HttpClient {
    return this.http(this.base, {
      authorization: `Bearer ${this.credential("token")}`,
      "x-api-version": this.apiVersion,
    });
  }

  async upload(input: UploadInput): Promise<UploadResult> {
    const key = this.normalizeKey(input.key);
    const body = await this.resolveBody(input);
    const contentType = this.inferContentType(input);
    const res = await this.client.json<VercelBlob>(`/${encodePath(key)}`, {
      method: "PUT",
      headers: {
        "x-content-type": contentType,
        "x-add-random-suffix": "0",
        ...(input.cacheControl ? { "x-cache-control-max-age": cacheSeconds(input.cacheControl) } : {}),
      },
      body,
    });
    return {
      key,
      provider: this.name,
      size: body.length,
      contentType: res.contentType ?? contentType,
      url: res.url,
      metadata: this.meta(input.metadata),
      raw: res,
    };
  }

  async delete(key: string): Promise<void> {
    const url = await this.resolveUrl(this.normalizeKey(key));
    if (!url) return; // idempotent
    await this.client.send(`/delete`, { method: "POST", json: { urls: [url] } });
  }

  async exists(key: string): Promise<boolean> {
    return (await this.resolveUrl(this.normalizeKey(key))) !== undefined;
  }

  async getMetadata(key: string): Promise<ObjectMetadata> {
    const k = this.normalizeKey(key);
    const url = await this.resolveUrl(k);
    if (!url) throw new ObjectNotFoundError(this.name, k);
    const head = await this.client.json<VercelBlob>(`/`, { query: { url } });
    return {
      key: k,
      size: head.size ?? 0,
      contentType: head.contentType,
      lastModified: head.uploadedAt ? new Date(head.uploadedAt) : undefined,
      cacheControl: head.cacheControl,
      metadata: {},
      raw: head,
    };
  }

  async download(key: string): Promise<Buffer> {
    const k = this.normalizeKey(key);
    const url = await this.resolveUrl(k);
    if (!url) throw new ObjectNotFoundError(this.name, k);
    // Blob URLs are public — fetch directly, no auth.
    const res = await this.http("").raw(url, { method: "GET" });
    if (!res.ok) await this.http("").throwForStatus(res);
    return Buffer.from(await res.arrayBuffer());
  }

  async getUrl(key: string, options: GetUrlOptions = {}): Promise<string> {
    if (options.signed) {
      throw new UnsupportedOperationError(
        this.name,
        "signed-url",
        "Vercel Blob URLs are public; there are no signed URLs. Use the public URL from upload()/getUrl().",
      );
    }
    const k = this.normalizeKey(key);
    const url = await this.resolveUrl(k);
    if (!url) throw new ObjectNotFoundError(this.name, k);
    return url;
  }

  async list(prefix?: string, options: ListOptions = {}): Promise<ListResult> {
    const res = await this.client.json<VercelListResponse>(`/`, {
      query: {
        prefix: prefix ? this.normalizeKey(prefix) : undefined,
        limit: options.limit,
        cursor: options.cursor,
        mode: options.delimiter ? "folded" : undefined,
      },
    });
    const objects: ObjectSummary[] = (res.blobs ?? []).map((b) => ({
      key: b.pathname ?? "",
      size: b.size ?? 0,
      lastModified: b.uploadedAt ? new Date(b.uploadedAt) : undefined,
    }));
    return {
      objects,
      prefixes: res.folders ?? [],
      cursor: res.cursor,
      hasMore: Boolean(res.hasMore),
    };
  }

  override native(): { provider: string; http: HttpClient } {
    return { provider: this.name, http: this.client };
  }

  // ── helpers ─────────────────────────────────────────────────────────────

  /** Resolve a pathname to its full blob URL by listing that exact prefix. */
  private async resolveUrl(key: string): Promise<string | undefined> {
    const res = await this.client.json<VercelListResponse>(`/`, { query: { prefix: key, limit: 1000 } });
    return (res.blobs ?? []).find((b) => b.pathname === key)?.url;
  }
}

interface VercelBlob {
  url: string;
  pathname?: string;
  contentType?: string;
  cacheControl?: string;
  size?: number;
  uploadedAt?: string;
}

interface VercelListResponse {
  blobs?: VercelBlob[];
  folders?: string[];
  cursor?: string;
  hasMore?: boolean;
}

function encodePath(key: string): string {
  return key.split("/").map(encodeURIComponent).join("/");
}

/** Extract the max-age seconds from a Cache-Control string, defaulting to it verbatim. */
function cacheSeconds(cacheControl: string): string {
  const m = /max-age=(\d+)/.exec(cacheControl);
  return m ? m[1]! : cacheControl;
}
