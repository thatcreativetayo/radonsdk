/**
 * @radonsdk/email — one unified, provider-agnostic API for 16 email providers
 * (Western, African, and raw cloud).
 *
 * The core exported here contains no provider code. Adapters are loaded on demand
 * via dynamic import (see the registry) and are also importable directly from
 * `@radonsdk/email/providers/<slug>`. Write `email.send()` once and swap providers
 * via config.
 */

// ─── Top-level SDK (primary API) ────────────────────────────────────────────
export { RadonEmail, createEmail } from "./core/email.js";
export type { OperationOptions } from "./core/email.js";
export type {
  RadonEmailConfig,
  ProviderOptions,
  EventHandler,
  HookErrorHandler,
  LicenseConfig,
} from "./core/config.js";

// ─── Free / Pro tiers + license client ──────────────────────────────────────
export { FREE_PROVIDERS, isProProvider } from "./core/tiers.js";
export type { ProFeature } from "./core/tiers.js";
export { LicenseClient, maskEmail } from "./pro/license.js";
export type { LicenseClientOptions, LicenseStatus } from "./pro/license.js";

// ─── The provider contract (implement this for a bring-your-own provider) ────
export type {
  EmailProvider,
  ProviderCapabilities,
  ProviderConstructor,
  ProviderContext,
} from "./core/provider.js";
export { BaseProvider } from "./core/base-provider.js";
export { registerProvider, hasProvider, knownProviders } from "./core/registry.js";
export type { ProviderLoader } from "./core/registry.js";

// ─── Shared types ─────────────────────────────────────────────────────────
export type {
  Metadata,
  Address,
  Recipients,
  Attachment,
  TemplateRef,
  EmailMessage,
  SendStatus,
  SendResult,
  BatchResult,
  EmailEventType,
  EmailEvent,
  WebhookRequest,
} from "./core/types.js";
export { formatAddress, addressEmail, addressName, toRecipientArray, attachmentBase64, guessContentType } from "./core/types.js";

// ─── Templates ──────────────────────────────────────────────────────────────
export { interpolate, interpolateFields, extractVariables } from "./templates/engine.js";
export {
  InMemoryTemplateStore,
  renderTemplate,
  assertValidTemplate,
} from "./templates/store.js";
export type { EmailTemplate, RenderedTemplate, TemplateStore } from "./templates/store.js";

// ─── Plugin / hook system ─────────────────────────────────────────────────
export { HookRegistry } from "./hooks/registry.js";
export type {
  Plugin,
  LifecycleHooks,
  SendMiddleware,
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
export { signV4 } from "./core/aws-sigv4.js";
export type { AwsCredentials, SignV4Input } from "./core/aws-sigv4.js";

// ─── Errors ─────────────────────────────────────────────────────────────
export {
  EmailError,
  InvalidConfigError,
  ProviderNotFoundError,
  ProviderNotConfiguredError,
  LicenseRequiredError,
  LicenseInvalidError,
  UnsupportedOperationError,
  AuthenticationError,
  ProviderApiError,
  NetworkError,
  SendError,
  WebhookSignatureError,
  TemplateNotFoundError,
  TemplateInvalidError,
  MissingDependencyError,
} from "./errors.js";
export type { EmailErrorCode } from "./errors.js";
