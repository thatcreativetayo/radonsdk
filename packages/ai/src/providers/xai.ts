import { OpenAICompatibleProvider } from "./openai-compatible.js";
import type { ProviderCapabilities } from "../core/provider.js";

/**
 * xAI (Grok) adapter — https://docs.x.ai/
 *
 * xAI's REST API is OpenAI-compatible (chat, streaming, tools, JSON mode). Grok
 * vision models accept image input. No general embeddings endpoint. Pro tier.
 * Credentials: `apiKey` option or `RADON_XAI_API_KEY`. `native()` returns the
 * `openai` SDK pointed at the xAI base URL.
 */
export class XaiProvider extends OpenAICompatibleProvider {
  readonly name = "xai";
  readonly defaultModel = "grok-3";
  readonly capabilities: ProviderCapabilities = {
    chat: true,
    streaming: true,
    tools: true,
    embeddings: false,
    vision: true,
    jsonMode: true,
    models: ["grok-3", "grok-3-mini", "grok-2-vision-1212"],
  };

  protected defaultBaseUrl(): string {
    return "https://api.x.ai/v1";
  }
}
