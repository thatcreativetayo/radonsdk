import { createHash } from "node:crypto";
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
 * Bunny.net Edge Storage — https://docs.bunny.net/reference/storage-api
 *
 * Bunny's Storage API is a simple `AccessKey`-header REST API over your storage
 * zone. Public delivery is via a linked Pull Zone (set `publicUrl` to your
 * `*.b-cdn.net` or custom CDN hostname); optional **token authentication** on the
 * pull zone yields signed, expiring URLs when `tokenKey` is configured.
 *
 * Options / env: `bucket` = storage zone name (`RADON_BUNNY_BUCKET`),
 * `accessKey` = storage-zone password (`RADON_BUNNY_ACCESS_KEY`), `region` =
 * storage region prefix like `ny`, `la`, `sg` (`RADON_BUNNY_REGION`, default main
 * region), `publicUrl` (`RADON_BUNNY_PUBLIC_URL`), optional `tokenKey`
 * (`RADON_BUNNY_TOKEN_KEY`) for signed URLs.
 *
 * No server-side multipart or copy; large files stream through a single PUT.
 *
 * Pro tier — requires a Radon Pro license.
 */
export class BunnyProvider extends BaseProvider {
  readonly name = "bunny";

  get capabilities(): ProviderCapabilities {
    return {
      upload: true,
      delete: true,
      publicUrls: Boolean(this.optionalCredential("publicUrl")),
      signedUrls: Boolean(this.optionalCredential("tokenKey") && this.optionalCredential("publicUrl")),
      presignedUpload: false,
      list: true,
      metadata: true,
      multipart: false,
      copy: false,
    };
  }

  private zone(): string {
    return this.credential("bucket");
  }
  private get host(): string {
    const custom = this.optionalCredential("endpoint");
    if (custom) return custom.replace(/\/+$/, "");
    const region = this.option("region");
    return region ? `https://${region}.storage.bunnycdn.com` : `https://storage.bunnycdn.com`;
  }
  private get client(): HttpClient {
    return this.http(this.host, { AccessKey: this.credential("accessKey"), accept: "application/json" });
  }
  private storagePath(key: string): string {
    return `/${this.zone()}/${encodePath(this.normalizeKey(key))}`;
  }

  async upload(input: UploadInput): Promise<UploadResult> {
    const key = this.normalizeKey(input.key);
    const body = await this.resolveBody(input);
    const contentType = this.inferContentType(input);
    await this.client.send(this.storagePath(key), {
      method: "PUT",
      headers: { "content-type": contentType },
      body,
    });
    return {
      key,
      provider: this.name,
      size: body.length,
      contentType,
      url: this.optionalCredential("publicUrl") ? this.publicObjectUrl(key) : undefined,
      metadata: this.meta(input.metadata),
      raw: { stored: true },
    };
  }

  async delete(key: string): Promise<void> {
    const res = await this.client.raw(this.storagePath(key), { method: "DELETE" });
    if (!res.ok && res.status !== 404) await this.client.throwForStatus(res);
  }

  async download(key: string): Promise<Buffer> {
    const k = this.normalizeKey(key);
    const res = await this.client.raw(this.storagePath(k), { method: "GET" });
    if (res.status === 404) throw new ObjectNotFoundError(this.name, k);
    if (!res.ok) await this.client.throwForStatus(res);
    return Buffer.from(await res.arrayBuffer());
  }

  async exists(key: string): Promise<boolean> {
    return (await this.find(this.normalizeKey(key))) !== undefined;
  }

  async getMetadata(key: string): Promise<ObjectMetadata> {
    const k = this.normalizeKey(key);
    const entry = await this.find(k);
    if (!entry) throw new ObjectNotFoundError(this.name, k);
    return {
      key: k,
      size: entry.Length ?? 0,
      contentType: entry.ContentType || contentTypeForName(k),
      lastModified: entry.LastChanged ? new Date(entry.LastChanged) : undefined,
      metadata: {},
      raw: entry,
    };
  }

  getUrl(key: string, options: GetUrlOptions = {}): string {
    const k = this.normalizeKey(key);
    const base = this.optionalCredential("publicUrl");
    if (!base) {
      throw new UnsupportedOperationError(
        this.name,
        "public-url",
        "Set `publicUrl` to your Bunny pull-zone hostname to build object URLs.",
      );
    }
    const url = `${base.replace(/\/+$/, "")}/${encodePath(k)}`;
    if (!options.signed) return url;

    const tokenKey = this.optionalCredential("tokenKey");
    if (!tokenKey) {
      throw new UnsupportedOperationError(
        this.name,
        "signed-url",
        "Set `tokenKey` (your pull-zone token authentication key) to mint signed URLs.",
      );
    }
    // Bunny token auth: token = base64url( sha256_raw( tokenKey + path + expires ) ).
    const expires = Math.floor(this.now().getTime() / 1000) + (options.expiresIn ?? 3600);
    const path = `/${encodePath(k)}`;
    const raw = createHash("sha256").update(`${tokenKey}${path}${expires}`).digest("base64");
    const token = raw.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    return `${url}?token=${token}&expires=${expires}`;
  }

  async list(prefix?: string, options: ListOptions = {}): Promise<ListResult> {
    const dir = prefix ? this.normalizeKey(prefix).replace(/\/?$/, "/") : "";
    const entries = await this.client.json<BunnyEntry[]>(`/${this.zone()}/${encodePath(dir)}`, {
      method: "GET",
    });
    const objects: ObjectSummary[] = [];
    const prefixes: string[] = [];
    for (const entry of entries ?? []) {
      const key = `${dir}${entry.ObjectName}`;
      if (entry.IsDirectory) prefixes.push(`${key}/`);
      else objects.push({ key, size: entry.Length ?? 0, lastModified: entry.LastChanged ? new Date(entry.LastChanged) : undefined });
    }
    // Bunny lists a whole directory at once; apply the caller's limit locally.
    const limited = options.limit ? objects.slice(0, options.limit) : objects;
    return { objects: limited, prefixes, hasMore: false };
  }

  override native(): { provider: string; http: HttpClient; zone: string } {
    return { provider: this.name, http: this.client, zone: this.zone() };
  }

  // ── helpers ─────────────────────────────────────────────────────────────

  private publicObjectUrl(key: string): string {
    return `${this.optionalCredential("publicUrl")!.replace(/\/+$/, "")}/${encodePath(key)}`;
  }

  /** Look an object up by listing its parent directory (Bunny has no HEAD). */
  private async find(key: string): Promise<BunnyEntry | undefined> {
    const slash = key.lastIndexOf("/");
    const dir = slash === -1 ? "" : key.slice(0, slash + 1);
    const name = slash === -1 ? key : key.slice(slash + 1);
    const entries = await this.client.json<BunnyEntry[]>(`/${this.zone()}/${encodePath(dir)}`, {
      method: "GET",
    });
    return (entries ?? []).find((e) => !e.IsDirectory && e.ObjectName === name);
  }
}

interface BunnyEntry {
  ObjectName: string;
  Length?: number;
  LastChanged?: string;
  IsDirectory?: boolean;
  ContentType?: string;
}

function encodePath(key: string): string {
  return key.split("/").map(encodeURIComponent).join("/");
}
