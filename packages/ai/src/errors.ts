/**
 * Typed errors thrown across the AI SDK. Each carries a stable `code` string so
 * consumers branch on failure kind without matching message text — the same
 * contract as `@radonsdk/auth`'s `RadonError` and `@radonsdk/payments`'
 * `PaymentError`.
 */

export type AIErrorCode =
  | "invalid_config"
  | "provider_not_found"
  | "provider_not_configured"
  | "license_required"
  | "license_invalid"
  | "unsupported_operation"
  | "authentication_failed"
  | "rate_limited"
  | "context_length_exceeded"
  | "content_filtered"
  | "provider_error"
  | "network_error"
  | "invalid_tool_arguments"
  | "stream_error"
  | "native_client_unavailable";

export class AIError extends Error {
  readonly code: AIErrorCode;
  constructor(code: AIErrorCode, message: string) {
    super(message);
    this.name = "AIError";
    this.code = code;
    // Restore prototype chain for instanceof across transpile targets.
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** Misconfiguration caught before any network call (missing options, empty providers). */
export class InvalidConfigError extends AIError {
  constructor(message: string) {
    super("invalid_config", message);
    this.name = "InvalidConfigError";
  }
}

/** A provider slug was requested that isn't registered (built-in or via `registerProvider`). */
export class ProviderNotFoundError extends AIError {
  constructor(slug: string, known: string[]) {
    super(
      "provider_not_found",
      `Unknown AI provider "${slug}". ` +
        (known.length
          ? `Registered providers: ${known.join(", ")}.`
          : `No providers are registered yet.`) +
        ` Register a custom one with registerProvider("${slug}", loader).`,
    );
    this.name = "ProviderNotFoundError";
  }
}

/** A provider was used that the app never enabled in its config. */
export class ProviderNotConfiguredError extends AIError {
  constructor(slug: string) {
    super(
      "provider_not_configured",
      `The "${slug}" provider is not configured. Add it to the RadonAI \`providers\` config.`,
    );
    this.name = "ProviderNotConfiguredError";
  }
}

const PRO_BUY_URL = "https://radonsdk.xyz/pricing";

/**
 * A Pro-tier provider OR a Pro-gated feature (embeddings, vision, structured
 * output, fallback chains) was used without a verified Radon Pro license. The
 * three free providers (openai, anthropic, groq) do chat + streaming +
 * tool-calling with no license — see {@link FREE_PROVIDERS} and
 * {@link PRO_FEATURES}. Set `licenseKey` in the RadonAI config and call
 * `await ai.init()` to unlock the rest. Mirrors `@radonsdk/auth`'s gate.
 */
export class LicenseRequiredError extends AIError {
  constructor(feature: string) {
    super(
      "license_required",
      `"${feature}" is a Radon Pro capability and requires a license. ` +
        `Set \`licenseKey\` in the RadonAI config and call \`await ai.init()\`. ` +
        `Get a license at ${PRO_BUY_URL}.`,
    );
    this.name = "LicenseRequiredError";
  }
}

/** The configured license key could not be verified (invalid/revoked/unreachable — fail closed). */
export class LicenseInvalidError extends AIError {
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
 * A provider was asked to do something it genuinely can't (e.g. embeddings on a
 * chat-only provider, or vision on a text-only one). This is surfaced explicitly
 * — never a silent `throw new Error("not implemented")` — and is always reflected
 * in the provider's {@link ProviderCapabilities}.
 */
export class UnsupportedOperationError extends AIError {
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

/** Provider rejected the credentials (bad/expired API key). */
export class AuthenticationError extends AIError {
  readonly provider: string;
  constructor(provider: string, message?: string) {
    super(
      "authentication_failed",
      message ??
        `The "${provider}" provider rejected the credentials. ` +
          `Check the RADON_${provider.toUpperCase()}_* env vars or the provider config.`,
    );
    this.name = "AuthenticationError";
    this.provider = provider;
  }
}

/**
 * An error returned by a provider's API (bad request, model not found, 5xx).
 * Carries the HTTP status, the provider's own error code/message, and the raw
 * response body as an escape hatch for debugging.
 */
export class ProviderApiError extends AIError {
  readonly provider: string;
  /** HTTP status, when the failure came from an HTTP response. */
  readonly status?: number;
  /** The provider's own machine error code, if it returned one. */
  readonly providerCode?: string;
  /** The raw provider response body (parsed JSON or text). */
  readonly raw?: unknown;
  constructor(
    provider: string,
    message: string,
    options: {
      code?: AIErrorCode;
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

/** Provider signalled a rate limit (HTTP 429). */
export class RateLimitError extends AIError {
  readonly provider: string;
  /** Seconds until the caller may retry, when the provider reports it. */
  readonly retryAfterSec?: number;
  constructor(provider: string, retryAfterSec?: number) {
    super(
      "rate_limited",
      `[${provider}] Rate limit exceeded.` +
        (retryAfterSec ? ` Retry in ${retryAfterSec}s.` : ""),
    );
    this.name = "RateLimitError";
    this.provider = provider;
    this.retryAfterSec = retryAfterSec;
  }
}

/** The request exceeded the model's context window. */
export class ContextLengthExceededError extends AIError {
  readonly provider: string;
  constructor(provider: string, message?: string) {
    super(
      "context_length_exceeded",
      `[${provider}] ${message ?? "The request exceeds the model's maximum context length."}`,
    );
    this.name = "ContextLengthExceededError";
    this.provider = provider;
  }
}

/** A network/transport failure reaching a provider (DNS, timeout, TLS, aborted). */
export class NetworkError extends AIError {
  readonly provider: string;
  override readonly cause?: unknown;
  constructor(provider: string, cause?: unknown) {
    super("network_error", `[${provider}] Network request failed: ${String(cause)}`);
    this.name = "NetworkError";
    this.provider = provider;
    this.cause = cause;
  }
}

/** A model returned tool-call arguments that could not be parsed as a JSON object. Carries the raw string. */
export class InvalidToolArgumentsError extends AIError {
  readonly provider: string;
  readonly toolName: string;
  /** The raw arguments string the model produced, for debugging/repair. */
  readonly rawArguments: string;
  constructor(provider: string, toolName: string, rawArguments: string) {
    super(
      "invalid_tool_arguments",
      `[${provider}] The model produced tool arguments for "${toolName}" that are not a valid JSON object. ` +
        `The raw string is available on \`error.rawArguments\`.`,
    );
    this.name = "InvalidToolArgumentsError";
    this.provider = provider;
    this.toolName = toolName;
    this.rawArguments = rawArguments;
  }
}

/** A streaming response broke mid-flight (malformed SSE, transport reset). */
export class StreamError extends AIError {
  readonly provider: string;
  override readonly cause?: unknown;
  constructor(provider: string, message: string, cause?: unknown) {
    super("stream_error", `[${provider}] ${message}`);
    this.name = "StreamError";
    this.provider = provider;
    this.cause = cause;
  }
}

/**
 * The `native()` escape hatch was called but the provider's official SDK isn't
 * installed. Radon never bundles these — they're optional peer dependencies —
 * so the message tells the caller exactly what to install. The always-available
 * `rawClient()` (a preconfigured `fetch` client) needs no dependency.
 */
export class NativeClientUnavailableError extends AIError {
  readonly provider: string;
  readonly packageName: string;
  constructor(provider: string, packageName: string, cause?: unknown) {
    super(
      "native_client_unavailable",
      `The native "${provider}" SDK ("${packageName}") is not installed. ` +
        `Install it to use \`provider.native()\`: \`npm install ${packageName}\`. ` +
        `Or use \`provider.rawClient()\` for a preconfigured fetch client that needs no dependency.` +
        (cause ? ` (${String(cause)})` : ""),
    );
    this.name = "NativeClientUnavailableError";
    this.provider = provider;
    this.packageName = packageName;
  }
}
