import { createHmac } from "node:crypto";
import { BaseProvider, contentTypeForName } from "../core/base-provider.js";
import { ObjectNotFoundError, ProviderApiError } from "../errors.js";
import { xmlBlocks, xmlText } from "../core/xml.js";
import type { HttpClient } from "../core/http.js";
import type { ProviderCapabilities } from "../core/provider.js";
import type {
  GetUrlOptions,
  ListOptions,
  ListResult,
  MultipartUpload,
  MultipartUploadOptions,
  ObjectMetadata,
  ObjectSummary,
  UploadBody,
  UploadInput,
  UploadResult,
  UploadedPart,
} from "../core/types.js";
import { bodyToBuffer } from "../core/base-provider.js";

/**
 * Azure Blob Storage — https://learn.microsoft.com/en-us/rest/api/storageservices/blob-service-rest-api
 *
 * Talks to the Blob REST API directly with **Shared Key** authentication
 * (HMAC-SHA256 over the canonicalized request) — no `@azure/storage-blob`
 * dependency. Blobs live in a container; large uploads use the Put Block / Put
 * Block List primitives (Radon's multipart), and private blobs get time-limited
 * **service SAS** URLs.
 *
 * Options / env: `account` (`RADON_AZURE_ACCOUNT`), `accountKey`
 * (`RADON_AZURE_ACCOUNT_KEY`, the base64 storage key), `bucket` = container
 * name (`RADON_AZURE_BUCKET`). Optional `apiVersion` (default `2021-08-06`).
 *
 * Pro tier — requires a Radon Pro license.
 *
 * NOTE: the Shared Key canonicalization and SAS string-to-sign below follow the
 * documented spec; the exact `x-ms-version`-dependent field set is marked
 * `VERIFY vs live` and should be confirmed against a live account before publish.
 */
export class AzureProvider extends BaseProvider {
  readonly name = "azure";
  readonly capabilities: ProviderCapabilities = {
    upload: true,
    delete: true,
    publicUrls: true,
    signedUrls: true,
    presignedUpload: true, // SAS with write permission
    list: true,
    metadata: true,
    multipart: true, // Put Block / Put Block List
    copy: true,
  };

  private readonly apiVersion: string;

  constructor(ctx: ConstructorParameters<typeof BaseProvider>[0]) {
    super(ctx);
    this.apiVersion = this.option("apiVersion") ?? "2021-08-06";
  }

  private account(): string {
    return this.credential("account");
  }
  private container(): string {
    return this.credential("bucket");
  }
  private accountKey(): Buffer {
    return Buffer.from(this.credential("accountKey"), "base64");
  }
  private get host(): string {
    return this.optionalCredential("endpoint")?.replace(/\/+$/, "") ?? `https://${this.account()}.blob.core.windows.net`;
  }
  private blobUrl(key: string): string {
    return `${this.host}/${this.container()}/${encodePath(this.normalizeKey(key))}`;
  }
  private get client(): HttpClient {
    return this.http("");
  }

  async upload(input: UploadInput): Promise<UploadResult> {
    const key = this.normalizeKey(input.key);
    const body = await this.resolveBody(input);
    const contentType = this.inferContentType(input);
    const headers = this.baseHeaders({
      "x-ms-blob-type": "BlockBlob",
      "content-type": contentType,
      "content-length": String(body.length),
    });
    for (const [k, v] of Object.entries(input.metadata ?? {})) headers[`x-ms-meta-${k}`] = v;
    if (input.cacheControl) headers["x-ms-blob-cache-control"] = input.cacheControl;

    const url = this.blobUrl(key);
    this.sign("PUT", url, headers, body.length, contentType);
    const res = await this.client.send(url, { method: "PUT", headers, body });
    return {
      key,
      provider: this.name,
      size: body.length,
      etag: res.headers.get("etag")?.replace(/^"|"$/g, ""),
      contentType,
      url: this.blobUrl(key),
      metadata: this.meta(input.metadata),
      raw: { status: res.status },
    };
  }

  async delete(key: string): Promise<void> {
    const url = this.blobUrl(key);
    const headers = this.baseHeaders({});
    this.sign("DELETE", url, headers);
    const res = await this.client.raw(url, { method: "DELETE", headers });
    if (!res.ok && res.status !== 404) await this.client.throwForStatus(res);
  }

  async exists(key: string): Promise<boolean> {
    const url = this.blobUrl(key);
    const headers = this.baseHeaders({});
    this.sign("HEAD", url, headers);
    const res = await this.client.raw(url, { method: "HEAD", headers });
    if (res.status === 404) return false;
    if (!res.ok) await this.client.throwForStatus(res);
    return true;
  }

