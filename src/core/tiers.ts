/**
 * Free vs Pro tiers — two levels.
 *
 * 1. PROVIDER tier: a small set of providers work with no license; every other
 *    registered provider is Pro and requires a verified Radon Pro license key.
 *    This mirrors `@radonsdk/auth` (one free OAuth provider, the rest Pro) and
 *    `@radonsdk/payments` (a handful of free PSPs). The split is explicit here.
 *
 * 2. FEATURE tier: batch sending, template management, and webhook event
 *    normalization are Pro-only *regardless of provider tier* — i.e. even on a
 *    Free provider like Resend, `email.sendBatch(...)`, `email.templates.*`, and
 *    `email.webhooks.handle(...)` require a license. Plain `email.send(...)`
 *    (including free `{{var}}` interpolation) never does. See {@link ProFeature}
 *    and the gate in `RadonEmail`.
 *
 * Gating is a licensing concern only: Pro adapters are built to the exact same
 * completeness bar as the free ones.
 */

/** Provider slugs that work without a Radon Pro license. */
export const FREE_PROVIDERS: ReadonlySet<string> = new Set(["resend", "sendgrid", "smtp"]);

/** True if `slug` is a Pro-gated provider (anything not in {@link FREE_PROVIDERS}). */
export function isProProvider(slug: string): boolean {
  return !FREE_PROVIDERS.has(slug.toLowerCase());
}

/** The Pro-only features, gated regardless of which provider is in use. */
export type ProFeature = "batch sending" | "template management" | "webhook normalization";
