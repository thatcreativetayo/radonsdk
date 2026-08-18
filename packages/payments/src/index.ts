/**
 * @radonsdk/payments — one unified, provider-agnostic API for 30+ payment
 * providers (global, African, crypto).
 *
 * The core exported here contains no provider code. Adapters are loaded on
 * demand via dynamic import (see the registry) and are also importable directly
 * from `@radonsdk/payments/providers/<slug>`. Write `payments.charge()` once and
 * swap providers via config.
 */

// ─── Top-level SDK (primary API) ────────────────────────────────────────────
export { RadonPayments, createPayments } from "./core/payments.js";
export type { OperationOptions } from "./core/payments.js";
export type { RadonPaymentsConfig, ProviderOptions, EventHandler, HookErrorHandler, LicenseConfig } from "./core/config.js";

// ─── Free / Pro tiers + license client ──────────────────────────────────────
export { FREE_PROVIDERS, isProProvider } from "./core/tiers.js";
export { LicenseClient, maskEmail } from "./pro/license.js";
export type { LicenseClientOptions, LicenseStatus } from "./pro/license.js";

// ─── The provider contract (implement this for a bring-your-own provider) ────
export type {
  PaymentProvider,
  ProviderCapabilities,
  ProviderConstructor,
  ProviderContext,
  CancelSubscriptionOptions,
} from "./core/provider.js";
export { BaseProvider } from "./core/base-provider.js";
export { registerProvider, hasProvider, knownProviders } from "./core/registry.js";
export type { ProviderLoader } from "./core/registry.js";

// ─── Shared types ─────────────────────────────────────────────────────────
export type {
  Metadata,
  Mode,
  Customer,
  LineItem,
  PaymentMethod,
  PaymentMethodType,
  ChargeInput,
  ChargeStatus,
  ChargeResult,
  AppliedCoupon,
  SubscriptionInput,
  SubscriptionStatus,
  SubscriptionResult,
  BillingInterval,
  RefundInput,
  RefundStatus,
  RefundResult,
  NormalizedEvent,
  NormalizedEventType,
  WebhookRequest,
} from "./core/types.js";

// ─── Money & currency helpers ───────────────────────────────────────────────
export {
  money,
  majorMoney,
  toMinorUnits,
  fromMinorUnits,
  formatMinorUnits,
  currencyExponent,
  isZeroDecimal,
  assertValidCurrencyCode,
} from "./core/money.js";
export type { Money, CryptoAmount } from "./core/money.js";

// ─── Coupon engine ───────────────────────────────────────────────────────
export { CouponEngine, computeDiscount } from "./coupons/engine.js";
export type { DiscountResult } from "./coupons/engine.js";
export { InMemoryCouponStore } from "./coupons/store.js";
export type { Coupon, CouponStore, CouponRedemption, DiscountType } from "./coupons/store.js";

// ─── Plugin / hook system ─────────────────────────────────────────────────
export { HookRegistry } from "./hooks/registry.js";
export type {
  Plugin,
  LifecycleHooks,
  ChargeMiddleware,
  Awaitable,
} from "./hooks/registry.js";

// ─── Webhooks ─────────────────────────────────────────────────────────────
export { WebhookRouter } from "./webhooks/router.js";
export type { HandleWebhookOptions } from "./webhooks/router.js";

// ─── Signature-verification framework (for BYO adapters) ────────────────────
export { hmac, verifyHmac, safeEqual, header, bodyToString } from "./core/signature.js";
export type { HmacAlgorithm, SignatureEncoding } from "./core/signature.js";
export { HttpClient, getFetch, safeText, basicAuth } from "./core/http.js";
export type { HttpRequestOptions } from "./core/http.js";

// ─── Errors ─────────────────────────────────────────────────────────────
export {
  PaymentError,
  InvalidConfigError,
  ProviderNotFoundError,
  ProviderNotConfiguredError,
  LicenseRequiredError,
  LicenseInvalidError,
  UnsupportedOperationError,
  AuthenticationError,
  ProviderApiError,
  NetworkError,
  WebhookSignatureError,
  CouponNotFoundError,
  CouponInvalidError,
  CouponExpiredError,
  CouponLimitReachedError,
  CurrencyMismatchError,
} from "./errors.js";
export type { PaymentErrorCode } from "./errors.js";
