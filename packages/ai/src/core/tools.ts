import { InvalidToolArgumentsError } from "../errors.js";
import type {
  ChatMessage,
  ContentPart,
  JSONSchema,
  Tool,
  ToolCall,
  ToolChoice,
} from "./types.js";

/**
 * Tool-calling & message normalization — the hardest, most important part of the
 * SDK, and the reason it exists.
 *
 * A developer defines a {@link Tool} ONCE (name + description + a JSON-Schema
 * `parameters` object) and writes messages in one {@link ChatMessage} shape.
 * The three provider families structure function-calling completely differently:
 *
 *   • OpenAI family — `tools: [{ type:"function", function:{ name, parameters } }]`,
 *     calls come back as `message.tool_calls[].function.arguments` (a JSON *string*),
 *     results go back as `role:"tool"` messages.
 *   • Anthropic — `tools: [{ name, input_schema }]`, calls come back as `tool_use`
 *     content blocks (`input` is an *object*), results go back as `tool_result`
 *     blocks inside a *user* message; the system prompt is a top-level param.
 *   • Gemini — `tools: [{ functionDeclarations: [...] }]`, calls come back as
 *     `functionCall` parts (no id), results go back as `functionResponse` parts;
 *     roles are `user`/`model` and the system prompt is `systemInstruction`.
 *
 * These functions are the single, tested place that bridges all of that so each
 * adapter is thin and the guarantee "write one tool, it works everywhere" holds.
 */

// ─── shared helpers ─────────────────────────────────────────────────────────────

/** Flatten message content to a plain string (joins text parts, drops images). */
export function contentToString(content: string | ContentPart[]): string {
  if (typeof content === "string") return content;
  return content
    .filter((p): p is Extract<ContentPart, { type: "text" }> => p.type === "text")
    .map((p) => p.text)
    .join("");
}

/** Parse a tool-call arguments JSON string into an object, or throw a typed error. */
export function parseToolArguments(
  provider: string,
  toolName: string,
  raw: string | undefined,
): Record<string, unknown> {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new InvalidToolArgumentsError(provider, toolName, raw ?? "");
  }

  // JSON.parse accepts arrays, primitives, and null too. Tool arguments are
  // contractually an object, so reject valid JSON with the wrong root shape.
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new InvalidToolArgumentsError(provider, toolName, raw ?? "");
  }

  return parsed as Record<string, unknown>;
}

// ════════════════════════════════════════════════════════════════════════════
// OpenAI family (OpenAI, Groq, Mistral, DeepSeek, OpenRouter, xAI, Together, Ollama)
// ════════════════════════════════════════════════════════════════════════════

export interface OpenAITool {
  type: "function";
  function: { name: string; description?: string; parameters: JSONSchema };
}
export type OpenAIToolChoice =
  | "auto"
  | "none"
  | "required"
  | { type: "function"; function: { name: string } };

