import { registerBuiltins } from "../builtins.js";
import {
  InvalidConfigError,
  LicenseRequiredError,
  ProviderNotConfiguredError,
  UnsupportedOperationError,
} from "../errors.js";
import { LicenseClient } from "../pro/license.js";
import { runFailover } from "../pro/failover.js";
import { getFetch } from "./http.js";
import { getProviderLoader } from "./registry.js";
import { isProProvider, PRO_FEATURES } from "./tiers.js";
import { bodyToBuffer } from "./base-provider.js";
import type { StorageProvider, ProviderContext } from "./provider.js";
import type { RadonStorageConfig } from "./config.js";
import type {
  GetUrlOptions,
  ListOptions,
  ListResult,
  Mode,
  MultipartUpload,
  MultipartUploadOptions,
  ObjectMetadata,
  UploadBody,
  UploadInput,
  UploadResult,
  UploadedPart,
} from "./types.js";

/** Options accepted by the operation methods to target a specific provider. */
export interface OperationOptions {
  /** Provider slug to use for this call; defaults to the configured default. */
  provider?: string;
}

/** Options for a high-level resumable upload. */
export interface ResumableUploadOptions extends OperationOptions {
  /**
   * Bytes per part. Default 8 MiB. S3-family stores require every part except
   * the last to be ≥ 5 MiB. Ignored when the object is smaller than one part
   * (a single normal upload is used instead).
   */
  partSize?: number;
}

/** Default multipart part size: 8 MiB (comfortably above the S3 5 MiB floor). */
const DEFAULT_PART_SIZE = 8 * 1024 * 1024;

/**
 * The top-level SDK — the primary public API of `@radonsdk/storage`.
 *
 * Configure the providers you use; call `upload()` / `getUrl()` / `list()` /
 * `delete()` / … against a single unified shape. Switching providers is a config
 * change, never a code change.
 *
 * @example
 * const storage = new RadonStorage({
 *   providers: { s3: { bucket: "uploads", region: "us-east-1" } }, // creds from RADON_S3_*
 *   defaultProvider: "s3",
 * });
 *
 * const { key, url } = await storage.upload({ key: "avatars/ada.png", path: "./ada.png" });
 * const signed = await storage.getUrl("avatars/ada.png", { signed: true, expiresIn: 3600 });
 *
 * // Same code, different provider:
 * await storage.upload({ key: "avatars/ada.png", body: buf }, { provider: "r2" });
 */
export class RadonStorage {
  private readonly config: RadonStorageConfig;
  private readonly mode: Mode;
  private readonly fetchImpl: typeof fetch;
  private readonly clock: () => Date;

  /** Cache of instantiated providers, keyed by slug (lazy-loaded on first use). */
  private readonly instances = new Map<string, Promise<StorageProvider>>();
  private readonly configuredSlugs: string[];
  /** The failover chain (Pro feature), lowercased, or undefined when not set. */
  private readonly failoverChain?: string[];

  /** Pro-license state. `proConfigured` is true when a license is required. */
  private readonly licenseClient?: LicenseClient;
  private readonly proConfigured: boolean;
  private licensed = false;

  constructor(config: RadonStorageConfig) {
    // Ensure the built-in adapters are registered before any provider resolves.
    // Custom registrations via registerProvider() still take precedence.
    registerBuiltins();

    this.config = config;
    this.mode = config.mode ?? "test";
    this.fetchImpl = getFetch(config.fetch);
    this.clock = config.now ?? (() => new Date());

    this.configuredSlugs = Object.keys(config.providers).map((s) => s.toLowerCase());
    if (this.configuredSlugs.length === 0) {
      throw new InvalidConfigError(
        "No providers configured. Add at least one to the `providers` config, e.g. { s3: {} }.",
      );
    }

    if (config.failover && config.failover.length > 0) {
      this.failoverChain = config.failover.map((s) => s.toLowerCase());
      for (const slug of this.failoverChain) {
        if (!this.configuredSlugs.includes(slug)) {
          throw new InvalidConfigError(
            `failover provider "${slug}" is not in the configured providers (${this.configuredSlugs.join(", ")}).`,
          );
        }
      }
    }

    // A Radon Pro license is required when any configured provider is Pro-gated,
    // OR when a failover chain is configured (failover is itself a Pro feature).
    // Resumable upload is also Pro but is gated per-call, since it can't be known
    // at construction time.
    this.proConfigured =
      this.configuredSlugs.some(isProProvider) || this.failoverChain !== undefined;

    // Create a license client whenever a key is available — this also lets a
    // free-only setup unlock per-call Pro features (resumable) with a license.
    const licenseKey = config.license?.key ?? config.licenseKey ?? process.env.RADON_LICENSE_KEY;
    if (licenseKey) {
      this.licenseClient = new LicenseClient({
        licenseKey,
        verifyUrl: config.license?.verifyUrl,
        watermark: config.license?.watermark,
        fetch: config.license?.fetch ?? config.fetch,
      });
    }
  }

