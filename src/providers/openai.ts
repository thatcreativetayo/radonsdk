import { OpenAICompatibleProvider } from "./openai-compatible.js";
import type { ProviderCapabilities } from "../core/provider.js";

/**
 * OpenAI adapter — https://platform.openai.com/docs/api-reference
 *
 * The reference implementation of the OpenAI Chat Completions wire format (the
 * seven other providers in this family are calibrated against it). Talks to the
 * REST API directly with `fetch` — no `openai` dependency for the normalized
 * path; the `openai` SDK is only pulled in (optionally) by the `native()` escape
 * hatch.
 *
 * Credentials: `apiKey` option or `RADON_OPENAI_API_KEY`. Base URL override:
 * `baseUrl` option (e.g. for Azure OpenAI or a proxy). Free tier.
 */
export class OpenAIProvider extends OpenAICompatibleProvider {
  readonly name = "openai";
  readonly defaultModel = "gpt-4o";
  protected override readonly defaultEmbeddingModel = "text-embedding-3-small";
  readonly capabilities: ProviderCapabilities = {
    chat: true,
    streaming: true,
    tools: true,
    embeddings: true,
    vision: true,
    jsonMode: true,
    models: ["gpt-4o", "gpt-4o-mini", "gpt-4-turbo", "o1", "o1-mini", "text-embedding-3-small"],
  };

  protected defaultBaseUrl(): string {
    return "https://api.openai.com/v1";
  }
}
