import { OpenAICompatibleProvider } from "./openai-compatible.js";
import type { ProviderCapabilities } from "../core/provider.js";

/**
 * DeepSeek adapter — https://api-docs.deepseek.com/
 *
 * DeepSeek documents drop-in OpenAI-SDK compatibility, so chat, streaming,
 * tool-calling, and JSON mode all come from the shared engine. No embeddings or
 * vision endpoint. Pro tier. Credentials: `apiKey` option or
 * `RADON_DEEPSEEK_API_KEY`. `native()` returns the `openai` SDK pointed at the
 * DeepSeek base URL.
 */
export class DeepSeekProvider extends OpenAICompatibleProvider {
  readonly name = "deepseek";
  readonly defaultModel = "deepseek-chat";
  readonly capabilities: ProviderCapabilities = {
    chat: true,
    streaming: true,
    tools: true,
    embeddings: false,
    vision: false,
    jsonMode: true,
    models: ["deepseek-chat", "deepseek-reasoner"],
  };

  protected defaultBaseUrl(): string {
    return "https://api.deepseek.com/v1";
  }
}
