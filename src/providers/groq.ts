import { OpenAICompatibleProvider } from "./openai-compatible.js";
import type { ProviderCapabilities } from "../core/provider.js";

/**
 * Groq adapter — https://console.groq.com/docs/api-reference
 *
 * Groq exposes an OpenAI-compatible endpoint at `/openai/v1`, so chat, streaming,
 * tool-calling, and JSON mode all come from the shared {@link OpenAICompatibleProvider}
 * engine. Groq has no embeddings endpoint (`capabilities.embeddings` is false →
 * `embed` throws). Vision is available on select models. Free tier.
 *
 * Credentials: `apiKey` option or `RADON_GROQ_API_KEY`. `native()` returns the
 * official `groq-sdk` client when installed.
 */
export class GroqProvider extends OpenAICompatibleProvider {
  readonly name = "groq";
  readonly defaultModel = "llama-3.3-70b-versatile";
  protected override readonly nativePackage = "groq-sdk";
  readonly capabilities: ProviderCapabilities = {
    chat: true,
    streaming: true,
    tools: true,
    embeddings: false,
    vision: true,
    jsonMode: true,
    models: [
      "llama-3.3-70b-versatile",
      "llama-3.1-8b-instant",
      "meta-llama/llama-4-scout-17b-16e-instruct",
      "moonshotai/kimi-k2-instruct",
    ],
  };

  protected defaultBaseUrl(): string {
    return "https://api.groq.com/openai/v1";
  }

  protected override buildNativeClient(mod: Record<string, unknown>): unknown {
    const Ctor = (mod["default"] ?? mod["Groq"]) as new (opts: unknown) => unknown;
    return new Ctor({ apiKey: this.credential("apiKey") });
  }
}