export function toOpenAITools(tools?: Tool[]): OpenAITool[] | undefined {
  if (!tools?.length) return undefined;
  return tools.map((t) => ({
    type: "function",
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
}

export function toOpenAIToolChoice(choice?: ToolChoice): OpenAIToolChoice | undefined {
  if (choice === undefined) return undefined;
  if (choice === "auto" || choice === "none" || choice === "required") return choice;
  return { type: "function", function: { name: choice.name } };
}

/** Map one image content part to OpenAI's `image_url` shape (supports data URIs). */
function openAIImagePart(part: Extract<ContentPart, { type: "image" }>): unknown {
  const url =
    "url" in part.source
      ? part.source.url
      : `data:${part.source.mimeType};base64,${part.source.data}`;
  return { type: "image_url", image_url: { url } };
}

export function toOpenAIMessages(messages: ChatMessage[]): unknown[] {
  return messages.map((m) => {
    switch (m.role) {
      case "system":
        return { role: "system", content: contentToString(m.content) };
      case "user":
        return { role: "user", content: openAIUserContent(m.content) };
      case "assistant": {
        const msg: Record<string, unknown> = { role: "assistant" };
        const text = contentToString(m.content);
        msg["content"] = text || null;
        if (m.toolCalls?.length) {
          msg["tool_calls"] = m.toolCalls.map((tc) => ({
            id: tc.id,
            type: "function",
            function: { name: tc.name, arguments: JSON.stringify(tc.arguments ?? {}) },
          }));
        }
        return msg;
      }
      case "tool":
        return {
          role: "tool",
          tool_call_id: m.toolCallId,
          content: contentToString(m.content),
        };
    }
  });
}

/** User content: a bare string when text-only, else OpenAI's parts array. */
function openAIUserContent(content: string | ContentPart[]): unknown {
  if (typeof content === "string") return content;
  return content.map((p) =>
    p.type === "text" ? { type: "text", text: p.text } : openAIImagePart(p),
  );
}

/** Parse OpenAI `message.tool_calls` into normalized {@link ToolCall}s. */
export function parseOpenAIToolCalls(
  provider: string,
  toolCalls: OpenAIResponseToolCall[] | undefined,
): ToolCall[] {
  if (!toolCalls?.length) return [];
  return toolCalls.map((tc, i) => ({
    id: tc.id ?? `call_${i}`,
    name: tc.function?.name ?? "",
    arguments: parseToolArguments(provider, tc.function?.name ?? "", tc.function?.arguments),
  }));
}

export interface OpenAIResponseToolCall {
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

// ════════════════════════════════════════════════════════════════════════════
// Anthropic
// ════════════════════════════════════════════════════════════════════════════

export interface AnthropicTool {
  name: string;
  description?: string;
  input_schema: JSONSchema;
}
export type AnthropicToolChoice =
  | { type: "auto" }
  | { type: "any" }
  | { type: "none" }
  | { type: "tool"; name: string };

export function toAnthropicTools(tools?: Tool[]): AnthropicTool[] | undefined {
  if (!tools?.length) return undefined;
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters,
  }));
}

export function toAnthropicToolChoice(choice?: ToolChoice): AnthropicToolChoice | undefined {
  if (choice === undefined) return undefined;
  if (choice === "auto") return { type: "auto" };
  if (choice === "none") return { type: "none" };
  if (choice === "required") return { type: "any" }; // Anthropic: "any" = must use a tool
  return { type: "tool", name: choice.name };
}

/** Map one image part to an Anthropic image block (base64 or url source). */
function anthropicImageBlock(part: Extract<ContentPart, { type: "image" }>): unknown {
  const source =
    "url" in part.source
      ? { type: "url", url: part.source.url }
      : { type: "base64", media_type: part.source.mimeType, data: part.source.data };
  return { type: "image", source };
}

/**
 * Translate unified messages into Anthropic's `{ system, messages }` shape.
 * System messages are hoisted to the top-level `system` string. `role:"tool"`
 * results become `tool_result` blocks inside a *user* message, and consecutive
 * tool results are merged into one user message (Anthropic requires all results
 * for a preceding assistant turn's tool_use blocks to share a single user turn).
 */
export function toAnthropicMessages(messages: ChatMessage[]): {
  system?: string;
  messages: unknown[];
} {
  const systemParts: string[] = [];
  const out: Array<{ role: "user" | "assistant"; content: unknown[] }> = [];

  const pushToolResult = (block: unknown) => {
    const last = out[out.length - 1];
    if (last && last.role === "user" && isToolResultTurn(last)) {
      last.content.push(block);
    } else {
      out.push({ role: "user", content: [block] });
    }
  };

  for (const m of messages) {
    switch (m.role) {
      case "system":
        systemParts.push(contentToString(m.content));
        break;
      case "user":
        out.push({ role: "user", content: anthropicContentBlocks(m.content) });
        break;
      case "assistant": {
        const blocks: unknown[] = [];
        const text = contentToString(m.content);
        if (text) blocks.push({ type: "text", text });
        for (const tc of m.toolCalls ?? []) {
          blocks.push({ type: "tool_use", id: tc.id, name: tc.name, input: tc.arguments ?? {} });
        }
        out.push({ role: "assistant", content: blocks });
        break;
      }
      case "tool":
        pushToolResult({
          type: "tool_result",
          tool_use_id: m.toolCallId,
          content: contentToString(m.content),
        });
        break;
    }
  }

  const system = systemParts.filter(Boolean).join("\n\n");
  return { system: system || undefined, messages: out };
}

/** A user turn is a "tool result turn" when every block is a tool_result. */
function isToolResultTurn(turn: { content: unknown[] }): boolean {
  return (
    turn.content.length > 0 &&
    turn.content.every(
      (b) => typeof b === "object" && b !== null && (b as { type?: string }).type === "tool_result",
    )
  );
}

function anthropicContentBlocks(content: string | ContentPart[]): unknown[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return content.map((p) =>
    p.type === "text" ? { type: "text", text: p.text } : anthropicImageBlock(p),
  );
}

/** Parse Anthropic `content` blocks: extract concatenated text + tool_use calls. */
export function parseAnthropicContent(blocks: AnthropicContentBlock[] | undefined): {
  text: string;
  toolCalls: ToolCall[];
} {
  let text = "";
  const toolCalls: ToolCall[] = [];
  for (const b of blocks ?? []) {
    if (b.type === "text" && typeof b.text === "string") text += b.text;
    else if (b.type === "tool_use") {
      toolCalls.push({
        id: b.id ?? `call_${toolCalls.length}`,
        name: b.name ?? "",
        arguments: (b.input as Record<string, unknown>) ?? {},
      });
    }
  }
  return { text, toolCalls };
}

export interface AnthropicContentBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
}

