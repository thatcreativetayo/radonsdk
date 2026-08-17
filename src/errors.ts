/**
 * Typed errors thrown across the storage SDK. Each carries a stable `code`
 * string so consumers branch on failure kind without matching message text —
 * the same contract as `@radonsdk/auth`'s `RadonError` and
 * `@radonsdk/payments`'s `PaymentError`.
 */

export type StorageErrorCode =
  | "invalid_config"
  | "provider_not_found"
  | "provider_not_configured"
  | "license_required"
  | "license_invalid"
  | "unsupported_operation"
  | "authentication_failed"
  | "object_not_found"
  | "upload_failed"
  | "provider_error"
  | "network_error"
  | "all_providers_failed";

export class StorageError extends Error {
  readonly code: StorageErrorCode;
  constructor(code: StorageErrorCode, message: string) {
    super(message);
    this.name = "StorageError";
    this.code = code;
    // Restore prototype chain for instanceof across transpile targets.
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** Misconfiguration caught before any network call (missing keys, bad options). */
export class InvalidConfigError extends StorageError {
  constructor(message: string) {
    super("invalid_config", message);
    this.name = "InvalidConfigError";
  }
}

/** A provider slug was requested that isn't registered (built-in or via `registerProvider`). */
export class ProviderNotFoundError extends StorageError {
  constructor(slug: string, known: string[]) {
    super(
      "provider_not_found",
      `Unknown storage provider "${slug}". ` +
        (known.length
          ? `Registered providers: ${known.join(", ")}.`
          : `No providers are registered yet.`) +
        ` Register a custom one with registerProvider("${slug}", loader).`,
    );
    this.name = "ProviderNotFoundError";
  }
}

/** A provider was used that the app never enabled in its config. */
export class ProviderNotConfiguredError extends StorageError {
  constructor(slug: string) {
    super(
      "provider_not_configured",
      `The "${slug}" provider is not configured. Add it to the RadonStorage \`providers\` config.`,
    );
    this.name = "ProviderNotConfiguredError";
  }
}

const PRO_BUY_URL = "https://radonsdk.xyz/pricing";

/**
 * A Pro-tier provider (or a Pro-only feature — resumable upload, failover) was
 * used without a verified Radon Pro license. Only the free providers (s3, r2,
 * local) work without one — see {@link FREE_PROVIDERS}. Set `licenseKey` in the
 * RadonStorage config and call `await storage.init()` to unlock the rest.
 * Mirrors `@radonsdk/auth`'s gate.
 */
export class LicenseRequiredError extends StorageError {
  constructor(feature: string) {
    super(
      "license_required",
      `"${feature}" is a Radon Pro capability and requires a license. ` +
        `Set \`licenseKey\` in the RadonStorage config and call \`await storage.init()\`. ` +
        `Get a license at ${PRO_BUY_URL}.`,
    );
    this.name = "LicenseRequiredError";
  }
}

/** The configured license key could not be verified (invalid/revoked/unreachable — fail closed). */
export class LicenseInvalidError extends StorageError {
  constructor(reason: string) {
    super(
      "license_invalid",
      `Your Radon Pro license could not be verified: ${reason}. ` +
        `Check the key, or get one at ${PRO_BUY_URL}.`,
    );
    this.name = "LicenseInvalidError";
  }
}

/**
 * A provider was asked to do something it genuinely can't (e.g. signed URLs on a
 * provider that only serves public objects, or multipart on one with no such
 * API). This is surfaced explicitly — never a silent `throw new Error("not
 * implemented")` — and is always reflected in the provider's
 * {@link StorageCapabilities}.
 */
export class UnsupportedOperationError extends StorageError {
  readonly provider: string;
  readonly operation: string;
  constructor(provider: string, operation: string, hint?: string) {
    super(
      "unsupported_operation",
      `The "${provider}" provider does not support "${operation}".` +
        (hint ? ` ${hint}` : "") +
        ` Check \`provider.capabilities\` before calling, or switch providers.`,
    );
    this.name = "UnsupportedOperationError";
    this.provider = provider;
    this.operation = operation;
  }
}

/** Provider rejected the credentials (bad/expired key, wrong region/endpoint). */
export class AuthenticationError extends StorageError {
  readonly provider: string;
  constructor(provider: string, message?: string) {
    super(
      "authentication_failed",
      message ??
        `The "${provider}" provider rejected the credentials. ` +
          `Check the RADON_${provider.toUpperCase()}_* env vars and the configured region/endpoint.`,
    );
    this.name = "AuthenticationError";
    this.provider = provider;
  }
}

/** The requested object key does not exist (a normalized 404 across providers). */
export class ObjectNotFoundError extends StorageError {
  readonly provider: string;
  readonly key: string;
  constructor(provider: string, key: string) {
    super("object_not_found", `[${provider}] No object found at key "${key}".`);
    this.name = "ObjectNotFoundError";
    this.provider = provider;
    this.key = key;
  }
}

/**
 * An error returned by a provider's API (rejected upload, invalid request, 5xx).
 * Carries the HTTP status, the provider's own error code/message, and the raw
 * response body as an escape hatch for debugging.
 */
export class ProviderApiError extends StorageError {
  readonly provider: string;
  /** HTTP status, when the failure came from an HTTP response. */
  readonly status?: number;
  /** The provider's own machine error code, if it returned one. */
  readonly providerCode?: string;
  /** The raw provider response body (parsed or text). */
  readonly raw?: unknown;
  constructor(
    provider: string,
    message: string,
    options: {
      code?: StorageErrorCode;
      status?: number;
      providerCode?: string;
      raw?: unknown;
    } = {},
  ) {
    super(options.code ?? "provider_error", `[${provider}] ${message}`);
    this.name = "ProviderApiError";
    this.provider = provider;
    this.status = options.status;
    this.providerCode = options.providerCode;
    this.raw = options.raw;
  }
}

/** A network/transport failure reaching a provider (DNS, timeout, TLS). */
export class NetworkError extends StorageError {
  readonly provider: string;
  override readonly cause?: unknown;
  constructor(provider: string, cause?: unknown) {
    super("network_error", `[${provider}] Network request failed: ${String(cause)}`);
    this.name = "NetworkError";
    this.provider = provider;
    this.cause = cause;
  }
}

/**
 * Every provider in a failover chain failed. Carries the individual errors, in
 * the order the providers were tried, so callers can inspect what went wrong
 * where. Failover is a Pro feature (see {@link RadonStorage}).
 */
export class AllProvidersFailedError extends StorageError {
  readonly errors: { provider: string; error: unknown }[];
  constructor(errors: { provider: string; error: unknown }[]) {
    super(
      "all_providers_failed",
      `All ${errors.length} provider(s) failed: ` +
        errors.map((e) => `${e.provider} (${describe(e.error)})`).join("; ") +
        ".",
    );
    this.name = "AllProvidersFailedError";
    this.errors = errors;
  }
}

function describe(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
