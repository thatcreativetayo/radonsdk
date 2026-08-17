import { OpenAICompatibleProvider } from "./openai-compatible.js";
import type { ProviderCapabilities } from "../core/provider.js";

/**
 * Ollama adapter — https://github.com/ollama/ollama/blob/main/docs/openai.md
 *
 * Ollama runs models locally and exposes an OpenAI-compatible endpoint at
 * `/v1`, so chat, streaming, tools, embeddings, and JSON mode all come from the
 * shared engine. It's a documented divergence from the other providers: it needs
 * **no API key** and defaults to `http://localhost:11434` — override with the
 * `baseUrl` option for a remote host. Pro tier (gating is a licensing concern;
 * the adapter is built to the same bar). `native()` returns the `openai` SDK
 * pointed at the Ollama base URL.
 */
export class OllamaProvider extends OpenAICompatibleProvider {
  readonly name = "ollama";
  readonly defaultModel = "llama3.2";
  protected override readonly defaultEmbeddingModel = "nomic-embed-text";
  protected override readonly apiKeyRequired = false;
  readonly capabilities: ProviderCapabilities = {
    chat: true,
    streaming: true,
    tools: true,
    embeddings: true,
    vision: true,
    jsonMode: true,
    models: ["llama3.2", "llama3.3", "qwen2.5", "llava", "nomic-embed-text"],
  };

  protected defaultBaseUrl(): string {
    return "http://localhost:11434/v1";
  }

  protected override buildNativeClient(mod: Record<string, unknown>): unknown {
    // Ollama's /v1 is OpenAI-compatible; the OpenAI SDK needs a (dummy) key.
    const Ctor = (mod["default"] ?? mod["OpenAI"]) as new (opts: unknown) => unknown;
    return new Ctor({
      apiKey: this.optionalCredential("apiKey") ?? "ollama",
      baseURL: this.baseUrl(),
    });
  }
}