  async getMetadata(key: string): Promise<ObjectMetadata> {
    const k = this.normalizeKey(key);
    const url = this.blobUrl(k);
    const headers = this.baseHeaders({});
    this.sign("HEAD", url, headers);
    const res = await this.client.raw(url, { method: "HEAD", headers });
    if (res.status === 404) throw new ObjectNotFoundError(this.name, k);
    if (!res.ok) await this.client.throwForStatus(res);
    const lastModified = res.headers.get("last-modified");
    const metadata: Record<string, string> = {};
    res.headers.forEach((v, hk) => {
      if (hk.toLowerCase().startsWith("x-ms-meta-")) metadata[hk.slice("x-ms-meta-".length)] = v;
    });
    return {
      key: k,
      size: Number(res.headers.get("content-length") ?? 0),
      contentType: res.headers.get("content-type") ?? contentTypeForName(k),
      etag: res.headers.get("etag")?.replace(/^"|"$/g, ""),
      lastModified: lastModified ? new Date(lastModified) : undefined,
      metadata,
      raw: {},
    };
  }

  async download(key: string): Promise<Buffer> {
    const k = this.normalizeKey(key);
    const url = this.blobUrl(k);
    const headers = this.baseHeaders({});
    this.sign("GET", url, headers);
    const res = await this.client.raw(url, { method: "GET", headers });
    if (res.status === 404) throw new ObjectNotFoundError(this.name, k);
    if (!res.ok) await this.client.throwForStatus(res);
    return Buffer.from(await res.arrayBuffer());
  }