// ════════════════════════════════════════════════════════════════════════════
// Google Gemini
// ════════════════════════════════════════════════════════════════════════════

export interface GeminiFunctionDeclaration {
  name: string;
  description?: string;
  parameters?: JSONSchema;
}
export interface GeminiToolConfig {
  functionCallingConfig: { mode: "AUTO" | "ANY" | "NONE"; allowedFunctionNames?: string[] };
}

export function toGeminiTools(tools?: Tool[]): Array<{ functionDeclarations: GeminiFunctionDeclaration[] }> | undefined {
  if (!tools?.length) return undefined;
  return [
    {
      functionDeclarations: tools.map((t) => ({
        name: t.name,
        description: t.description,
        parameters: sanitizeGeminiSchema(t.parameters),
      })),
    },
  ];
}

export function toGeminiToolConfig(choice?: ToolChoice): GeminiToolConfig | undefined {
  if (choice === undefined) return undefined;
  if (choice === "auto") return { functionCallingConfig: { mode: "AUTO" } };
  if (choice === "none") return { functionCallingConfig: { mode: "NONE" } };
  if (choice === "required") return { functionCallingConfig: { mode: "ANY" } };
  return { functionCallingConfig: { mode: "ANY", allowedFunctionNames: [choice.name] } };
}

/**
 * Gemini's `parameters` is a subset of OpenAPI 3.0 Schema — it rejects several
 * standard JSON-Schema keywords. Strip the ones it doesn't accept so a schema
 * authored for OpenAI/Anthropic still works. (Documented in DEFERRED.md.)
 */
export function sanitizeGeminiSchema(schema: JSONSchema): JSONSchema {
  const DROP = new Set(["$schema", "$id", "$ref", "$defs", "definitions", "additionalProperties"]);
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        if (DROP.has(k)) continue;
        out[k] = walk(v);
      }
      return out;
    }
    return node;
  };
  return walk(schema) as JSONSchema;
}

