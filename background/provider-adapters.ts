// Native provider protocol adapters: OpenAI Chat Completions, Anthropic Messages,
// Google Gemini Native, and OpenAI Responses API.

import {
  aiChatCompletionBody,
  aiChatCompletionsUrl,
  aiCompletionText,
  aiExtraBodyUsesThinking,
  normalizeAiBaseUrl,
  normalizeAiProviderType,
  parseAiExtraBody,
  parseFiniteNumber
} from "../shared/core.ts";
import type { AiProviderType } from "../shared/types.ts";
import type { AiRuntimeConfig } from "./types.ts";

export interface ProviderRequestOptions {
  method: string;
  credentials: RequestCredentials;
  headers: Record<string, string>;
  body: string;
}

export interface ProviderInlineError {
  message: string;
  code: string;
  type: string;
}

export interface ProviderChunkDelta {
  delta: string;
  usage: unknown;
  finishReason: string;
  done: boolean;
  error: ProviderInlineError | null;
}

export interface ProviderJsonResult {
  text: string;
  usage: unknown;
  finishReason: string;
  error: ProviderInlineError | null;
}

interface NormalizedChatMessage {
  role: string;
  content: string;
}

const ANTHROPIC_VERSION = "2023-06-01";
const MAX_OUTPUT_TOKENS = 16384;

function normalizeMessages(messagesValue: unknown): NormalizedChatMessage[] {
  if (!Array.isArray(messagesValue)) return [];
  const out: NormalizedChatMessage[] = [];
  for (const raw of messagesValue) {
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    const role = String(rec.role || "user").trim().toLowerCase() || "user";
    const content = typeof rec.content === "string"
      ? rec.content
      : rec.content == null ? "" : String(rec.content);
    out.push({ role, content });
  }
  return out;
}

function splitSystemAndConversation(messages: NormalizedChatMessage[]): {
  systemText: string;
  conversation: NormalizedChatMessage[];
} {
  const systemParts: string[] = [];
  const conversation: NormalizedChatMessage[] = [];
  for (const msg of messages) {
    if (msg.role === "system" || msg.role === "developer") {
      if (msg.content) systemParts.push(msg.content);
    } else {
      conversation.push(msg);
    }
  }
  return {
    systemText: systemParts.join("\n\n"),
    conversation: conversation.length ? conversation : [{ role: "user", content: "" }]
  };
}

function resolveMaxTokens(value: unknown): number {
  const parsed = parseFiniteNumber(value);
  return Math.max(1, Math.min(MAX_OUTPUT_TOKENS, Math.round(Number.isFinite(parsed) ? parsed : 2048)));
}

function resolveTemperature(value: unknown): number {
  const parsed = parseFiniteNumber(value);
  return Number.isFinite(parsed) ? Math.max(0, Math.min(2, parsed)) : 0.2;
}

