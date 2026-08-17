import { BaseProvider, contentTypeForName } from "../core/base-provider.js";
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
 * Supabase Storage — https://supabase.com/docs/reference/api/storage
 *
 * Talks to the Storage REST API directly with the project's service-role key
 * (Bearer + `apikey`) — no `@supabase/supabase-js` dependency. Objects live in a
 * named bucket; public buckets get plain public URLs, and any object can be
 * given a time-limited signed URL via the sign endpoint. Direct browser upload
 * is supported through Supabase's signed **upload** URLs.
 *
 * Supabase's resumable upload is TUS-based (not S3 multipart), so the multipart
 * capability is off here — `uploadResumable` falls back to a normal upload for
 * small objects and reports `UnsupportedOperationError` for large ones. Use
 * `getUrl(key, { signed: true, method: "PUT" })` for large direct uploads.
 *
 * Options: `url` (`RADON_SUPABASE_URL`), `serviceKey`
 * (`RADON_SUPABASE_SERVICE_KEY`), `bucket` (`RADON_SUPABASE_BUCKET`).
 *
 * Pro tier — requires a Radon Pro license.
 */
export class SupabaseProvider extends BaseProvider {
  readonly name = "supabase";
  readonly capabilities: ProviderCapabilities = {
    upload: true,
    delete: true,
    publicUrls: true,
    signedUrls: true,
    presignedUpload: true,
    list: true,
    metadata: true,
    multipart: false, // Supabase uses TUS, not S3 multipart
    copy: true,
  };

  private _client?: HttpClient;
  private _bucket?: string;

  /** The Storage API base, e.g. `https://xyz.supabase.co/storage/v1`. */
  private client(): HttpClient {
    if (this._client) return this._client;
    const url = this.credential("url").replace(/\/+$/, "");
    const key = this.credential("serviceKey");
    this._client = this.http(`${url}/storage/v1`, {
      Authorization: `Bearer ${key}`,
      apikey: key,
    });
    return this._client;
  }

  private bucket(): string {
    return (this._bucket ??= this.credential("bucket"));
  }

  /** Encode a key path segment-by-segment (Supabase treats `/` as a folder separator). */
  private encodeKey(key: string): string {
    return this.normalizeKey(key).split("/").map(encodeURIComponent).join("/");
  }

  private objectPath(key: string): string {
    return `/object/${this.bucket()}/${this.encodeKey(key)}`;
  }

  async upload(input: UploadInput): Promise<UploadResult> {
    const key = this.normalizeKey(input.key);
    const body = await this.resolveBody(input);
    const contentType = this.inferContentType(input);
    const headers: Record<string, string> = {
      "Content-Type": contentType,
      // Overwrite if the object already exists (idempotent uploads).
      "x-upsert": "true",
    };
    if (input.cacheControl) headers["cache-control"] = input.cacheControl;

    // POST creates or (with x-upsert) replaces the object.
    const res = await this.client().json<{ Key?: string; Id?: string }>(this.objectPath(key), {
      method: "POST",
      headers,
      body,
    });
    return {
      key,
      provider: this.name,
      size: body.length,
      contentType,
      url: this.publicObjectUrl(key),
      metadata: this.meta(input.metadata),
      raw: res,
    };
  }

  async delete(key: string): Promise<void> {
    // Ignore a 404 — delete is idempotent.
    const res = await this.client().raw(this.objectPath(key), { method: "DELETE" });
    if (!res.ok && res.status !== 404) await this.client().throwForStatus(res);
  }

  async exists(key: string): Promise<boolean> {
    const res = await this.client().raw(this.objectPath(key), { method: "HEAD" });
    if (res.status === 404 || res.status === 400) return false;
    if (!res.ok) await this.client().throwForStatus(res);
    return true;
  }

  async getMetadata(key: string): Promise<ObjectMetadata> {
    const k = this.normalizeKey(key);
    const res = await this.client().raw(this.objectPath(k), { method: "HEAD" });
    if (res.status === 404 || res.status === 400) throw new ObjectNotFoundError(this.name, k);
    if (!res.ok) await this.client().throwForStatus(res);
    const lastModified = res.headers.get("last-modified");
    return {
      key: k,
      size: Number(res.headers.get("content-length") ?? 0),
      contentType: res.headers.get("content-type") ?? contentTypeForName(k),
      etag: res.headers.get("etag")?.replace(/^"|"$/g, ""),
      lastModified: lastModified ? new Date(lastModified) : undefined,
      cacheControl: res.headers.get("cache-control") ?? undefined,
      metadata: {},
      raw: { headers: headerObject(res.headers) },
    };
  }

