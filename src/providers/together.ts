import { OpenAICompatibleProvider } from "./openai-compatible.js";
import type { ProviderCapabilities } from "../core/provider.js";

/**
 * Together AI adapter — https://docs.together.ai/
 *
 * Together serves open models behind an OpenAI-compatible API (chat, streaming,
 * tools, JSON mode) and has a native `/v1/embeddings` endpoint. Vision is
 * available on select models. Pro tier. Credentials: `apiKey` option or
 * `RADON_TOGETHER_API_KEY`. `native()` returns the official `together-ai` client
 * when installed.
 */
export class TogetherProvider extends OpenAICompatibleProvider {
  readonly name = "together";
  readonly defaultModel = "meta-llama/Llama-3.3-70B-Instruct-Turbo";
  protected override readonly defaultEmbeddingModel = "BAAI/bge-base-en-v1.5";
  protected override readonly nativePackage = "together-ai";
  readonly capabilities: ProviderCapabilities = {
    chat: true,
    streaming: true,
    tools: true,
    embeddings: true,
    vision: true,
    jsonMode: true,
    models: [
      "meta-llama/Llama-3.3-70B-Instruct-Turbo",
      "Qwen/Qwen2.5-72B-Instruct-Turbo",
      "BAAI/bge-base-en-v1.5",
    ],
  };

  protected defaultBaseUrl(): string {
    return "https://api.together.xyz/v1";
  }

  protected override buildNativeClient(mod: Record<string, unknown>): unknown {
    const Ctor = (mod["default"] ?? mod["Together"]) as new (opts: unknown) => unknown;
    return new Ctor({ apiKey: this.credential("apiKey") });
  }
}
