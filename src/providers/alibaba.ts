import { createHmac } from "node:crypto";
import { BaseProvider, bodyToBuffer, contentTypeForName } from "../core/base-provider.js";
import { ObjectNotFoundError, ProviderApiError } from "../errors.js";
import { encodeXmlEntities, xmlBlocks, xmlText } from "../core/xml.js";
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

/**
 * Alibaba Cloud Object Storage Service (OSS) —
 * https://www.alibabacloud.com/help/en/oss/developer-reference/
 *
 * OSS is not AWS-SigV4-compatible, so this adapter signs with OSS's own
 * **Signature V1** scheme (HMAC-SHA1 over the canonicalized request) — the
 * long-stable, widely-implemented OSS signature. Zero dependencies: it talks to
 * the OSS REST API over `fetch`. Virtual-hosted addressing against the regional
 * endpoint (`https://<bucket>.oss-<region>.aliyuncs.com`). OSS's list and
 * multipart XML reuse the same element names as S3, so it shares the XML reader.
 *
 * Options / env: `accessKeyId`/`secretAccessKey`
 * (`RADON_ALIBABA_ACCESS_KEY_ID` / `RADON_ALIBABA_SECRET_ACCESS_KEY`), `bucket`
 * (`RADON_ALIBABA_BUCKET`), `region` (`RADON_ALIBABA_REGION`, e.g. `cn-hangzhou`,
 * default `oss-cn-hangzhou`). Override the host with `endpoint`.
 *
 * Pro tier — requires a Radon Pro license.
 *
 * NOTE: the V1 canonicalized-resource sub-resource set for multipart is per the
 * OSS spec; the exact list is marked `VERIFY vs live` and worth confirming
 * against a live bucket before publish.
 */
export class AlibabaProvider extends BaseProvider {
  readonly name = "alibaba";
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

  private accessKeyId(): string {
    return this.credential("accessKeyId");
  }
  private secret(): string {
    return this.credential("secretAccessKey");
  }
  private bucket(): string {
    return this.credential("bucket");
  }
  private get host(): string {
    const custom = this.optionalCredential("endpoint");
    if (custom) return custom.replace(/\/+$/, "");
    const region = normalizeRegion(this.option("region") ?? "oss-cn-hangzhou");
    return `https://${this.bucket()}.${region}.aliyuncs.com`;
  }
  private objectUrl(key: string): string {
    return `${this.host}/${encodePath(this.normalizeKey(key))}`;
  }
  private get client(): HttpClient {
    return this.http("");
  }

  async upload(input: UploadInput): Promise<UploadResult> {
    const key = this.normalizeKey(input.key);
    const body = await this.resolveBody(input);
    const contentType = this.inferContentType(input);
    const headers: Record<string, string> = {
      "content-type": contentType,
      "content-length": String(body.length),
    };
    if (input.cacheControl) headers["cache-control"] = input.cacheControl;
    if (input.acl) headers["x-oss-object-acl"] = input.acl === "public-read" ? "public-read" : "private";
    for (const [k, v] of Object.entries(input.metadata ?? {})) headers[`x-oss-meta-${k.toLowerCase()}`] = v;

    this.sign("PUT", key, headers, contentType);
    const res = await this.client.send(this.objectUrl(key), { method: "PUT", headers, body });
    return {
      key,
      provider: this.name,
      size: body.length,
      etag: res.headers.get("etag")?.replace(/^"|"$/g, ""),
      contentType,
      url: input.acl === "public-read" ? this.objectUrl(key) : undefined,
      metadata: this.meta(input.metadata),
      raw: { status: res.status },
    };
  }

  async delete(key: string): Promise<void> {
    const k = this.normalizeKey(key);
    const headers: Record<string, string> = {};
    this.sign("DELETE", k, headers);
    await this.client.send(this.objectUrl(k), { method: "DELETE", headers });
  }

  async exists(key: string): Promise<boolean> {
    const k = this.normalizeKey(key);
    const headers: Record<string, string> = {};
    this.sign("HEAD", k, headers);
    const res = await this.client.raw(this.objectUrl(k), { method: "HEAD", headers });
    if (res.status === 404) return false;
    if (!res.ok) await this.client.throwForStatus(res);
    return true;
  }

