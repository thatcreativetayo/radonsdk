import { BaseProvider } from "../core/base-provider.js";
import { ObjectNotFoundError, ProviderApiError, UnsupportedOperationError } from "../errors.js";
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
 * UploadThing-style wrapper — https://docs.uploadthing.com/api-reference/ut-api
 *
 * UploadThing is normally consumed through its React/server SDK; this adapter
 * presents the same unified Radon surface over its server REST API (the "UTApi"),
 * authenticated with your app's API key (`x-uploadthing-api-key`). Uploads are a
 * two-step handshake: register the file to get a presigned URL, then PUT the
 * bytes to it. Files are addressed by an opaque `fileKey`; delivery is via the
 * returned CDN URL (`utfs.io` / your app's `*.ufs.sh`).
 *
 * Because UploadThing returns its own generated `fileKey` (not your path), this
 * adapter keys objects by the `name` you upload and resolves back to the
 * UploadThing key via `listFiles` when an operation needs it.
 *
 * Options / env: `apiKey` (`RADON_UPLOADTHING_API_KEY`, i.e. your `sk_…` secret).
 *
 * Pro tier — requires a Radon Pro license.
 *
 * NOTE: UploadThing's ingest/handshake wire format evolves across major versions;
 * the v6 endpoints used here are marked `VERIFY vs live` and should be confirmed
 * against your app's current API version before publish.
 */
export class UploadThingProvider extends BaseProvider {
  readonly name = "uploadthing";
  readonly capabilities: ProviderCapabilities = {
    upload: true,
    delete: true,
    publicUrls: true,
    signedUrls: false,
    presignedUpload: true, // the register step yields a presigned PUT URL
    list: true,
    metadata: true,
    multipart: false,
    copy: false,
  };

  // VERIFY vs live: UTApi base + version.
  private readonly base = "https://api.uploadthing.com/v6";

  private get client(): HttpClient {
    return this.http(this.base, {
      "x-uploadthing-api-key": this.credential("apiKey"),
      "content-type": "application/json",
    });
  }

  async upload(input: UploadInput): Promise<UploadResult> {
    const key = this.normalizeKey(input.key);
    const body = await this.resolveBody(input);
    const contentType = this.inferContentType(input);
    const name = key.split("/").pop() ?? key;

    // Step 1 — register the file, receive a presigned upload URL + generated key.
    const registered = await this.client.json<UtRegisterResponse>("/uploadFiles", {
      method: "POST",
      json: {
        files: [{ name, size: body.length, type: contentType, customId: key }],
        acl: input.acl === "public-read" ? "public-read" : "private",
        contentDisposition: input.contentDisposition ?? "inline",
      },
    });
    const target = registered.data?.[0];
    if (!target?.url) {
      throw new ProviderApiError(this.name, "uploadFiles returned no presigned URL.", { raw: registered });
    }

    // Step 2 — PUT the bytes to the presigned URL (no Radon auth header).
    await this.http("").send(target.url, {
      method: "PUT",
      headers: { "content-type": contentType },
      body,
    });

    return {
      key,
      provider: this.name,
      size: body.length,
      contentType,
      url: target.fileUrl ?? target.url.split("?")[0],
      metadata: this.meta(input.metadata),
      raw: target,
    };
  }

  async delete(key: string): Promise<void> {
    const file = await this.find(this.normalizeKey(key));
    if (!file) return; // idempotent
    await this.client.json("/deleteFiles", { method: "POST", json: { fileKeys: [file.key] } });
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
      contentType: file.type,
      lastModified: file.uploadedAt ? new Date(file.uploadedAt) : undefined,
      metadata: {},
      raw: file,
    };
  }

  async download(key: string): Promise<Buffer> {
    const k = this.normalizeKey(key);
    const url = await this.getUrl(k);
    const res = await this.http("").raw(url, { method: "GET" });
    if (res.status === 404) throw new ObjectNotFoundError(this.name, k);
    if (!res.ok) await this.http("").throwForStatus(res);
    return Buffer.from(await res.arrayBuffer());
  }

  async getUrl(key: string, options: GetUrlOptions = {}): Promise<string> {
    if (options.signed) {
      throw new UnsupportedOperationError(
        this.name,
        "signed-url",
        "UploadThing serves files from a public CDN; there are no signed URLs.",
      );
    }
    const k = this.normalizeKey(key);
    const file = await this.find(k);
    if (!file) throw new ObjectNotFoundError(this.name, k);
    return file.url ?? `https://utfs.io/f/${file.key}`;
  }

  async list(_prefix?: string, options: ListOptions = {}): Promise<ListResult> {
    const limit = options.limit ?? 500;
    const offset = options.cursor ? Number(Buffer.from(options.cursor, "base64").toString("utf8")) : 0;
    const res = await this.client.json<UtListResponse>("/listFiles", {
      method: "POST",
      json: { limit, offset },
    });
    const objects: ObjectSummary[] = (res.files ?? []).map((f) => ({
      key: f.customId ?? f.name ?? f.key,
      size: f.size ?? 0,
      lastModified: f.uploadedAt ? new Date(f.uploadedAt) : undefined,
    }));
    const hasMore = (res.files?.length ?? 0) === limit;
    return {
      objects,
      prefixes: [],
      cursor: hasMore ? Buffer.from(String(offset + limit)).toString("base64") : undefined,
      hasMore,
    };
  }

  override native(): { provider: string; http: HttpClient } {
    return { provider: this.name, http: this.client };
  }

  // ── helpers ─────────────────────────────────────────────────────────────

  /** Resolve a Radon key (customId/name) to the UploadThing file record. */
  private async find(key: string): Promise<UtFile | undefined> {
    const res = await this.client.json<UtListResponse>("/listFiles", {
      method: "POST",
      json: { limit: 500, offset: 0 },
    });
    return (res.files ?? []).find((f) => f.customId === key || f.name === key || f.key === key);
  }
}

interface UtRegisterResponse {
  data?: { url: string; fileUrl?: string; key: string }[];
}
interface UtFile {
  key: string;
  name?: string;
  customId?: string;
  url?: string;
  size?: number;
  type?: string;
  uploadedAt?: number;
}
interface UtListResponse {
  files?: UtFile[];
}
