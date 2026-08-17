# Honest limitations & scope

`@radonsdk/ai` fully implements **all 10 providers** — real API calls, streaming,
and normalized tool-calling, built to one completeness bar. But "unify 10 LLM
providers behind one API" has genuine edges where the providers simply don't
agree, and this SDK's rule (same as the rest of the Radon suite) is to **flag
those honestly rather than paper over them**. This document is that record.

Nothing here is a silent stub: capabilities a provider lacks throw a typed
`UnsupportedOperationError`; features that normalize imperfectly are documented
with exactly what you get.

---

## 1. Embeddings — not universal

Only some providers have an embeddings endpoint. The rest throw
`UnsupportedOperationError` from `embed()` (and report `capabilities.embeddings:
false`), rather than pretending.

| Provider | Embeddings | Default model |
| --- | --- | --- |
| openai | ✅ | `text-embedding-3-small` |
| google | ✅ | `text-embedding-004` |
| mistral | ✅ | `mistral-embed` |
| together | ✅ | `BAAI/bge-base-en-v1.5` |
| ollama | ✅ | `nomic-embed-text` |
| anthropic | ❌ | — (Anthropic recommends a dedicated embeddings provider) |
| groq | ❌ | — |
| deepseek | ❌ | — |
| xai | ❌ | — |
| openrouter | ❌ | — (gateway routes chat, not embeddings) |

If you need embeddings, configure one of the supporting providers (you can mix,
e.g. `openai` for embeddings + `anthropic` for chat, in the same `RadonAI`).

---

## 2. Structured output / JSON mode — the least-uniform feature

This is the capability providers implement most differently, so normalization is
**best-effort with documented guarantees**, not a promise of identical behavior:

- **OpenAI, Gemini** — native schema enforcement. `responseFormat: { type:
  "json_schema", schema }` maps to OpenAI's `response_format.json_schema` (strict)
  and Gemini's `generationConfig.responseSchema` + `responseMimeType`. Strongest
  guarantee.
- **OpenAI-compatible family (Groq, Mistral, DeepSeek, OpenRouter, xAI, Together,
  Ollama)** — `responseFormat: "json"` maps to `response_format:
  { type: "json_object" }` (JSON-object mode). Full JSON-*schema* enforcement
  varies by provider/model; where unsupported, you get JSON-object mode and should
  validate the shape yourself.
- **Anthropic** — has no `response_format` parameter. Radon appends a system
  instruction ("respond with a single valid JSON value…", including the schema
  when provided). This is best-effort. For a hard guarantee on Anthropic, force a
  tool instead: define a tool whose `parameters` is your schema and set
  `toolChoice: { name: "your_tool" }` — the tool call's `arguments` is then your
  validated object.

`responseFormat` is a Pro feature regardless of provider.

---

## 3. Vision / multimodal — model-dependent, and one provider quirk

- `capabilities.vision` is a **provider-can-ever** flag. Whether a given request
  works also depends on the **model** you pick (e.g. a text-only model on a
  vision-capable provider will reject images). Choose a multimodal model.
- **Image URLs vs. inline base64:** OpenAI and Anthropic accept image URLs.
  **Gemini cannot fetch arbitrary web URLs** — an `{ image: { source: { url } } }`
  is passed as a Gemini `fileData.fileUri` (which expects a File API / GCS URI),
  so for Gemini prefer inline base64 (`source: { data, mimeType }`). Radon does
  not download-and-reupload images on your behalf.
- Audio, video, and document/PDF input are **not** part of the unified shape yet.
  Use `providerOptions` or `native()` for those.

Vision is a Pro feature regardless of provider.

---

## 4. Model catalogs go stale — by design, `model` is yours

Model ids change constantly. Radon ships a sensible `defaultModel` per provider
**as a convenience, not a locked list**, and the `models` array in each
`capabilities` is illustrative, not exhaustive or guaranteed-current. Always set
`model` (per call) or `defaultModel` (per provider config) for production. The
built-in defaults at time of writing:

