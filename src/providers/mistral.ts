import { OpenAICompatibleProvider } from "./openai-compatible.js";
import type { ProviderCapabilities } from "../core/provider.js";

/**
 * Mistral AI adapter — https://docs.mistral.ai/api/
 *
 * Mistral's `/v1/chat/completions` is OpenAI-compatible (tool calling, JSON mode)
 * and it has a native `/v1/embeddings` endpoint. Pixtral models add vision.
 * Pro tier. Credentials: `apiKey` option or `RADON_MISTRAL_API_KEY`.
 * `native()` returns the official `@mistralai/mistralai` client when installed.
 */
export class MistralProvider extends OpenAICompatibleProvider {
  readonly name = "mistral";
  readonly defaultModel = "mistral-large-latest";
  protected override readonly defaultEmbeddingModel = "mistral-embed";
  protected override readonly nativePackage = "@mistralai/mistralai";
  readonly capabilities: ProviderCapabilities = {
    chat: true,
    streaming: true,
    tools: true,
    embeddings: true,
    vision: true,
    jsonMode: true,
    models: ["mistral-large-latest", "mistral-small-latest", "pixtral-large-latest", "mistral-embed"],
  };

  protected defaultBaseUrl(): string {
    return "https://api.mistral.ai/v1";
  }

  protected override buildNativeClient(mod: Record<string, unknown>): unknown {
    const Ctor = (mod["Mistral"] ?? mod["default"]) as new (opts: unknown) => unknown;
    return new Ctor({ apiKey: this.credential("apiKey") });
  }
}
