/**
 * Free vs Pro provider tiers.
 *
 * A small set of providers work with no license; every other registered
 * provider is Pro and requires a verified Radon Pro license key (see
 * `src/pro/license.ts` and the gate in `RadonStorage`). This mirrors
 * `@radonsdk/auth` and `@radonsdk/payments`, where a couple of providers are
 * free and the rest are Pro — the split is made explicit here because storage
 * is registry-keyed.
 *
 * Gating is a licensing concern only: Pro adapters are built to the exact same
 * completeness bar as the free ones. Two features — resumable/chunked upload
 * and multi-provider failover — are ALSO Pro-only regardless of which provider
 * they run against (see {@link PRO_FEATURES} and the gates in `RadonStorage`).
 */

/** Provider slugs that work without a Radon Pro license. */
export const FREE_PROVIDERS: ReadonlySet<string> = new Set(["s3", "r2", "local"]);

/** True if `slug` is a Pro-gated provider (anything not in {@link FREE_PROVIDERS}). */
export function isProProvider(slug: string): boolean {
  return !FREE_PROVIDERS.has(slug.toLowerCase());
}

/**
 * Pro-only capabilities that require a license even on a free provider. Uploading
 * a large file to S3 (free) with the unified API is free; doing it via the
 * resumable/multipart path, or putting S3 behind a failover chain, is Pro.
 */
export const PRO_FEATURES = {
  /** Resumable/chunked (multipart) uploads. */
  resumable: "resumable-upload",
  /** Multi-provider failover. */
  failover: "multi-provider-failover",
} as const;

export type ProFeature = (typeof PRO_FEATURES)[keyof typeof PRO_FEATURES];
