import { OpenAICompatibleProvider } from "./openai-compatible.js";
import type { ProviderCapabilities } from "../core/provider.js";

/**
 * OpenRouter adapter — https://openrouter.ai/docs
 *
 * OpenRouter is an OpenAI-compatible gateway to hundreds of models across
 * vendors; model ids are namespaced (`vendor/model`, e.g. `anthropic/claude-3.7-
 * sonnet`). It proxies chat/streaming/tools/JSON but has no embeddings endpoint.
 * Vision depends on the routed model. Pro tier. Credentials: `apiKey` option or
 * `RADON_OPENROUTER_API_KEY`.
 *
 * OpenRouter optionally attributes traffic via `HTTP-Referer` / `X-Title` headers;
 * set them with the `referer` / `title` provider options.
 */
export class OpenRouterProvider extends OpenAICompatibleProvider {
  readonly name = "openrouter";
  readonly defaultModel = "openai/gpt-4o";
  readonly capabilities: ProviderCapabilities = {
    chat: true,
    streaming: true,
    tools: true,
    embeddings: false,
    vision: true,
    jsonMode: true,
    models: ["openai/gpt-4o", "anthropic/claude-3.7-sonnet", "google/gemini-2.0-flash-001"],
  };

  protected defaultBaseUrl(): string {
    return "https://openrouter.ai/api/v1";
  }

  protected override extraHeaders(): Record<string, string> {
    const headers: Record<string, string> = {};
    const referer = this.optionalCredential("referer");
    const title = this.optionalCredential("title");
    if (referer) headers["HTTP-Referer"] = referer;
    if (title) headers["X-Title"] = title;
    return headers;
  }
}