/** Map one image part to a Gemini part (inline base64, or fileData for a URL). */
function geminiImagePart(part: Extract<ContentPart, { type: "image" }>): unknown {
  if ("url" in part.source) {
    // Gemini can't fetch arbitrary web URLs like OpenAI; a URL must be a File API
    // / GCS uri. We pass it as fileData and document the limitation (DEFERRED.md).
    return { fileData: { fileUri: part.source.url } };
  }
  return { inlineData: { mimeType: part.source.mimeType, data: part.source.data } };
}

/**
 * Translate unified messages into Gemini's `{ systemInstruction, contents }`.
 * Roles map user→`user`, assistant→`model`. Tool calls become `functionCall`
 * parts on a model turn; `role:"tool"` results become `functionResponse` parts
 * on a user turn (the app "responds" with the tool output). Consecutive tool
 * results merge into one user turn.
 */
export function toGeminiContents(messages: ChatMessage[]): {
  systemInstruction?: { parts: Array<{ text: string }> };
  contents: unknown[];
} {
  const systemParts: string[] = [];
  const contents: Array<{ role: "user" | "model"; parts: unknown[] }> = [];

  const pushFunctionResponse = (part: unknown) => {
    const last = contents[contents.length - 1];
    if (last && last.role === "user" && isFunctionResponseTurn(last)) {
      last.parts.push(part);
    } else {
      contents.push({ role: "user", parts: [part] });
    }
  };

  for (const m of messages) {
    switch (m.role) {
      case "system":
        systemParts.push(contentToString(m.content));
        break;
      case "user":
        contents.push({ role: "user", parts: geminiParts(m.content) });
        break;
      case "assistant": {
        const parts: unknown[] = [];
        const text = contentToString(m.content);
        if (text) parts.push({ text });
        for (const tc of m.toolCalls ?? []) {
          parts.push({ functionCall: { name: tc.name, args: tc.arguments ?? {} } });
        }
        contents.push({ role: "model", parts });
        break;
      }
      case "tool":
        pushFunctionResponse({
          functionResponse: {
            name: m.name ?? m.toolCallId ?? "",
            response: geminiToolResponse(m.content),
          },
        });
        break;
    }
  }

  const systemText = systemParts.filter(Boolean).join("\n\n");
  return {
    systemInstruction: systemText ? { parts: [{ text: systemText }] } : undefined,
    contents,
  };
}

function isFunctionResponseTurn(turn: { parts: unknown[] }): boolean {
  return (
    turn.parts.length > 0 &&
    turn.parts.every(
      (p) => typeof p === "object" && p !== null && "functionResponse" in (p as object),
    )
  );
}

function geminiParts(content: string | ContentPart[]): unknown[] {
  if (typeof content === "string") return [{ text: content }];
  return content.map((p) => (p.type === "text" ? { text: p.text } : geminiImagePart(p)));
}

/** Gemini's functionResponse.response must be an object; wrap plain strings. */
function geminiToolResponse(content: string | ContentPart[]): Record<string, unknown> {
  const str = contentToString(content);
  try {
    const parsed = JSON.parse(str);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    /* not JSON — fall through */
  }
  return { result: str };
}

/** Parse Gemini `candidate.content.parts`: concatenated text + functionCall calls. */
export function parseGeminiParts(parts: GeminiPart[] | undefined): {
  text: string;
  toolCalls: ToolCall[];
} {
  let text = "";
  const toolCalls: ToolCall[] = [];
  for (const p of parts ?? []) {
    if (typeof p.text === "string") text += p.text;
    else if (p.functionCall) {
      toolCalls.push({
        id: `call_${toolCalls.length}`, // Gemini doesn't supply call ids
        name: p.functionCall.name ?? "",
        arguments: (p.functionCall.args as Record<string, unknown>) ?? {},
      });
    }
  }
  return { text, toolCalls };
}

export interface GeminiPart {
  text?: string;
  functionCall?: { name?: string; args?: unknown };
}
