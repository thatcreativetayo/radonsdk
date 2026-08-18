import { createHash } from "node:crypto";
import { BaseProvider } from "../core/base-provider.js";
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
 * Cloudinary — https://cloudinary.com/documentation/image_upload_api_reference
 *
 * Media storage + transformation CDN. Uploads are signed multipart POSTs
 * (SHA-based signature of the parameters + your API secret); management
 * (list/details) uses the Admin API with Basic auth. A `key` maps to Cloudinary's
 * `public_id`. Delivery URLs come from `res.cloudinary.com`, and private assets
 * get signed URLs (`s--<sig>--`).
 *
 * Options / env: `cloudName` (`RADON_CLOUDINARY_CLOUD_NAME`), `apiKey`
 * (`RADON_CLOUDINARY_API_KEY`), `apiSecret` (`RADON_CLOUDINARY_API_SECRET`),
 * optional `resourceType` (`image` | `video` | `raw` | `auto`, default `image`).
 *
 * Pro tier — requires a Radon Pro license.
 */
export class CloudinaryProvider extends BaseProvider {
  readonly name = "cloudinary";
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

  private cloudName(): string {
    return this.credential("cloudName");
  }
  private resourceType(): string {
    return this.option("resourceType") ?? "image";
  }
  private get apiClient(): HttpClient {
    // Admin API — Basic auth with api key + secret.
    return this.http(`https://api.cloudinary.com/v1_1/${this.cloudName()}`, {
      Authorization: basicAuth(this.credential("apiKey"), this.credential("apiSecret")),
    });
  }

  async upload(input: UploadInput): Promise<UploadResult> {
    const key = this.normalizeKey(input.key);
    const body = await this.resolveBody(input);
    const contentType = this.inferContentType(input);
    const timestamp = Math.floor(this.now().getTime() / 1000);
    const publicId = stripExtension(key);

    // Signature = SHA1 of the sorted params (excluding file/api_key/signature) + api_secret.
    const signature = this.signParams({ public_id: publicId, timestamp: String(timestamp) });

    const form = multipartFormData(
      [
        { name: "public_id", value: publicId },
        { name: "timestamp", value: String(timestamp) },
        { name: "api_key", value: this.credential("apiKey") },
        { name: "signature", value: signature },
      ],
      { name: "file", filename: key.split("/").pop() ?? key, content: body, contentType },
    );
    const res = await this.http(`https://api.cloudinary.com/v1_1/${this.cloudName()}`).json<CloudinaryResource>(
      `/${this.resourceType()}/upload`,
      { method: "POST", headers: { "content-type": form.contentType }, body: form.body },
    );
    return {
      key,
      provider: this.name,
      size: res.bytes ?? body.length,
      contentType,
      url: res.secure_url ?? this.publicObjectUrl(publicId),
      metadata: this.meta(input.metadata),
      raw: res,
    };
  }

  async delete(key: string): Promise<void> {
    const publicId = stripExtension(this.normalizeKey(key));
    const timestamp = Math.floor(this.now().getTime() / 1000);
    const signature = this.signParams({ public_id: publicId, timestamp: String(timestamp) });
    const form = multipartFormData([
      { name: "public_id", value: publicId },
      { name: "timestamp", value: String(timestamp) },
      { name: "api_key", value: this.credential("apiKey") },
      { name: "signature", value: signature },
    ]);
    await this.http(`https://api.cloudinary.com/v1_1/${this.cloudName()}`).send(
      `/${this.resourceType()}/destroy`,
      { method: "POST", headers: { "content-type": form.contentType }, body: form.body },
    );
  }

  async exists(key: string): Promise<boolean> {
    try {
      await this.getMetadata(key);
      return true;
    } catch (err) {
      if (err instanceof ObjectNotFoundError) return false;
      throw err;
    }
  }

  async getMetadata(key: string): Promise<ObjectMetadata> {
    const k = this.normalizeKey(key);
    const publicId = stripExtension(k);
    const res = await this.apiClient.raw(`/resources/${this.resourceType()}/upload/${encodeURIComponent(publicId)}`, {
      method: "GET",
    });
    if (res.status === 404) throw new ObjectNotFoundError(this.name, k);
    if (!res.ok) await this.apiClient.throwForStatus(res);
    const resource = (await res.json()) as CloudinaryResource;
    return {
      key: k,
      size: resource.bytes ?? 0,
      contentType: resource.format ? `${resource.resource_type}/${resource.format}` : undefined,
      lastModified: resource.created_at ? new Date(resource.created_at) : undefined,
      metadata: {},
      raw: resource,
    };
  }

  async download(key: string): Promise<Buffer> {
    const k = this.normalizeKey(key);
    const url = this.publicObjectUrl(stripExtension(k));
    const res = await this.http("").raw(url, { method: "GET" });
    if (res.status === 404) throw new ObjectNotFoundError(this.name, k);
    if (!res.ok) await this.http("").throwForStatus(res);
    return Buffer.from(await res.arrayBuffer());
  }

  getUrl(key: string, options: GetUrlOptions = {}): string {
    const publicId = stripExtension(this.normalizeKey(key));
    if (!options.signed) return this.publicObjectUrl(publicId);
    // Signed delivery URL: s--<sig>-- where sig is the first 8 base64url chars of
    // SHA1(public_id + api_secret).
    const raw = createHash("sha1").update(`${publicId}${this.credential("apiSecret")}`).digest("base64");
    const sig = raw.replace(/\+/g, "-").replace(/\//g, "_").slice(0, 8);
    return `https://res.cloudinary.com/${this.cloudName()}/${this.resourceType()}/upload/s--${sig}--/${encodeURIComponent(publicId)}`;
  }

  async list(prefix?: string, options: ListOptions = {}): Promise<ListResult> {
    const res = await this.apiClient.json<{ resources: CloudinaryResource[]; next_cursor?: string }>(
      `/resources/${this.resourceType()}`,
      {
        query: {
          type: "upload",
          prefix: prefix ? stripExtension(this.normalizeKey(prefix)) : undefined,
          max_results: options.limit ?? 100,
          next_cursor: options.cursor,
        },
      },
    );
    const objects: ObjectSummary[] = (res.resources ?? []).map((r) => ({
      key: r.public_id ?? "",
      size: r.bytes ?? 0,
      lastModified: r.created_at ? new Date(r.created_at) : undefined,
    }));
    return {
      objects,
      prefixes: [],
      cursor: res.next_cursor,
      hasMore: Boolean(res.next_cursor),
    };
  }

  override native(): { provider: string; api: HttpClient; cloudName: string } {
    return { provider: this.name, api: this.apiClient, cloudName: this.cloudName() };
  }

  // ── helpers ─────────────────────────────────────────────────────────────

  private publicObjectUrl(publicId: string): string {
    return `https://res.cloudinary.com/${this.cloudName()}/${this.resourceType()}/upload/${encodeURIComponent(publicId)}`;
  }

  /** SHA1(sorted `k=v&…` of params + api_secret), hex — Cloudinary's param signature. */
  private signParams(params: Record<string, string>): string {
    const sorted = Object.keys(params)
      .sort()
      .map((k) => `${k}=${params[k]}`)
      .join("&");
    return createHash("sha1").update(`${sorted}${this.credential("apiSecret")}`).digest("hex");
  }
}

interface CloudinaryResource {
  public_id?: string;
  secure_url?: string;
  bytes?: number;
  format?: string;
  resource_type?: string;
  created_at?: string;
}

/** Cloudinary public_ids conventionally omit the file extension. */
function stripExtension(key: string): string {
  return key.replace(/\.[^./]+$/, "");
}