  /** Slugs of every configured provider (lowercased). */
  get configuredProviders(): string[] {
    return [...this.configuredSlugs];
  }

  /** The provider used when a call doesn't name one. */
  get defaultProvider(): string {
    const explicit = this.config.defaultProvider?.toLowerCase();
    if (explicit) {
      if (!this.configuredSlugs.includes(explicit)) {
        throw new InvalidConfigError(
          `defaultProvider "${explicit}" is not in the configured providers (${this.configuredSlugs.join(", ")}).`,
        );
      }
      return explicit;
    }
    // With a failover chain, the head of the chain is the natural default.
    if (this.failoverChain && this.failoverChain[0]) return this.failoverChain[0];
    if (this.configuredSlugs.length === 1) return this.configuredSlugs[0]!;
    throw new InvalidConfigError(
      `Several providers are configured (${this.configuredSlugs.join(", ")}) but no \`defaultProvider\`. ` +
        `Set one, or pass { provider } to each call.`,
    );
  }

  /**
   * Verify the Pro license (if required), then eagerly load and initialize every
   * configured provider (validating credentials and running each adapter's
   * `init()`). Call this at boot to fail fast.
   *
   * Throws {@link LicenseRequiredError} if a Pro provider/feature is configured
   * without a license key, or {@link LicenseInvalidError} if verification fails.
   * Free-only setups need no license and may skip `init()` (providers load lazily).
   */
  async init(): Promise<void> {
    if (this.proConfigured && !this.licenseClient) {
      throw new LicenseRequiredError(this.firstProSlug());
    }
    if (this.licenseClient) {
      await this.licenseClient.verify(); // throws LicenseInvalidError on failure
      this.licensed = true;
    }
    await Promise.all(this.configuredSlugs.map((slug) => this.provider(slug)));
  }

  /** Whether the Pro tier is unlocked (a valid license was confirmed in init()). */
  get isLicensed(): boolean {
    return this.licensed;
  }

  /** The first configured Pro provider slug (for a clear error message). */
  private firstProSlug(): string {
    if (this.failoverChain) return PRO_FEATURES.failover;
    return this.configuredSlugs.find(isProProvider) ?? "pro";
  }

  /** Guard used by Pro-only features (resumable upload, failover). */
  private assertLicensed(feature: string): void {
    if (!this.licensed) throw new LicenseRequiredError(feature);
  }

  /**
   * Get (lazy-load, construct, `init()`, and cache) a configured provider by
   * slug. The adapter module is only imported the first time it's needed. Pro
   * providers require a license verified via `init()` — see {@link isProProvider}.
   */
  provider(slug?: string): Promise<StorageProvider> {
    const key = (slug ?? this.defaultProvider).toLowerCase();
    if (!this.configuredSlugs.includes(key)) throw new ProviderNotConfiguredError(key);
    // Gate: Pro providers only resolve once a license has been verified in init().
    if (isProProvider(key) && !this.licensed) throw new LicenseRequiredError(key);

    const existing = this.instances.get(key);
    if (existing) return existing;

    const created = this.loadProvider(key);
    this.instances.set(key, created);
    return created;
  }

  private async loadProvider(slug: string): Promise<StorageProvider> {
    const loader = getProviderLoader(slug);
    const Ctor = await loader();
    const context: ProviderContext = {
      mode: this.mode,
      options: (this.config.providers[slug] ?? {}) as Record<string, unknown>,
      fetch: this.fetchImpl,
      now: this.clock,
    };
    const instance = new Ctor(context);
    if (instance.init) await instance.init();
    return instance;
  }