| Provider | Default chat model |
| --- | --- |
| openai | `gpt-4o` |
| anthropic | `claude-sonnet-4-6` |
| groq | `llama-3.3-70b-versatile` |
| google | `gemini-2.0-flash` |
| mistral | `mistral-large-latest` |
| deepseek | `deepseek-chat` |
| openrouter | `openai/gpt-4o` |
| xai | `grok-3` |
| together | `meta-llama/Llama-3.3-70B-Instruct-Turbo` |
| ollama | `llama3.2` |

---

## 5. Reasoning / "thinking" tokens are not normalized

Reasoning models (OpenAI `o1`/`o3`, DeepSeek `deepseek-reasoner`, Anthropic
extended thinking, Gemini thinking) expose their intermediate reasoning
differently, and some ignore `temperature`/`topP`. Radon returns the final
answer in `content` and the full payload in `result.raw`; provider-specific
reasoning traces and thinking-budget controls are reached via `providerOptions`
or `native()`. There is no unified "reasoning" field yet — normalizing it across
providers would misrepresent how differently they work.

---

## 6. Sampling parameters are pass-through, not guaranteed

`temperature`, `topP`, `stop`, `seed`, `frequencyPenalty`, `presencePenalty` are
forwarded to providers that support them and silently ignored by providers that
don't (e.g. `seed`/penalties aren't universal; Anthropic uses `stop_sequences`
and `top_k` rather than penalties). Radon maps the names it can and passes the
rest through; it does not emulate a parameter a provider lacks. `maxTokens` is
**required** by Anthropic — Radon supplies a default (4096) when you omit it.

---

## 7. Tool-calling — fully normalized, with two honest notes

Tool-calling is the core feature and is normalized end-to-end (request schema,
message translation, response parsing, and streamed reassembly) across all three
families. Two things worth knowing:

- **Call ids on Gemini are synthesized.** Gemini's `functionCall` parts carry no
  id, so Radon assigns `call_0`, `call_1`, … in order. When you send the tool
  result back, Radon keys it by the tool **name** (Gemini's `functionResponse`
  matches on name), so the synthesized id is for your bookkeeping only.
- **Function-response turn role on Gemini** is emitted as a `user` turn
  containing `functionResponse` parts (matching Gemini's strict user/model
  alternation and the official REST examples). If a future API revision expects a
  different role here, it's isolated to `src/providers/google.ts`.

Parallel tool calls (multiple calls in one turn) are supported and preserved in
order on every provider.

---

## 8. `native()` peer-dependency mapping

The `native()` escape hatch loads the provider's **official SDK** (an optional
peer dependency) and constructs it with your Radon credentials. Mapping:

| Provider(s) | Official SDK loaded by `native()` |
| --- | --- |
| openai, deepseek, openrouter, xai, ollama | `openai` (pointed at the provider's base URL — these are documented OpenAI-SDK-compatible) |
| anthropic | `@anthropic-ai/sdk` |
| google | `@google/generative-ai` |
| groq | `groq-sdk` |
| mistral | `@mistralai/mistralai` |
| together | `together-ai` |

If the package isn't installed, `native()` throws `NativeClientUnavailableError`
with the exact `npm install` command. `rawClient()` (a preconfigured `fetch`
client) always works with no dependency.

---

## 9. Ollama is local and different — on purpose

Ollama runs on your machine (default `http://localhost:11434`), needs **no API
key**, and is gated as Pro only for licensing symmetry (the adapter is built to
the same bar as the rest). Set the `baseUrl` option for a remote host. Model
availability depends on what you've `ollama pull`ed locally.

---

## Not in scope (yet)

These are deliberately out of the current unified surface; use `providerOptions`
or `native()` in the meantime:

- **Audio / speech** (TTS, transcription), **image generation**, **video/PDF
  input** — a unified media surface is a separate future interface, not something
  to bolt onto `chat()`.
- **Assistants / threads / batch / files / fine-tuning** — provider-proprietary
  product APIs with no common shape. Reach them via `native()`.
- **Prompt caching / context-caching controls** — provider-specific; pass through
  `providerOptions`.

Wiring any of these in later follows the existing `ModelProvider` pattern (see
`src/providers/openai-compatible.ts` and `src/providers/anthropic.ts`).
