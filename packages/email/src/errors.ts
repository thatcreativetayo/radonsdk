/**
 * Typed errors thrown across the email SDK. Each carries a stable `code` string
 * so consumers branch on failure kind without matching message text — the same
 * contract as `@radonsdk/auth` and `@radonsdk/payments`.
 */

export type EmailErrorCode =
  | "invalid_config"
  | "provider_not_found"
  | "provider_not_configured"
  | "license_required"
  | "license_invalid"
  | "unsupported_operation"
  | "authentication_failed"
  | "send_failed"
  | "batch_failed"
  | "provider_error"
  | "network_error"
  | "webhook_signature_invalid"
  | "template_not_found"
  | "template_invalid"
  | "missing_dependency";

export class EmailError extends Error {
  readonly code: EmailErrorCode;
  constructor(code: EmailErrorCode, message: string) {
    super(message);
    this.name = "EmailError";
    this.code = code;
    // Restore prototype chain for instanceof across transpile targets.
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** Misconfiguration caught before any network call (missing fields, bad options). */
export class InvalidConfigError extends EmailError {
  constructor(message: string) {
    super("invalid_config", message);
    this.name = "InvalidConfigError";
  }
}

/** A provider slug was requested that isn't registered (built-in or via `registerProvider`). */
export class ProviderNotFoundError extends EmailError {
  constructor(slug: string, known: string[]) {
    super(
      "provider_not_found",
      `Unknown email provider "${slug}". ` +
        (known.length
          ? `Registered providers: ${known.join(", ")}.`
          : `No providers are registered yet.`) +
        ` Register a custom one with registerProvider("${slug}", loader).`,
    );
    this.name = "ProviderNotFoundError";
  }
}

/** A provider was used that the app never enabled in its config. */
export class ProviderNotConfiguredError extends EmailError {
  constructor(slug: string) {
    super(
      "provider_not_configured",
      `The "${slug}" provider is not configured. Add it to the RadonEmail \`providers\` config.`,
    );
    this.name = "ProviderNotConfiguredError";
  }
}

const PRO_BUY_URL = "https://radonsdk.xyz/pricing";

/**
 * A Pro-tier provider OR a Pro-only feature was used without a verified Radon
 * Pro license. Only the free providers (resend, sendgrid, smtp) and single
 * `send()` work without one. Batch sending, template management, and webhook
 * normalization are Pro features regardless of provider tier. Set `licenseKey`
 * in the RadonEmail config and call `await email.init()` to unlock them.
 * Mirrors `@radonsdk/auth`'s and `@radonsdk/payments`'s gate.
 */
export class LicenseRequiredError extends EmailError {
  constructor(feature: string) {
    super(
      "license_required",
      `"${feature}" requires a Radon Pro license. ` +
        `Set \`licenseKey\` in the RadonEmail config and call \`await email.init()\`. ` +
        `Get a license at ${PRO_BUY_URL}.`,
    );
    this.name = "LicenseRequiredError";
  }
}

/** The configured license key could not be verified (invalid/revoked/unreachable — fail closed). */
export class LicenseInvalidError extends EmailError {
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
 * A provider was asked to do something it genuinely can't (e.g. native batch on
 * a provider with no bulk endpoint, or webhooks on generic SMTP). Surfaced
 * explicitly — never a silent `throw new Error("not implemented")` — and always
 * reflected in the provider's {@link ProviderCapabilities}.
 */
export class UnsupportedOperationError extends EmailError {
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

/** Provider rejected the credentials (bad/expired API key, wrong region). */
export class AuthenticationError extends EmailError {
  readonly provider: string;
  constructor(provider: string, message?: string) {
    super(
      "authentication_failed",
      message ??
        `The "${provider}" provider rejected the credentials. ` +
          `Check the RADON_${provider.toUpperCase()}_* env vars.`,
    );
    this.name = "AuthenticationError";
    this.provider = provider;
  }
}

/**
 * An error returned by a provider's API (rejected recipient, invalid request,
 * 5xx). Carries the HTTP status, the provider's own error code/message, and the
 * raw response body as an escape hatch for debugging.
 */
export class ProviderApiError extends EmailError {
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
      code?: EmailErrorCode;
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
export class NetworkError extends EmailError {
  readonly provider: string;
  override readonly cause?: unknown;
  constructor(provider: string, cause?: unknown) {
    super("network_error", `[${provider}] Network request failed: ${String(cause)}`);
    this.name = "NetworkError";
    this.provider = provider;
    this.cause = cause;
  }
}

/** A send failed for a reason other than a provider API rejection (e.g. no `from`). */
export class SendError extends EmailError {
  readonly provider?: string;
  override readonly cause?: unknown;
  constructor(message: string, options: { provider?: string; cause?: unknown } = {}) {
    super("send_failed", options.provider ? `[${options.provider}] ${message}` : message);
    this.name = "SendError";
    this.provider = options.provider;
    this.cause = options.cause;
  }
}

/** A webhook signature did not verify — the payload is untrusted; reject it. */
export class WebhookSignatureError extends EmailError {
  readonly provider: string;
  constructor(provider: string, message?: string) {
    super(
      "webhook_signature_invalid",
      message ?? `[${provider}] Webhook signature verification failed.`,
    );
    this.name = "WebhookSignatureError";
    this.provider = provider;
  }
}

/** A template id was referenced that isn't in the template store. */
export class TemplateNotFoundError extends EmailError {
  constructor(id: string) {
    super("template_not_found", `No template found for id "${id}".`);
    this.name = "TemplateNotFoundError";
  }
}

/** A template definition is invalid (e.g. no subject/html/text content). */
export class TemplateInvalidError extends EmailError {
  constructor(message: string) {
    super("template_invalid", message);
    this.name = "TemplateInvalidError";
  }
}

/**
 * An optional peer dependency needed by a provider is not installed (currently
 * only `nodemailer`, for the generic SMTP transport). Every other provider is
 * pure `fetch` and needs nothing extra.
 */
export class MissingDependencyError extends EmailError {
  constructor(pkg: string, provider: string) {
    super(
      "missing_dependency",
      `The "${pkg}" package is required for the ${provider} provider. Run \`npm install ${pkg}\`.`,
    );
    this.name = "MissingDependencyError";
  }
}