export function resolveProviderEndpointUrl(
  baseUrlValue: unknown,
  providerTypeValue: unknown,
  modelValue: unknown,
  stream = true
): string {
  const base = normalizeAiBaseUrl(baseUrlValue);
  if (!base) return "";
  const provider = normalizeAiProviderType(providerTypeValue, "openai");
  const model = String(modelValue || "").trim();
  if (provider === "openai") return aiChatCompletionsUrl(base);
  if (provider === "anthropic") {
    if (/\/messages$/i.test(base)) return base;
    if (/\/v\d+$/i.test(base)) return `${base}/messages`;
    return `${base}/v1/messages`;
  }
  if (provider === "openai-responses") {
    if (/\/responses$/i.test(base)) return base;
    return `${base}/responses`;
  }
  // Google Gemini Native
  if (/:(?:streamGenerateContent|generateContent)$/i.test(base)) {
    return stream && !/[?&]alt=sse\b/i.test(base) && /:streamGenerateContent$/i.test(base)
      ? `${base}?alt=sse` : base;
  }
  if (!model) return "";
  const encodedModel = encodeURIComponent(model.replace(/^models\//i, ""));
  const method = stream ? "streamGenerateContent?alt=sse" : "generateContent";
  if (/\/v\d+(?:beta|alpha)?$/i.test(base)) {
    return `${base}/models/${encodedModel}:${method}`;
  }
  return `${base}/v1beta/models/${encodedModel}:${method}`;
}

export function buildProviderRequest(
  config: Partial<AiRuntimeConfig>,
  apiKey: string,
  messagesValue: unknown,
  maxTokens?: number,
  temperature?: number,
  options?: { jsonLines?: boolean }
): ProviderRequestOptions {
  const provider: AiProviderType = normalizeAiProviderType(config.providerType, "openai");
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const resolvedMaxTokens = resolveMaxTokens(maxTokens);
  const resolvedTemp = resolveTemperature(temperature);
  const parsedExtra = parseAiExtraBody(config.extraBody || {});
  const extra = parsedExtra.ok ? parsedExtra.value : {};
  const usesThinking = parsedExtra.ok && aiExtraBodyUsesThinking(extra);

  if (provider === "openai") {
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    return {
      method: "POST",
      credentials: "omit",
      headers,
      body: JSON.stringify(aiChatCompletionBody(
        config, messagesValue, resolvedMaxTokens, resolvedTemp, options
      ))
    };
  }

  const messages = normalizeMessages(messagesValue);
  const { systemText, conversation } = splitSystemAndConversation(messages);

  if (provider === "anthropic") {
    headers["anthropic-version"] = ANTHROPIC_VERSION;
    headers["anthropic-dangerous-direct-browser-access"] = "true";
    if (apiKey) headers["x-api-key"] = apiKey;
    const body: Record<string, unknown> = {
      ...(!usesThinking ? { temperature: resolvedTemp } : {}),
      ...extra,
      model: String(config.model || "").trim(),
      max_tokens: resolvedMaxTokens,
      stream: true,
      ...(systemText ? {
        system: [{ type: "text", text: systemText, cache_control: { type: "ephemeral" } }]
      } : {}),
      messages: conversation.map((msg) => ({
        role: msg.role === "assistant" ? "assistant" : "user",
        content: msg.content
      }))
    };
    return { method: "POST", credentials: "omit", headers, body: JSON.stringify(body) };
  }

  if (provider === "gemini") {
    if (apiKey) headers["x-goog-api-key"] = apiKey;
    const extraGenCfg = extra.generationConfig && typeof extra.generationConfig === "object" &&
      !Array.isArray(extra.generationConfig)
      ? (extra.generationConfig as Record<string, unknown>) : {};
    const body: Record<string, unknown> = {
      ...extra,
      ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
      contents: conversation.map((msg) => ({
        role: msg.role === "assistant" ? "model" : "user",
        parts: [{ text: msg.content }]
      })),
      generationConfig: {
        ...extraGenCfg,
        maxOutputTokens: resolvedMaxTokens,
        ...(!usesThinking ? { temperature: resolvedTemp } : {})
      }
    };
    return { method: "POST", credentials: "omit", headers, body: JSON.stringify(body) };
  }

  // OpenAI Responses API
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const body: Record<string, unknown> = {
    ...(!usesThinking ? { temperature: resolvedTemp } : {}),
    ...extra,
    model: String(config.model || "").trim(),
    ...(systemText ? { instructions: systemText } : {}),
    input: conversation.map((msg) => ({
      role: msg.role === "assistant" ? "assistant" : "user",
      content: msg.content
    })),
    max_output_tokens: resolvedMaxTokens,
    stream: true
  };
  return { method: "POST", credentials: "omit", headers, body: JSON.stringify(body) };
}

export function extractInlineError(payload: unknown): ProviderInlineError | null {
  const obj = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
  if (!obj) return null;
  const rawErr = obj.error && typeof obj.error === "object"
    ? (obj.error as Record<string, unknown>)
    : obj.type === "error"
      ? obj
      : obj.type === "response.failed" && obj.response && typeof obj.response === "object"
        ? ((obj.response as Record<string, unknown>).error as Record<string, unknown> | undefined) || null
        : null;
  if (!rawErr) return null;
  const message = String(rawErr.message || rawErr.status || "AI stream returned an inline error").slice(0, 600);
  const code = String(rawErr.code || rawErr.status || rawErr.type || "").trim().slice(0, 64);
  const type = String(rawErr.type || "").trim().slice(0, 64);
  return { message, code, type };
}

export function extractCompletionUsage(payload: unknown): unknown {
  const obj = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
  if (!obj) return null;
  const interaction = obj.interaction && typeof obj.interaction === "object"
    ? (obj.interaction as Record<string, unknown>) : null;
  const message = obj.message && typeof obj.message === "object"
    ? (obj.message as Record<string, unknown>) : null;
  const response = obj.response && typeof obj.response === "object"
    ? (obj.response as Record<string, unknown>) : null;
  return obj.usage || obj.usageMetadata || obj.usage_metadata ||
    (message && message.usage) || (response && response.usage) ||
    (interaction && interaction.usage) || null;
}

export function extractFinishReason(payload: unknown): string {
  const obj = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
  if (!obj) return "";
  const choice = Array.isArray(obj.choices)
    ? (obj.choices[0] as Record<string, unknown> | undefined) : null;
  if (choice && typeof choice.finish_reason === "string" && choice.finish_reason) {
    return choice.finish_reason.slice(0, 64);
  }
  const candidate = Array.isArray(obj.candidates)
    ? (obj.candidates[0] as Record<string, unknown> | undefined) : null;
  if (candidate && typeof candidate.finishReason === "string" && candidate.finishReason) {
    return candidate.finishReason.slice(0, 64);
  }
  const delta = obj.delta && typeof obj.delta === "object"
    ? (obj.delta as Record<string, unknown>) : null;
  if (delta && typeof delta.stop_reason === "string" && delta.stop_reason) {
    return delta.stop_reason.slice(0, 64);
  }
  if (typeof obj.stop_reason === "string" && obj.stop_reason) {
    return obj.stop_reason.slice(0, 64);
  }
  const response = obj.response && typeof obj.response === "object"
    ? (obj.response as Record<string, unknown>) : null;
  if (response && typeof response.status === "string" && response.status) {
    return response.status.slice(0, 64);
  }
  return "";
}

function extractGeminiCandidateText(payload: Record<string, unknown>): string {
  const candidates = Array.isArray(payload.candidates) ? payload.candidates : [];
  const first = candidates[0] && typeof candidates[0] === "object"
    ? (candidates[0] as Record<string, unknown>) : null;
  const content = first && first.content && typeof first.content === "object"
    ? (first.content as Record<string, unknown>) : null;
  const parts = content && Array.isArray(content.parts) ? content.parts : [];
  let text = "";
  for (const part of parts) {
    if (!part || typeof part !== "object") continue;
    const rec = part as Record<string, unknown>;
    if (rec.thought === true) continue;
    if (typeof rec.text === "string") text += rec.text;
  }
  return text;
}

function extractAnthropicContentText(payload: Record<string, unknown>): string {
  const blocks = Array.isArray(payload.content) ? payload.content : [];
  let text = "";
  for (const block of blocks) {
    if (!block || typeof block !== "object") continue;
    const rec = block as Record<string, unknown>;
    if (rec.type === "text" && typeof rec.text === "string") text += rec.text;
  }
  return text;
}

function extractResponsesOutputText(payload: Record<string, unknown>): string {
  if (typeof payload.output_text === "string") return payload.output_text;
  const output = Array.isArray(payload.output) ? payload.output : [];
  let text = "";
  for (const item of output) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const content = Array.isArray(rec.content) ? rec.content : [];
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      const p = part as Record<string, unknown>;
      if ((p.type === "output_text" || p.type === "text") && typeof p.text === "string") {
        text += p.text;
      }
    }
  }
  return text;
}

