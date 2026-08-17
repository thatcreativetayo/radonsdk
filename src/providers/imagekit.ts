import { createHmac } from "node:crypto";
import { basename } from "node:path";
import { BaseProvider, contentTypeForName } from "../core/base-provider.js";
import { basicAuth } from "../core/http.js";
import { multipartFormData } from "../core/form.js";
import { ObjectNotFoundError } from "../errors.js";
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
 * ImageKit — https://docs.imagekit.io/api-reference/api-introduction
 *
 * Media-focused storage + real-time image/video CDN. Uploads go through the
 * multipart upload endpoint (Basic auth with the private key); management
 * (list/delete/details) uses the REST API. Delivery URLs come from your ImageKit
 * URL endpoint, and private files get time-limited **signed URLs** (`ik-t`/`ik-s`,
 * HMAC-SHA1 with the private key).
 *
 * Because ImageKit addresses files by an internal `fileId` for delete/details,
 * this adapter resolves a `key` (the file path) to its id via a search — so the
 * unified key-based API still works.
 *
 * Options / env: `privateKey` (`RADON_IMAGEKIT_PRIVATE_KEY`), `urlEndpoint`
 * (`RADON_IMAGEKIT_URL_ENDPOINT`, e.g. `https://ik.imagekit.io/your_id`).
 *
 * Pro tier — requires a Radon Pro license.
 */
export class ImageKitProvider extends BaseProvider {
  readonly name = "imagekit";
  readonly capabilities: ProviderCapabilities = {
    upload: true,
    delete: true,
    publicUrls: true,
    signedUrls: true,
    presignedUpload: false,
    list: true,
    metadata: true,
    multipart: false,
    copy: false,
  };

  private get uploadClient(): HttpClient {
    return this.http("https://upload.imagekit.io/api/v1", {
      Authorization: basicAuth(this.credential("privateKey")),
    });
  }
  private get api(): HttpClient {
    return this.http("https://api.imagekit.io/v1", {
      Authorization: basicAuth(this.credential("privateKey")),
    });
  }
  private urlEndpoint(): string {
    return this.credential("urlEndpoint").replace(/\/+$/, "");
  }

  async upload(input: UploadInput): Promise<UploadResult> {
    const key = this.normalizeKey(input.key);
    const body = await this.resolveBody(input);
    const contentType = this.inferContentType(input);
    const slash = key.lastIndexOf("/");
    const folder = slash === -1 ? "/" : `/${key.slice(0, slash)}`;
    const fileName = slash === -1 ? key : key.slice(slash + 1);

    const form = multipartFormData(
      [
        { name: "fileName", value: fileName },
        { name: "folder", value: folder },
        { name: "useUniqueFileName", value: "false" },
      ],
      { name: "file", filename: fileName, content: body, contentType },
    );
    const res = await this.uploadClient.json<ImageKitFile>("/files/upload", {
      method: "POST",
      headers: { "content-type": form.contentType },
      body: form.body,
    });
    return {
      key,
      provider: this.name,
      size: res.size ?? body.length,
      contentType,
      url: res.url ?? this.publicObjectUrl(key),
      metadata: this.meta(input.metadata),
      raw: res,
    };
  }

  async delete(key: string): Promise<void> {
    const file = await this.find(this.normalizeKey(key));
    if (!file) return; // idempotent
    await this.api.send(`/files/${file.fileId}`, { method: "DELETE" });
  }

  async exists(key: string): Promise<boolean> {
    return (await this.find(this.normalizeKey(key))) !== undefined;
  }

  async getMetadata(key: string): Promise<ObjectMetadata> {
    const k = this.normalizeKey(key);
    const file = await this.find(k);
    if (!file) throw new ObjectNotFoundError(this.name, k);
    return {
      key: k,
      size: file.size ?? 0,
      contentType: file.mime ?? contentTypeForName(k),
      lastModified: file.updatedAt ? new Date(file.updatedAt) : undefined,
      metadata: {},
      raw: file,
    };
  }

  async download(key: string): Promise<Buffer> {
    const k = this.normalizeKey(key);
    const url = this.publicObjectUrl(k);
    // Delivery is via the CDN endpoint (no auth needed for public files).
    const res = await this.http("").raw(url, { method: "GET" });
    if (res.status === 404) throw new ObjectNotFoundError(this.name, k);
    if (!res.ok) await this.http("").throwForStatus(res);
    return Buffer.from(await res.arrayBuffer());
  }

  getUrl(key: string, options: GetUrlOptions = {}): string {
    const k = this.normalizeKey(key);
    const url = this.publicObjectUrl(k);
    if (!options.signed) return url;
    // ImageKit signed URL: ik-t is the expiry timestamp, ik-s = HMAC-SHA1 of
    // (path + ik-t) with the private key.
    const expiry = Math.floor(this.now().getTime() / 1000) + (options.expiresIn ?? 3600);
    const signature = createHmac("sha1", this.credential("privateKey"))
      .update(`${url}${expiry}`)
      .digest("hex");
    return `${url}?ik-t=${expiry}&ik-s=${signature}`;
  }

  async list(prefix?: string, options: ListOptions = {}): Promise<ListResult> {
    const limit = options.limit ?? 100;
    const skip = options.cursor ? Number(Buffer.from(options.cursor, "base64").toString("utf8")) : 0;
    const files = await this.api.json<ImageKitFile[]>("/files", {
      query: {
        path: prefix ? `/${this.normalizeKey(prefix).replace(/\/$/, "")}` : undefined,
        limit,
        skip,
      },
    });
    const objects: ObjectSummary[] = (files ?? []).map((f) => ({
      key: (f.filePath ?? f.name ?? "").replace(/^\//, ""),
      size: f.size ?? 0,
      lastModified: f.updatedAt ? new Date(f.updatedAt) : undefined,
    }));
    const hasMore = (files?.length ?? 0) === limit;
    return {
      objects,
      prefixes: [],
      cursor: hasMore ? Buffer.from(String(skip + limit)).toString("base64") : undefined,
      hasMore,
    };
  }

  override native(): { provider: string; api: HttpClient; upload: HttpClient } {
    return { provider: this.name, api: this.api, upload: this.uploadClient };
  }

  // ── helpers ─────────────────────────────────────────────────────────────

  private publicObjectUrl(key: string): string {
    return `${this.urlEndpoint()}/${key.split("/").map(encodeURIComponent).join("/")}`;
  }

  /** Resolve a file path to its ImageKit record (for id-based delete/details). */
  private async find(key: string): Promise<ImageKitFile | undefined> {
    const name = basename(key);
    const slash = key.lastIndexOf("/");
    const path = slash === -1 ? "/" : `/${key.slice(0, slash)}`;
    const files = await this.api.json<ImageKitFile[]>("/files", {
      query: { path, searchQuery: `name="${name}"`, limit: 1 },
    });
    return (files ?? []).find((f) => (f.filePath ?? "").replace(/^\//, "") === key) ?? files?.[0];
  }
}

interface ImageKitFile {
  fileId?: string;
  name?: string;
  filePath?: string;
  url?: string;
  size?: number;
  mime?: string;
  updatedAt?: string;
}