  /** The provider used for single-target ops (URL/list): explicit, else default/primary. */
  private primary(options: OperationOptions): Promise<StorageProvider> {
    return this.provider(options.provider);
  }

  /**
   * Run a write/read op against the resolved provider — or, when a failover chain
   * is configured (Pro) and no explicit provider was named, against each provider
   * in the chain until one succeeds.
   */
  private async run<T>(
    options: OperationOptions,
    fn: (provider: StorageProvider) => Promise<T>,
  ): Promise<T> {
    if (this.failoverChain && !options.provider) {
      this.assertLicensed(PRO_FEATURES.failover);
      const chain = await Promise.all(this.failoverChain.map((slug) => this.provider(slug)));
      return runFailover(chain, fn);
    }
    return fn(await this.provider(options.provider));
  }

  // ─── unified operations ─────────────────────────────────────────────────

  /** Store an object (bytes/stream/text via `body`, or a local file via `path`). */
  async upload(input: UploadInput, options: OperationOptions = {}): Promise<UploadResult> {
    return this.run(options, (p) => p.upload(input));
  }

  /** Delete an object by key. */
  async delete(key: string, options: OperationOptions = {}): Promise<void> {
    return this.run(options, (p) => p.delete(key));
  }

  /** True if an object exists at `key`. */
  async exists(key: string, options: OperationOptions = {}): Promise<boolean> {
    return this.run(options, (p) => p.exists(key));
  }

  /** Fetch an object's metadata. Throws {@link ObjectNotFoundError} if absent. */
  async getMetadata(key: string, options: OperationOptions = {}): Promise<ObjectMetadata> {
    return this.run(options, (p) => p.getMetadata(key));
  }

  /** Download an object's bytes into memory. Throws {@link ObjectNotFoundError} if absent. */
  async download(key: string, options: OperationOptions = {}): Promise<Buffer> {
    return this.run(options, (p) => p.download(key));
  }

  /**
   * Build a URL for `key` — a signed, time-limited URL with `{ signed: true }`,
   * or a plain public URL otherwise. Uses the primary provider (URL generation
   * doesn't fail over).
   */
  async getUrl(key: string, options: GetUrlOptions & OperationOptions = {}): Promise<string> {
    const { provider: slug, ...urlOptions } = options;
    const provider = await this.primary({ provider: slug });
    return provider.getUrl(key, urlOptions);
  }

  /** List objects under `prefix`, paginated. Uses the primary provider. */
  async list(
    prefix?: string,
    options: ListOptions & OperationOptions = {},
  ): Promise<ListResult> {
    const { provider: slug, ...listOptions } = options;
    const provider = await this.primary({ provider: slug });
    return provider.list(prefix, listOptions);
  }

  /** Copy an object server-side (no byte round-trip). Throws if unsupported. */
  async copy(
    sourceKey: string,
    destKey: string,
    options: OperationOptions = {},
  ): Promise<UploadResult> {
    return this.run(options, (p) => {
      if (!p.copy) throw new UnsupportedOperationError(p.name, "copy");
      return p.copy(sourceKey, destKey);
    });
  }

  // ─── resumable / chunked upload (Pro feature) ─────────────────────────────

  /**
   * Upload a large object in parts (resumable/chunked). **Pro feature.**
   *
   * Orchestrates the provider's multipart primitives: it starts a multipart
   * upload, sends each `partSize` chunk, and completes — aborting the upload if
   * any part fails, so no half-finished object is left behind. Objects smaller
   * than one part fall back to a single normal `upload()`.
   */
  async uploadResumable(
    input: UploadInput,
    options: ResumableUploadOptions = {},
  ): Promise<UploadResult> {
    this.assertLicensed(PRO_FEATURES.resumable);
    const provider = await this.primary(options);
    if (!provider.capabilities.multipart) {
      throw new UnsupportedOperationError(
        provider.name,
        "resumable-upload",
        "This provider has no multipart API. Use upload() instead, or switch providers.",
      );
    }

    const partSize = options.partSize ?? DEFAULT_PART_SIZE;
    const bytes = await resolveToBuffer(input);

    // Small enough to send in one shot — no multipart overhead.
    if (bytes.length <= partSize) {
      return provider.upload({ ...input, body: bytes, path: undefined });
    }

    const mpOptions: MultipartUploadOptions = {
      contentType: input.contentType,
      cacheControl: input.cacheControl,
      contentDisposition: input.contentDisposition,
      acl: input.acl,
      metadata: input.metadata,
      providerOptions: input.providerOptions,
    };
    const upload = await provider.createMultipartUpload!(input.key, mpOptions);
    try {
      const parts: UploadedPart[] = [];
      let partNumber = 1;
      for (let offset = 0; offset < bytes.length; offset += partSize) {
        const chunk = bytes.subarray(offset, Math.min(offset + partSize, bytes.length));
        parts.push(await provider.uploadPart!(upload, partNumber, chunk));
        partNumber++;
      }
      return await provider.completeMultipartUpload!(upload, parts);
    } catch (error) {
      // Best-effort cleanup; surface the original failure, not the abort's.
      try {
        await provider.abortMultipartUpload!(upload);
      } catch {
        /* ignore */
      }
      throw error;
    }
  }