export function parseProviderSseChunk(
  providerTypeValue: unknown,
  chunk: unknown
): ProviderChunkDelta {
  const error = extractInlineError(chunk);
  if (error) {
    return { delta: "", usage: null, finishReason: "", done: false, error };
  }
  const provider = normalizeAiProviderType(providerTypeValue, "openai");
  const obj = chunk && typeof chunk === "object" ? (chunk as Record<string, unknown>) : null;
  if (!obj) return { delta: "", usage: null, finishReason: "", done: false, error: null };

  if (provider === "anthropic") {
    const type = String(obj.type || "");
    if (type === "message_stop") {
      return { delta: "", usage: null, finishReason: "", done: true, error: null };
    }
    if (type === "content_block_delta") {
      const deltaObj = obj.delta && typeof obj.delta === "object"
        ? (obj.delta as Record<string, unknown>) : null;
      const delta = deltaObj && deltaObj.type === "text_delta" && typeof deltaObj.text === "string"
        ? deltaObj.text : "";
      return { delta, usage: null, finishReason: "", done: false, error: null };
    }
    return {
      delta: "",
      usage: extractCompletionUsage(obj),
      finishReason: extractFinishReason(obj),
      done: false,
      error: null
    };
  }

  if (provider === "gemini") {
    return {
      delta: extractGeminiCandidateText(obj),
      usage: extractCompletionUsage(obj),
      finishReason: extractFinishReason(obj),
      done: false,
      error: null
    };
  }

  if (provider === "openai-responses") {
    const type = String(obj.type || "");
    if (type === "response.output_text.delta") {
      return {
        delta: typeof obj.delta === "string" ? obj.delta : "",
        usage: null,
        finishReason: "",
        done: false,
        error: null
      };
    }
    if (type === "response.completed" || type === "response.incomplete") {
      return {
        delta: "",
        usage: extractCompletionUsage(obj),
        finishReason: extractFinishReason(obj),
        done: true,
        error: null
      };
    }
    return {
      delta: "",
      usage: extractCompletionUsage(obj),
      finishReason: extractFinishReason(obj),
      done: false,
      error: null
    };
  }

  // OpenAI Chat Completions (default)
  return {
    delta: aiCompletionText(obj),
    usage: extractCompletionUsage(obj),
    finishReason: extractFinishReason(obj),
    done: false,
    error: null
  };
}

export function parseProviderJsonResponse(
  providerTypeValue: unknown,
  payload: unknown
): ProviderJsonResult {
  const error = extractInlineError(payload);
  if (error) {
    return { text: "", usage: null, finishReason: "", error };
  }
  const provider = normalizeAiProviderType(providerTypeValue, "openai");
  const obj = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
  if (!obj) return { text: "", usage: null, finishReason: "", error: null };

  let text = "";
  if (provider === "anthropic") {
    text = extractAnthropicContentText(obj) || aiCompletionText(obj);
  } else if (provider === "gemini") {
    text = extractGeminiCandidateText(obj) || aiCompletionText(obj);
  } else if (provider === "openai-responses") {
    text = extractResponsesOutputText(obj) || aiCompletionText(obj);
  } else {
    text = aiCompletionText(obj);
  }
  return {
    text,
    usage: extractCompletionUsage(obj),
    finishReason: extractFinishReason(obj),
    error: null
  };
}
