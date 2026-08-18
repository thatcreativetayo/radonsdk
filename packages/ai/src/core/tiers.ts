/**
 * Free vs Pro tiers — two levels of gating, mirroring `@radonsdk/auth` and
 * `@radonsdk/email`.
 *
 * (1) Provider-level: three providers work with no license; the other seven are
 *     Pro and require a verified Radon Pro license key (see `src/pro/license.ts`
 *     and the gate in `RadonAI`).
 *
 * (2) Feature-level: some capabilities are Pro **even on a Free provider** —
 *     embeddings, vision/multimodal input, structured output / JSON mode, and
 *     fallback chains. Free tier still gets the whole core: chat + streaming +
 *     normalized tool-calling. Tool-calling is core, never a Pro upsell.
 *
 * Gating is a licensing concern only: Pro providers and features are built to the
 * exact same completeness bar as the free ones.
 */

/** Provider slugs that work without a Radon Pro license. */
export const FREE_PROVIDERS: ReadonlySet<string> = new Set(["openai", "anthropic", "groq"]);

/** True if `slug` is a Pro-gated provider (anything not in {@link FREE_PROVIDERS}). */
export function isProProvider(slug: string): boolean {
  return !FREE_PROVIDERS.has(slug.toLowerCase());
}

/** Capabilities that require a Pro license regardless of which provider is used. */
export type ProFeature = "embeddings" | "vision" | "structuredOutput" | "fallback";

/** Human-readable labels for the Pro features (used in error messages). */
export const PRO_FEATURES: Readonly<Record<ProFeature, string>> = {
  embeddings: "embeddings",
  vision: "vision / multimodal image input",
  structuredOutput: "structured output / JSON mode",
  fallback: "provider fallback chains",
};
