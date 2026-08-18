import { createReadStream } from "node:fs";
import { access, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, posix, resolve, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { BaseProvider, contentTypeForName } from "../core/base-provider.js";
import { ObjectNotFoundError, UnsupportedOperationError } from "../errors.js";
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
 * Local filesystem storage.
 *
 * Stores objects as files under a root directory — the zero-setup adapter for
 * local development, tests, and single-node deployments. Object keys map to
 * paths beneath the root (with traversal outside the root refused). It has no
 * signing, so signed/presigned URLs are unsupported; `getUrl` returns a
 * `file://` URL by default, or an HTTP URL under `publicUrl` if you serve the
 * root over a static file server.
 *
 * Options: `root` (or `RADON_LOCAL_ROOT`, default `./.radon-storage`) and an
 * optional `publicUrl` base for `getUrl`.
 *
 * Free tier — no Radon Pro license required.
 */
export class LocalProvider extends BaseProvider {
  readonly name = "local";
  readonly capabilities: ProviderCapabilities = {
    upload: true,
    delete: true,
    publicUrls: true,
    signedUrls: false, // no signing on a filesystem
    presignedUpload: false,
    list: true,
    metadata: true,
    multipart: false,
    copy: true,
  };

  private readonly root: string;
  private readonly publicUrl?: string;

  constructor(ctx: ConstructorParameters<typeof BaseProvider>[0]) {
    super(ctx);
    this.root = resolve(this.option("root") ?? "./.radon-storage");
    this.publicUrl = this.optionalCredential("publicUrl")?.replace(/\/+$/, "");
  }

  /** Create the root directory up front so the first upload doesn't race. */
  async init(): Promise<void> {
    await mkdir(this.root, { recursive: true });
  }

  async upload(input: UploadInput): Promise<UploadResult> {
    const key = this.normalizeKey(input.key);
    const filePath = this.resolveKey(key);
    await mkdir(dirname(filePath), { recursive: true });
    const body = await this.resolveBody(input);
    await writeFile(filePath, body);
    return {
      key,
      provider: this.name,
      size: body.length,
      contentType: this.inferContentType(input),
      url: this.publicUrl ? this.publicObjectUrl(key) : undefined,
      metadata: this.meta(input.metadata),
      raw: { path: filePath },
    };
  }

  async delete(key: string): Promise<void> {
    // rm with force:true is a no-op when the path is missing — delete is idempotent.
    await rm(this.resolveKey(this.normalizeKey(key)), { force: true });
  }

  async exists(key: string): Promise<boolean> {
    try {
      await access(this.resolveKey(this.normalizeKey(key)));
      return true;
    } catch {
      return false;
    }
  }

  async getMetadata(key: string): Promise<ObjectMetadata> {
    const k = this.normalizeKey(key);
    const filePath = this.resolveKey(k);
    let stats;
    try {
      stats = await stat(filePath);
    } catch {
      throw new ObjectNotFoundError(this.name, k);
    }
    return {
      key: k,
      size: stats.size,
      contentType: contentTypeForName(k),
      lastModified: stats.mtime,
      metadata: {},
      raw: { path: filePath, stats },
    };
  }

  async download(key: string): Promise<Buffer> {
    const k = this.normalizeKey(key);
    try {
      return await readFile(this.resolveKey(k));
    } catch {
      throw new ObjectNotFoundError(this.name, k);
    }
  }

  getUrl(key: string, options: GetUrlOptions = {}): string {
    if (options.signed) {
      throw new UnsupportedOperationError(
        this.name,
        "signed-url",
        "The local filesystem adapter cannot sign URLs. Use a `publicUrl` static host, or a cloud provider.",
      );
    }
    const k = this.normalizeKey(key);
    if (this.publicUrl) return this.publicObjectUrl(k);
    return pathToFileURL(this.resolveKey(k)).href;
  }

  async list(prefix?: string, options: ListOptions = {}): Promise<ListResult> {
    const normalizedPrefix = prefix ? this.normalizeKey(prefix) : "";
    const all = await this.walk();
    const matched = all
      .filter((entry) => entry.key.startsWith(normalizedPrefix))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

    // Delimiter grouping: collapse keys sharing a segment up to the delimiter
    // into common prefixes, mirroring S3's "list folders" behavior.
    const prefixes = new Set<string>();
    let objects: ObjectSummary[] = matched;
    if (options.delimiter) {
      objects = [];
      for (const entry of matched) {
        const rest = entry.key.slice(normalizedPrefix.length);
        const idx = rest.indexOf(options.delimiter);
        if (idx === -1) objects.push(entry);
        else prefixes.add(normalizedPrefix + rest.slice(0, idx + options.delimiter.length));
      }
    }

    // Offset-based pagination (cursor is a base64 offset). Fine for a local dev store.
    const start = options.cursor ? Number(Buffer.from(options.cursor, "base64").toString("utf8")) : 0;
    const limit = options.limit ?? 1000;
    const page = objects.slice(start, start + limit);
    const hasMore = start + limit < objects.length;
    const cursor = hasMore ? Buffer.from(String(start + limit)).toString("base64") : undefined;

    return { objects: page, prefixes: [...prefixes], cursor, hasMore };
  }

  override async copy(sourceKey: string, destKey: string): Promise<UploadResult> {
    const src = this.normalizeKey(sourceKey);
    const dest = this.normalizeKey(destKey);
    let body: Buffer;
    try {
      body = await readFile(this.resolveKey(src));
    } catch {
      throw new ObjectNotFoundError(this.name, src);
    }
    const destPath = this.resolveKey(dest);
    await mkdir(dirname(destPath), { recursive: true });
    await writeFile(destPath, body);
    return {
      key: dest,
      provider: this.name,
      size: body.length,
      contentType: contentTypeForName(dest),
      metadata: {},
      raw: { path: destPath },
    };
  }

  /** Native escape hatch: the resolved root and a key→absolute-path resolver. */
  override native(): { provider: string; root: string; resolveKey: (key: string) => string; createReadStream: typeof createReadStream } {
    return {
      provider: this.name,
      root: this.root,
      resolveKey: (key: string) => this.resolveKey(this.normalizeKey(key)),
      createReadStream,
    };
  }

  // ── helpers ─────────────────────────────────────────────────────────────

  /** Resolve a key to an absolute path, refusing anything that escapes the root. */
  private resolveKey(key: string): string {
    const full = resolve(this.root, key);
    const rel = relative(this.root, full);
    if (rel.startsWith("..") || rel.split(sep).includes("..")) {
      throw new UnsupportedOperationError(
        this.name,
        "resolve-key",
        `Key "${key}" escapes the storage root.`,
      );
    }
    return full;
  }

  private publicObjectUrl(key: string): string {
    return `${this.publicUrl}/${key.split("/").map(encodeURIComponent).join("/")}`;
  }

  /** Recursively collect every file under the root, keyed by its posix relative path. */
  private async walk(): Promise<ObjectSummary[]> {
    const out: ObjectSummary[] = [];
    const visit = async (dir: string): Promise<void> => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return; // root doesn't exist yet → empty listing
      }
      for (const entry of entries) {
        const abs = join(dir, entry.name);
        if (entry.isDirectory()) {
          await visit(abs);
        } else if (entry.isFile()) {
          const stats = await stat(abs);
          const key = relative(this.root, abs).split(sep).join(posix.sep);
          out.push({ key, size: stats.size, lastModified: stats.mtime });
        }
      }
    };
    await visit(this.root);
    return out;
  }
}
