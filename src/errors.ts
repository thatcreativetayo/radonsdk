/**
 * Typed errors thrown across the payments SDK. Each carries a stable `code`
 * string so consumers branch on failure kind without matching message text —
 * the same contract as `@radonsdk/auth`'s `RadonError`.
 */

export type PaymentErrorCode =
  | "invalid_config"
  | "provider_not_found"
  | "provider_not_configured"
  | "license_required"
  | "license_invalid"
  | "unsupported_operation"
  | "authentication_failed"
  | "charge_failed"
  | "refund_failed"
  | "subscription_failed"
  | "provider_error"
  | "network_error"
  | "webhook_signature_invalid"
  | "webhook_unhandled"
  | "coupon_not_found"
  | "coupon_invalid"
  | "coupon_expired"
  | "coupon_limit_reached"
  | "currency_mismatch";

export class PaymentError extends Error {
  readonly code: PaymentErrorCode;
  constructor(code: PaymentErrorCode, message: string) {
    super(message);
    this.name = "PaymentError";
    this.code = code;
    // Restore prototype chain for instanceof across transpile targets.
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** Misconfiguration caught before any network call (missing keys, bad options). */
export class InvalidConfigError extends PaymentError {
  constructor(message: string) {
    super("invalid_config", message);
    this.name = "InvalidConfigError";
  }
}

/** A provider slug was requested that isn't registered (built-in or via `registerProvider`). */
export class ProviderNotFoundError extends PaymentError {
  constructor(slug: string, known: string[]) {
    super(
      "provider_not_found",
      `Unknown payment provider "${slug}". ` +
        (known.length
          ? `Registered providers: ${known.join(", ")}.`
          : `No providers are registered yet.`) +
        ` Register a custom one with registerProvider("${slug}", loader).`,
    );
    this.name = "ProviderNotFoundError";
  }
}

/** A provider was used that the app never enabled in its config. */
export class ProviderNotConfiguredError extends PaymentError {
  constructor(slug: string) {
    super(
      "provider_not_configured",
      `The "${slug}" provider is not configured. Add it to the RadonPayments \`providers\` config.`,
    );
    this.name = "ProviderNotConfiguredError";
  }
}

const PRO_BUY_URL = "https://radonsdk.xyz/pricing";

/**
 * A Pro-tier provider was used without a verified Radon Pro license. Only the
 * free providers (stripe, paystack, paypal, opay, bachs) work without one — see
 * {@link FREE_PROVIDERS}. Set `licenseKey` in the RadonPayments config and call
 * `await payments.init()` to unlock the rest. Mirrors `@radonsdk/auth`'s gate.
 */
export class LicenseRequiredError extends PaymentError {
  constructor(feature: string) {
    super(
      "license_required",
      `"${feature}" is a Radon Pro provider and requires a license. ` +
        `Set \`licenseKey\` in the RadonPayments config and call \`await payments.init()\`. ` +
        `Get a license at ${PRO_BUY_URL}.`,
    );
    this.name = "LicenseRequiredError";
  }
}

/** The configured license key could not be verified (invalid/revoked/unreachable — fail closed). */
export class LicenseInvalidError extends PaymentError {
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
 * A provider was asked to do something it genuinely can't (e.g. recurring
 * subscriptions on a one-time crypto invoice provider). This is surfaced
 * explicitly — never a silent `throw new Error("not implemented")` — and is
 * always reflected in the provider's {@link ProviderCapabilities}.
 */
export class UnsupportedOperationError extends PaymentError {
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

/** Provider rejected the credentials (bad/expired API key, wrong mode). */
export class AuthenticationError extends PaymentError {
  readonly provider: string;
  constructor(provider: string, message?: string) {
    super(
      "authentication_failed",
      message ??
        `The "${provider}" provider rejected the credentials. ` +
          `Check the RADON_${provider.toUpperCase()}_* env vars and that \`mode\` matches the key.`,
    );
    this.name = "AuthenticationError";
    this.provider = provider;
  }
}

/**
 * An error returned by a provider's API (declined charge, invalid request, 5xx).
 * Carries the HTTP status, the provider's own error code/message, and the raw
 * response body as an escape hatch for debugging.
 */
export class ProviderApiError extends PaymentError {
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
      code?: PaymentErrorCode;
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
export class NetworkError extends PaymentError {
  readonly provider: string;
  override readonly cause?: unknown;
  constructor(provider: string, cause?: unknown) {
    super("network_error", `[${provider}] Network request failed: ${String(cause)}`);
    this.name = "NetworkError";
    this.provider = provider;
    this.cause = cause;
  }
}

/** A webhook signature did not verify — the payload is untrusted; reject it. */
export class WebhookSignatureError extends PaymentError {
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

// ─── Coupon engine errors ───────────────────────────────────────────────────

export class CouponNotFoundError extends PaymentError {
  constructor(code: string) {
    super("coupon_not_found", `No coupon found for code "${code}".`);
    this.name = "CouponNotFoundError";
  }
}

export class CouponInvalidError extends PaymentError {
  constructor(message: string) {
    super("coupon_invalid", message);
    this.name = "CouponInvalidError";
  }
}

export class CouponExpiredError extends PaymentError {
  constructor(code: string) {
    super("coupon_expired", `Coupon "${code}" has expired.`);
    this.name = "CouponExpiredError";
  }
}

export class CouponLimitReachedError extends PaymentError {
  constructor(code: string) {
    super("coupon_limit_reached", `Coupon "${code}" has reached its redemption limit.`);
    this.name = "CouponLimitReachedError";
  }
}

/** A coupon's currency doesn't match the charge currency, and can't be applied. */
export class CurrencyMismatchError extends PaymentError {
  constructor(message: string) {
    super("currency_mismatch", message);
    this.name = "CurrencyMismatchError";
  }
}