  async getMetadata(key: string): Promise<ObjectMetadata> {
    const k = this.normalizeKey(key);
    const headers: Record<string, string> = {};
    this.sign("HEAD", k, headers);
    const res = await this.client.raw(this.objectUrl(k), { method: "HEAD", headers });
    if (res.status === 404) throw new ObjectNotFoundError(this.name, k);
    if (!res.ok) await this.client.throwForStatus(res);
    const lastModified = res.headers.get("last-modified");
    const metadata: Record<string, string> = {};
    res.headers.forEach((v, hk) => {
      if (hk.toLowerCase().startsWith("x-oss-meta-")) metadata[hk.slice("x-oss-meta-".length)] = v;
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
    const headers: Record<string, string> = {};
    this.sign("GET", k, headers);
    const res = await this.client.raw(this.objectUrl(k), { method: "GET", headers });
    if (res.status === 404) throw new ObjectNotFoundError(this.name, k);
    if (!res.ok) await this.client.throwForStatus(res);
    return Buffer.from(await res.arrayBuffer());
  }

  getUrl(key: string, options: GetUrlOptions = {}): string {
    const k = this.normalizeKey(key);
    if (!options.signed && (options.method ?? "GET") === "GET") return this.objectUrl(k);
    const method = options.method ?? "GET";
    const expires = Math.floor(this.now().getTime() / 1000) + (options.expiresIn ?? 3600);
    // V1 URL signature: sign VERB\n\n\nExpires\nCanonicalizedResource.
    const resource = `/${this.bucket()}/${this.normalizeKey(k)}`;
    const stringToSign = `${method}\n\n\n${expires}\n${resource}`;
    const signature = createHmac("sha1", this.secret()).update(stringToSign, "utf8").digest("base64");
    const qs = new URLSearchParams({
      OSSAccessKeyId: this.accessKeyId(),
      Expires: String(expires),
      Signature: signature,
    });
    if (options.responseContentType) qs.set("response-content-type", options.responseContentType);
    return `${this.objectUrl(k)}?${qs.toString()}`;
  }

  async list(prefix?: string, options: ListOptions = {}): Promise<ListResult> {
    const query: Record<string, string | number | undefined> = {
      prefix: prefix ? this.normalizeKey(prefix) : undefined,
      "max-keys": options.limit,
      marker: options.cursor,
      delimiter: options.delimiter,
    };
    const headers: Record<string, string> = {};
    this.sign("GET", "", headers);
    const url = this.client.buildUrl(`${this.host}/`, query);
    const xml = await this.client.text(url, { method: "GET", headers });
    const objects: ObjectSummary[] = xmlBlocks(xml, "Contents").map((block) => {
      const modified = xmlText(block, "LastModified");
      return {
        key: xmlText(block, "Key") ?? "",
        size: Number(xmlText(block, "Size") ?? 0),
        etag: xmlText(block, "ETag")?.replace(/^"|"$/g, ""),
        lastModified: modified ? new Date(modified) : undefined,
      };
    });
    const prefixes = xmlBlocks(xml, "CommonPrefixes")
      .map((b) => xmlText(b, "Prefix"))
      .filter((p): p is string => Boolean(p));
    const truncated = xmlText(xml, "IsTruncated") === "true";
    const cursor = xmlText(xml, "NextMarker");
    return { objects, prefixes, cursor: truncated ? cursor : undefined, hasMore: truncated };
  }

  override async copy(sourceKey: string, destKey: string): Promise<UploadResult> {
    const dest = this.normalizeKey(destKey);
    const headers: Record<string, string> = {
      "x-oss-copy-source": `/${this.bucket()}/${this.normalizeKey(sourceKey)}`,
    };
    this.sign("PUT", dest, headers);
    const xml = await this.client.text(this.objectUrl(dest), { method: "PUT", headers });
    return {
      key: dest,
      provider: this.name,
      etag: xmlText(xml, "ETag")?.replace(/^"|"$/g, ""),
      contentType: contentTypeForName(dest),
      metadata: {},
      raw: xml,
    };
  }

  // ─── multipart ────────────────────────────────────────────────────────────

  override async createMultipartUpload(
    key: string,
    options: MultipartUploadOptions = {},
  ): Promise<MultipartUpload> {
    const k = this.normalizeKey(key);
    const headers: Record<string, string> = { "content-type": options.contentType ?? this.inferContentType({ key: k }) };
    this.sign("POST", k, headers, headers["content-type"], ["uploads"]);
    const xml = await this.client.text(`${this.objectUrl(k)}?uploads`, { method: "POST", headers });
    const uploadId = xmlText(xml, "UploadId");
    if (!uploadId) throw new ProviderApiError(this.name, "Multipart init returned no UploadId.", { raw: xml });
    return { key: k, uploadId, provider: this.name };
  }

  override async uploadPart(
    upload: MultipartUpload,
    partNumber: number,
    body: UploadBody,
  ): Promise<UploadedPart> {
    const buf = await bodyToBuffer(body);
    const headers: Record<string, string> = { "content-length": String(buf.length) };
    this.sign("PUT", upload.key, headers, undefined, [`partNumber=${partNumber}`, `uploadId=${upload.uploadId}`]);
    const url = this.client.buildUrl(this.objectUrl(upload.key), { partNumber, uploadId: upload.uploadId });
    const res = await this.client.send(url, { method: "PUT", headers, body: buf });
    const etag = res.headers.get("etag")?.replace(/^"|"$/g, "");
    if (!etag) throw new ProviderApiError(this.name, `Part ${partNumber} returned no ETag.`);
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
        .map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${encodeXmlEntities(`"${p.etag}"`)}</ETag></Part>`)
        .join("") +
      `</CompleteMultipartUpload>`;
    const headers: Record<string, string> = {
      "content-type": "application/xml",
      "content-length": String(Buffer.byteLength(xmlBody)),
    };
    this.sign("POST", upload.key, headers, "application/xml", [`uploadId=${upload.uploadId}`]);
    const url = this.client.buildUrl(this.objectUrl(upload.key), { uploadId: upload.uploadId });
    const xml = await this.client.text(url, { method: "POST", headers, body: xmlBody });
    return {
      key: upload.key,
      provider: this.name,
      etag: xmlText(xml, "ETag")?.replace(/^"|"$/g, ""),
      metadata: {},
      raw: xml,
    };
  }

  override async abortMultipartUpload(upload: MultipartUpload): Promise<void> {
    const headers: Record<string, string> = {};
    this.sign("DELETE", upload.key, headers, undefined, [`uploadId=${upload.uploadId}`]);
    const url = this.client.buildUrl(this.objectUrl(upload.key), { uploadId: upload.uploadId });
    await this.client.send(url, { method: "DELETE", headers });
  }

  override native(): { provider: string; http: HttpClient; bucket: string } {
    return { provider: this.name, http: this.client, bucket: this.bucket() };
  }

  // ─── OSS Signature V1 ─────────────────────────────────────────────────────

  /**
   * Compute the OSS V1 `Authorization` header and set it on `headers`.
   * stringToSign = VERB\nContent-MD5\nContent-Type\nDate\nCanonicalizedOSSHeaders
   *   + CanonicalizedResource, signed HMAC-SHA1 with the access-key secret.
   * `subresources` are the signed query sub-resources (uploads, uploadId, …).
   */
  private sign(
    method: string,
    key: string,
    headers: Record<string, string>,
    contentType?: string,
    subresources: string[] = [],
  ): void {
    const date = this.now().toUTCString();
    headers["date"] = date;

    const ossHeaders = Object.entries(headers)
      .filter(([k]) => k.toLowerCase().startsWith("x-oss-"))
      .map(([k, v]) => [k.toLowerCase(), v.trim()] as const)
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([k, v]) => `${k}:${v}\n`)
      .join("");

    // CanonicalizedResource: /bucket/key plus sorted signed sub-resources.
    let resource = `/${this.bucket()}/${key ? this.normalizeKey(key) : ""}`;
    if (subresources.length) {
      resource += `?${[...subresources].sort().join("&")}`;
    }

    const stringToSign = [method.toUpperCase(), "", contentType ?? "", date, `${ossHeaders}${resource}`].join("\n");
    const signature = createHmac("sha1", this.secret()).update(stringToSign, "utf8").digest("base64");
    headers["authorization"] = `OSS ${this.accessKeyId()}:${signature}`;
  }
}

/** Accept "cn-hangzhou" or "oss-cn-hangzhou"; the host wants the "oss-…" form. */
function normalizeRegion(region: string): string {
  return region.startsWith("oss-") ? region : `oss-${region}`;
}

function encodePath(key: string): string {
  return key.split("/").map(encodeURIComponent).join("/");
}