  async download(key: string): Promise<Buffer> {
    const k = this.normalizeKey(key);
    const res = await this.client().raw(this.objectPath(k), { method: "GET" });
    if (res.status === 404 || res.status === 400) throw new ObjectNotFoundError(this.name, k);
    if (!res.ok) await this.client().throwForStatus(res);
    return Buffer.from(await res.arrayBuffer());
  }

  async getUrl(key: string, options: GetUrlOptions = {}): Promise<string> {
    const k = this.normalizeKey(key);
    const method = options.method ?? "GET";

    if (options.signed && method === "PUT") {
      // Signed upload URL — Supabase mints a token-bearing URL for direct upload.
      const res = await this.client().json<{ url: string }>(
        `/object/upload/sign/${this.bucket()}/${this.encodeKey(k)}`,
        { method: "POST" },
      );
      return this.absolute(res.url);
    }
    if (options.signed) {
      const body: Record<string, unknown> = { expiresIn: options.expiresIn ?? 3600 };
      if (options.download) {
        body["download"] = typeof options.download === "string" ? options.download : true;
      }
      const res = await this.client().json<{ signedURL: string }>(
        `/object/sign/${this.bucket()}/${this.encodeKey(k)}`,
        { method: "POST", json: body },
      );
      return this.absolute(res.signedURL);
    }
    return this.publicObjectUrl(k);
  }

  async list(prefix?: string, options: ListOptions = {}): Promise<ListResult> {
    const limit = options.limit ?? 100;
    const offset = options.cursor ? Number(Buffer.from(options.cursor, "base64").toString("utf8")) : 0;
    const rows = await this.client().json<SupabaseListRow[]>(`/object/list/${this.bucket()}`, {
      method: "POST",
      json: {
        prefix: prefix ? this.normalizeKey(prefix) : "",
        limit,
        offset,
        sortBy: { column: "name", order: "asc" },
      },
    });

    const base = prefix ? this.normalizeKey(prefix).replace(/\/?$/, "/") : "";
    const objects: ObjectSummary[] = [];
    const prefixes: string[] = [];
    for (const row of rows ?? []) {
      // Rows with no `id` are folders (common prefixes) in Supabase's model.
      if (row.id === null || row.id === undefined) {
        prefixes.push(`${base}${row.name}/`);
        continue;
      }
      objects.push({
        key: `${base}${row.name}`,
        size: row.metadata?.size ?? 0,
        etag: row.metadata?.eTag?.replace(/^"|"$/g, ""),
        lastModified: row.updated_at ? new Date(row.updated_at) : undefined,
      });
    }
    const hasMore = (rows?.length ?? 0) === limit;
    const cursor = hasMore ? Buffer.from(String(offset + limit)).toString("base64") : undefined;
    return { objects, prefixes, cursor, hasMore };
  }

  override async copy(sourceKey: string, destKey: string): Promise<UploadResult> {
    const dest = this.normalizeKey(destKey);
    const res = await this.client().json<{ Key?: string }>(`/object/copy`, {
      method: "POST",
      json: {
        bucketId: this.bucket(),
        sourceKey: this.normalizeKey(sourceKey),
        destinationKey: dest,
      },
    });
    return {
      key: dest,
      provider: this.name,
      contentType: contentTypeForName(dest),
      url: this.publicObjectUrl(dest),
      metadata: {},
      raw: res,
    };
  }

  /** Native escape hatch: the configured HttpClient (Bearer + apikey) and bucket. */
  override native(): { provider: string; http: HttpClient; bucket: string } {
    return { provider: this.name, http: this.client(), bucket: this.bucket() };
  }

  // ── helpers ─────────────────────────────────────────────────────────────

  private publicObjectUrl(key: string): string {
    const url = this.credential("url").replace(/\/+$/, "");
    return `${url}/storage/v1/object/public/${this.bucket()}/${this.encodeKey(key)}`;
  }

  /** Supabase sign endpoints return root-relative URLs; make them absolute. */
  private absolute(path: string): string {
    if (path.startsWith("http")) return path;
    const url = this.credential("url").replace(/\/+$/, "");
    return `${url}/storage/v1${path.startsWith("/") ? "" : "/"}${path}`;
  }
}

interface SupabaseListRow {
  name: string;
  id?: string | null;
  updated_at?: string;
  metadata?: { size?: number; mimetype?: string; eTag?: string } | null;
}

function headerObject(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => (out[key] = value));
  return out;
}
