/**
 * Free vs Pro provider tiers.
 *
 * A small set of providers work with no license; every other registered
 * provider is Pro and requires a verified Radon Pro license key (see
 * `src/pro/license.ts` and the gate in `RadonPayments`). This mirrors
 * `@radonsdk/auth`, where Google is the one free OAuth provider and the rest are
 * Pro — except payments is registry-keyed, so the split is made explicit here
 * rather than implied by config shape.
 *
 * Gating is a licensing concern only: Pro adapters are built to the exact same
 * completeness bar as the free ones.
 */

/** Provider slugs that work without a Radon Pro license. */
export const FREE_PROVIDERS: ReadonlySet<string> = new Set([
  "stripe",
  "paystack",
  "paypal",
  "opay",
  "bachs",
]);

/** True if `slug` is a Pro-gated provider (anything not in {@link FREE_PROVIDERS}). */
export function isProProvider(slug: string): boolean {
  return !FREE_PROVIDERS.has(slug.toLowerCase());
}
