/**
 * @radonsdk/storage — one unified, provider-agnostic API for 25+ file-storage
 * providers (object storage, CDN/media, self-hosted, dev/local).
 *
 * The core exported here contains no provider code. Adapters are loaded on
 * demand via dynamic import (see the registry) and are also importable directly
 * from `@radonsdk/storage/providers/<slug>`. Write `storage.upload()` once and
 * swap providers via config.
 */

// ─── Top-level SDK (primary API) ────────────────────────────────────────────
export { RadonStorage, createStorage } from "./core/storage.js";
export type {
  OperationOptions,
  ResumableUploadOptions,
} from "./core/storage.js";
export type {
  RadonStorageConfig,
  ProviderOptions,
  LicenseConfig,
} from "./core/config.js";

// ─── Free / Pro tiers + license client ──────────────────────────────────────
export { FREE_PROVIDERS, isProProvider, PRO_FEATURES } from "./core/tiers.js";
export type { ProFeature } from "./core/tiers.js";
export { LicenseClient, maskEmail } from "./pro/license.js";
export type { LicenseClientOptions, LicenseStatus } from "./pro/license.js";
export { runFailover } from "./pro/failover.js";
export type { FailoverAttempt } from "./pro/failover.js";

// ─── The provider contract (implement this for a bring-your-own provider) ────
export type {
  StorageProvider,
  ProviderCapabilities,
  ProviderConstructor,
  ProviderContext,
} from "./core/provider.js";
export { BaseProvider, bodyToBuffer, contentTypeForName } from "./core/base-provider.js";
export { S3CompatibleProvider } from "./core/s3-core.js";
export type { S3Settings, S3EndpointResolution, S3NativeClient } from "./core/s3-core.js";
export { registerProvider, hasProvider, knownProviders } from "./core/registry.js";
export type { ProviderLoader } from "./core/registry.js";

// ─── Shared types ─────────────────────────────────────────────────────────
export type {
  Metadata,
  Mode,
  ObjectAcl,
  UploadBody,
  UploadInput,
  UploadResult,
  ObjectMetadata,
  ObjectSummary,
  GetUrlOptions,
  ListOptions,
  ListResult,
  MultipartUpload,
  MultipartUploadOptions,
  UploadedPart,
} from "./core/types.js";

// ─── SigV4 signer + HTTP + signature helpers (for BYO adapters) ─────────────
export {
  SigV4Signer,
  uriEncode,
  amzDates,
  SIGV4_ALGORITHM,
  UNSIGNED_PAYLOAD,
} from "./core/sigv4.js";
export type {
  SigV4Credentials,
  SigV4SignerOptions,
  SignInput,
  SignResult,
  PresignInput,
} from "./core/sigv4.js";
export { HttpClient, getFetch, safeText, basicAuth } from "./core/http.js";
export type { HttpRequestOptions, HttpMethod, HttpBody } from "./core/http.js";
export { hash, sha256Hex, hmac, hmacBytes, safeEqual } from "./core/signature.js";
export type { HashAlgorithm, HmacAlgorithm, SignatureEncoding } from "./core/signature.js";
export { xmlText, xmlTextAll, xmlBlocks } from "./core/xml.js";

// ─── Errors ─────────────────────────────────────────────────────────────
export {
  StorageError,
  InvalidConfigError,
  ProviderNotFoundError,
  ProviderNotConfiguredError,
  LicenseRequiredError,
  LicenseInvalidError,
  UnsupportedOperationError,
  AuthenticationError,
  ObjectNotFoundError,
  ProviderApiError,
  NetworkError,
  AllProvidersFailedError,
} from "./errors.js";
export type { StorageErrorCode } from "./errors.js";
