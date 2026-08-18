import { defineConfig } from "tsup";

/**
 * Build config.
 *
 * The core (`index`) contains ZERO provider code — only the `ModelProvider`
 * interface, the registry, the streaming/tool-normalization engines, the facade,
 * and the shared types. Provider adapters are loaded on demand via dynamic
 * `import()` at runtime (see src/builtins.ts) and each is ALSO emitted as its own
 * subpath entry, so a dev importing only `@radonsdk/ai/providers/openai` never
 * pulls another provider's code into their bundle.
 *
 * `providers/openai-compatible` is emitted as its own entry too: it's the shared
 * base class the eight OpenAI-wire-format adapters extend (and that a
 * bring-your-own OpenAI-compatible endpoint can reuse). It is NOT registered as a
 * usable provider.
 *
 * Adapter entries are added here alongside their registry entry (builtins.ts) and
 * their `exports` map entry in package.json.
 */
export default defineConfig({
  entry: {
    index: "src/index.ts",
    // Pro license client (importable standalone)
    "pro/license": "src/pro/license.ts",
    // Shared OpenAI-compatible base (not a registered provider)
    "providers/openai-compatible": "src/providers/openai-compatible.ts",
    // ─── Free tier ───────────────────────────────────────────────────────────
    "providers/openai": "src/providers/openai.ts",
    "providers/anthropic": "src/providers/anthropic.ts",
    "providers/groq": "src/providers/groq.ts",
    // ─── Pro tier ──────────────────────────────────────────────────────────────
    "providers/google": "src/providers/google.ts",
    "providers/mistral": "src/providers/mistral.ts",
    "providers/deepseek": "src/providers/deepseek.ts",
    "providers/openrouter": "src/providers/openrouter.ts",
    "providers/xai": "src/providers/xai.ts",
    "providers/together": "src/providers/together.ts",
    "providers/ollama": "src/providers/ollama.ts",
  },
  format: ["esm", "cjs"],
  dts: true,
  sourcemap: true,
  clean: true,
  treeshake: true,
  splitting: false,
  // Keep adapters OUT of the core bundle: leave the registry's dynamic
  // `import("./providers/<slug>.js")` calls as real runtime imports pointing at
  // the sibling adapter entries, instead of inlining every adapter into
  // index.js. This is what makes `import "@radonsdk/ai"` stay tiny and load only
  // the providers a consumer actually uses. Official provider SDKs (optional peer
  // deps used only by the `native()` escape hatch) are never bundled either.
  external: [
    /^\.\/providers\//,
    "openai",
    "@anthropic-ai/sdk",
    "@google/generative-ai",
    "groq-sdk",
    "@mistralai/mistralai",
    "together-ai",
  ],
  outExtension({ format }) {
    return { js: format === "cjs" ? ".cjs" : ".js" };
  },
});