  // ─── low-level multipart passthrough (Pro feature) ────────────────────────
  // For manual/browser-driven part uploads where the caller controls chunking.

  /** Begin a multipart upload. **Pro feature.** */
  async createMultipartUpload(
    key: string,
    options: MultipartUploadOptions & OperationOptions = {},
  ): Promise<MultipartUpload> {
    this.assertLicensed(PRO_FEATURES.resumable);
    const { provider: slug, ...mpOptions } = options;
    const provider = await this.primary({ provider: slug });
    if (!provider.createMultipartUpload) {
      throw new UnsupportedOperationError(provider.name, "createMultipartUpload");
    }
    return provider.createMultipartUpload(key, mpOptions);
  }

  /** Upload one part of a multipart upload. **Pro feature.** */
  async uploadPart(
    upload: MultipartUpload,
    partNumber: number,
    body: UploadBody,
  ): Promise<UploadedPart> {
    this.assertLicensed(PRO_FEATURES.resumable);
    const provider = await this.provider(upload.provider);
    if (!provider.uploadPart) {
      throw new UnsupportedOperationError(provider.name, "uploadPart");
    }
    return provider.uploadPart(upload, partNumber, body);
  }

  /** Complete a multipart upload, assembling its parts. **Pro feature.** */
  async completeMultipartUpload(
    upload: MultipartUpload,
    parts: UploadedPart[],
  ): Promise<UploadResult> {
    this.assertLicensed(PRO_FEATURES.resumable);
    const provider = await this.provider(upload.provider);
    if (!provider.completeMultipartUpload) {
      throw new UnsupportedOperationError(provider.name, "completeMultipartUpload");
    }
    return provider.completeMultipartUpload(upload, parts);
  }

  /** Abort a multipart upload, discarding uploaded parts. **Pro feature.** */
  async abortMultipartUpload(upload: MultipartUpload): Promise<void> {
    this.assertLicensed(PRO_FEATURES.resumable);
    const provider = await this.provider(upload.provider);
    if (!provider.abortMultipartUpload) {
      throw new UnsupportedOperationError(provider.name, "abortMultipartUpload");
    }
    return provider.abortMultipartUpload(upload);
  }

  // ─── escape hatch ─────────────────────────────────────────────────────────

  /**
   * The underlying native client for a provider — its low-level signer/HTTP
   * client and resolved endpoint config — for anything the unified API doesn't
   * cover. Loads the provider if needed.
   */
  async native(slug?: string): Promise<unknown> {
    const provider = await this.provider(slug);
    return provider.native();
  }
}

/** Convenience factory. Equivalent to `new RadonStorage(config)`. */
export function createStorage(config: RadonStorageConfig): RadonStorage {
  return new RadonStorage(config);
}

/** Resolve an UploadInput's body/path to a Buffer (facade-side, for chunking). */
async function resolveToBuffer(input: UploadInput): Promise<Buffer> {
  if (input.body !== undefined && input.path !== undefined) {
    throw new InvalidConfigError("Provide EITHER `body` or `path` to upload, not both.");
  }
  if (input.path !== undefined) {
    const { readFile } = await import("node:fs/promises");
    return readFile(input.path);
  }
  if (input.body === undefined) {
    throw new InvalidConfigError("Nothing to upload — set `body` or `path`.");
  }
  return bodyToBuffer(input.body);
}