  getUrl(key: string, options: GetUrlOptions = {}): string {
    const k = this.normalizeKey(key);
    if (!options.signed) return this.blobUrl(k);
    // Service SAS: sign a canonical string, append as query params.
    const permissions = options.method === "PUT" ? "cw" : "r";
    const now = this.now();
    const start = new Date(now.getTime() - 5 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
    const expiry = new Date(now.getTime() + (options.expiresIn ?? 3600) * 1000)
      .toISOString()
      .replace(/\.\d{3}Z$/, "Z");
    const sv = this.apiVersion;
    const canonicalizedResource = `/blob/${this.account()}/${this.container()}/${this.normalizeKey(k)}`;
    // VERIFY vs live: field order/version specifics of the service-SAS string-to-sign.
    const stringToSign = [
      permissions, start, expiry, canonicalizedResource, "", "", "", sv, "b", "", "", "", "", "", "", "",
    ].join("\n");
    const sig = createHmac("sha256", this.accountKey()).update(stringToSign, "utf8").digest("base64");
    const qs = new URLSearchParams({
      sv,
      sr: "b",
      sp: permissions,
      st: start,
      se: expiry,
      sig,
    });
    if (options.responseContentType) qs.set("rsct", options.responseContentType);
    if (options.download) {
      const filename = typeof options.download === "string" ? options.download : basenameOf(k);
      qs.set("rscd", `attachment; filename="${filename}"`);
    }
    return `${this.blobUrl(k)}?${qs.toString()}`;
  }

  async list(prefix?: string, options: ListOptions = {}): Promise<ListResult> {
    const query: Record<string, string | number | undefined> = {
      restype: "container",
      comp: "list",
      prefix: prefix ? this.normalizeKey(prefix) : undefined,
      maxresults: options.limit,
      marker: options.cursor,
      delimiter: options.delimiter,
    };
    const url = this.client.buildUrl(`${this.host}/${this.container()}`, query);
    const headers = this.baseHeaders({});
    this.sign("GET", url, headers);
    const xml = await this.client.text(url, { method: "GET", headers });

    const objects: ObjectSummary[] = xmlBlocks(xml, "Blob").map((block) => {
      const lastModified = xmlText(block, "Last-Modified");
      return {
        key: xmlText(block, "Name") ?? "",
        size: Number(xmlText(block, "Content-Length") ?? 0),
        etag: xmlText(block, "Etag")?.replace(/^"|"$/g, ""),
        lastModified: lastModified ? new Date(lastModified) : undefined,
      };
    });
    const prefixes = xmlBlocks(xml, "BlobPrefix")
      .map((b) => xmlText(b, "Name"))
      .filter((p): p is string => Boolean(p));
    const marker = xmlText(xml, "NextMarker");
    const hasMore = Boolean(marker);
    return { objects, prefixes, cursor: hasMore ? marker : undefined, hasMore };
  }

  override async copy(sourceKey: string, destKey: string): Promise<UploadResult> {
    const dest = this.normalizeKey(destKey);
    const url = this.blobUrl(dest);
    const headers = this.baseHeaders({ "x-ms-copy-source": this.blobUrl(sourceKey) });
    this.sign("PUT", url, headers);
    const res = await this.client.send(url, { method: "PUT", headers });
    return {
      key: dest,
      provider: this.name,
      contentType: contentTypeForName(dest),
      url,
      metadata: {},
      raw: { copyStatus: res.headers.get("x-ms-copy-status") },
    };
  }

  // ─── multipart via Put Block / Put Block List ────────────────────────────

  override async createMultipartUpload(
    key: string,
    _options?: MultipartUploadOptions,
  ): Promise<MultipartUpload> {
    // Azure has no "initiate" call — block ids are chosen client-side. We model
    // the session locally; the uploadId is just a marker.
    return { key: this.normalizeKey(key), uploadId: `azure-blocks`, provider: this.name };
  }

  override async uploadPart(
    upload: MultipartUpload,
    partNumber: number,
    body: UploadBody,
  ): Promise<UploadedPart> {
    const buf = await bodyToBuffer(body);
    const blockId = Buffer.from(String(partNumber).padStart(6, "0")).toString("base64");
    const url = this.client.buildUrl(this.blobUrl(upload.key), { comp: "block", blockid: blockId });
    const headers = this.baseHeaders({ "content-length": String(buf.length) });
    this.sign("PUT", url, headers, buf.length);
    await this.client.send(url, { method: "PUT", headers, body: buf });
    // Carry the base64 block id as the "etag" so completion can rebuild the list.
    return { partNumber, etag: blockId, size: buf.length };
  }

  override async completeMultipartUpload(
    upload: MultipartUpload,
    parts: UploadedPart[],
  ): Promise<UploadResult> {
    const ordered = [...parts].sort((a, b) => a.partNumber - b.partNumber);
    const xmlBody =
      `<?xml version="1.0" encoding="utf-8"?><BlockList>` +
      ordered.map((p) => `<Latest>${p.etag}</Latest>`).join("") +
      `</BlockList>`;
    const url = this.client.buildUrl(this.blobUrl(upload.key), { comp: "blocklist" });
    const headers = this.baseHeaders({
      "content-type": "application/xml",
      "content-length": String(Buffer.byteLength(xmlBody)),
    });
    this.sign("PUT", url, headers, Buffer.byteLength(xmlBody), "application/xml");
    const res = await this.client.send(url, { method: "PUT", headers, body: xmlBody });
    return {
      key: upload.key,
      provider: this.name,
      etag: res.headers.get("etag")?.replace(/^"|"$/g, ""),
      metadata: {},
      raw: { blocks: parts.length },
    };
  }

  override async abortMultipartUpload(_upload: MultipartUpload): Promise<void> {
    // Uncommitted blocks are garbage-collected by Azure after a week; nothing to abort.
  }

  override native(): { provider: string; http: HttpClient; account: string; container: string } {
    return { provider: this.name, http: this.client, account: this.account(), container: this.container() };
  }

  // ─── Shared Key signing ───────────────────────────────────────────────────

  private baseHeaders(extra: Record<string, string>): Record<string, string> {
    return {
      "x-ms-date": this.now().toUTCString(),
      "x-ms-version": this.apiVersion,
      ...extra,
    };
  }

  /**
   * Compute the Shared Key `Authorization` header and set it on `headers`.
   * stringToSign = VERB\n(6 content headers)\nDate\n(4 conditional headers)\nRange\n
   *   CanonicalizedHeaders + CanonicalizedResource — per the Blob REST spec.
   */
  private sign(
    method: string,
    url: string,
    headers: Record<string, string>,
    contentLength?: number,
    contentType?: string,
  ): void {
    const canonicalizedHeaders = Object.entries(headers)
      .filter(([k]) => k.toLowerCase().startsWith("x-ms-"))
      .map(([k, v]) => [k.toLowerCase(), v.trim()] as const)
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([k, v]) => `${k}:${v}`)
      .join("\n");

    const u = new URL(url);
    const canonicalizedResource =
      `/${this.account()}${u.pathname}` +
      [...u.searchParams.keys()]
        .sort()
        .map((k) => `\n${k.toLowerCase()}:${u.searchParams.getAll(k).sort().join(",")}`)
        .join("");

    // Content-Length is blank when zero (per version 2015-02-21+).
    const len = contentLength && contentLength > 0 ? String(contentLength) : "";
    const stringToSign = [
      method.toUpperCase(),
      "", // Content-Encoding
      "", // Content-Language
      len, // Content-Length
      "", // Content-MD5
      contentType ?? "", // Content-Type
      "", // Date (using x-ms-date instead)
      "", // If-Modified-Since
      "", // If-Match
      "", // If-None-Match
      "", // If-Unmodified-Since
      "", // Range
      canonicalizedHeaders,
      canonicalizedResource,
    ].join("\n");

    const signature = createHmac("sha256", this.accountKey()).update(stringToSign, "utf8").digest("base64");
    headers["authorization"] = `SharedKey ${this.account()}:${signature}`;
  }
}

/** Encode each path segment but keep the slashes. */
function encodePath(key: string): string {
  return key.split("/").map(encodeURIComponent).join("/");
}

function basenameOf(key: string): string {
  const idx = key.lastIndexOf("/");
  return idx === -1 ? key : key.slice(idx + 1);
}
