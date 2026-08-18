import { registerBuiltin } from "./core/registry.js";

/**
 * Built-in provider registrations.
 *
 * Each entry maps a slug to a loader that **dynamically imports** the adapter
 * module. The import runs only when that provider is first used, so a dev who
 * configures OpenAI + Anthropic never loads (or, under a splitting bundler,
 * bundles) the other eight adapters. This is the mechanism that keeps one package
 * lean instead of eagerly pulling in ten adapters' code.
 *
 * This file lives at the package root (sibling of index.ts) on purpose: the
 * relative `./providers/<slug>.js` specifier then resolves identically whether
 * we're running the TypeScript source (tests) or the bundled `dist/index.js`
 * (the core is bundled to the dist root, so `./providers/…` points at the sibling
 * adapter entries emitted by tsup).
 */
let registered = false;

export function registerBuiltins(): void {
  if (registered) return;
  registered = true;

  // ─── Free tier ───────────────────────────────────────────────────────────
  registerBuiltin("openai", async () => (await import("./providers/openai.js")).OpenAIProvider);
  registerBuiltin("anthropic", async () => (await import("./providers/anthropic.js")).AnthropicProvider);
  registerBuiltin("groq", async () => (await import("./providers/groq.js")).GroqProvider);

  // ─── Pro tier ────────────────────────────────────────────────────────────
  registerBuiltin("google", async () => (await import("./providers/google.js")).GoogleProvider);
  registerBuiltin("mistral", async () => (await import("./providers/mistral.js")).MistralProvider);
  registerBuiltin("deepseek", async () => (await import("./providers/deepseek.js")).DeepSeekProvider);
  registerBuiltin("openrouter", async () => (await import("./providers/openrouter.js")).OpenRouterProvider);
  registerBuiltin("xai", async () => (await import("./providers/xai.js")).XaiProvider);
  registerBuiltin("together", async () => (await import("./providers/together.js")).TogetherProvider);
  registerBuiltin("ollama", async () => (await import("./providers/ollama.js")).OllamaProvider);
}
