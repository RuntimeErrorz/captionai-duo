// SSE, non-SSE, and bounded error-body readers for AI provider responses.

import { aiSseEvents } from "../shared/stream.ts";
import type { AiProviderType } from "../shared/types.ts";
import { AI_STREAM_COMPLETION_GRACE_MS } from "./state.ts";
import type { AiExtendedError } from "./types.ts";
import { parseProviderJsonResponse, parseProviderSseChunk } from "./provider-adapters.ts";

export interface StreamControlSignal {
  stop?: boolean;
  reason?: string;
  coverageComplete?: boolean;
  protocolDone?: boolean;
}

export type TextDeltaHandler = (delta: string, flush: boolean) => StreamControlSignal | void;

export interface AiStreamAttemptResult {
  response: Response;
  text: string;
  usage?: unknown;
  finishReason?: string;
  streamed?: boolean;
  earlyStopped?: boolean;
  earlyStopReason?: string;
  firstByteMs: number;
  totalMs: number;
}

const AI_ERROR_BODY_MAX_BYTES = 65536;

function mergeStreamingUsage(prev: unknown, next: unknown): unknown {
  if (!next || typeof next !== "object") return prev;
  if (!prev || typeof prev !== "object") return next;
  return { ...(prev as Record<string, unknown>), ...(next as Record<string, unknown>) };
}

function makeInlineProviderError(errorInfo: { message: string; code: string }): AiExtendedError {
  const err = new Error(errorInfo.message || "AI stream returned an inline error") as AiExtendedError;
  err.errorCode = "AI_SSE_PROVIDER_ERROR";
  if (errorInfo.code) err.providerCode = errorInfo.code;
  return err;
}

export async function readNonSseResponse(
  response: Response,
  firstByteMs: number,
  started: number,
  onTextDelta?: TextDeltaHandler | null,
  providerType?: AiProviderType
): Promise<AiStreamAttemptResult> {
  const payloadText = await response.text();
  let payload: unknown;
  try { payload = JSON.parse(payloadText); }
  catch (_e) {
    const error = new Error("AI service returned invalid completion JSON") as AiExtendedError;
    error.errorCode = "AI_RESPONSE_INVALID_JSON";
    throw error;
  }
  const parsed = parseProviderJsonResponse(providerType || "openai", payload);
  if (parsed.error) throw makeInlineProviderError(parsed.error);
  if (typeof onTextDelta === "function") onTextDelta(parsed.text, true);
  return {
    response,
    text: parsed.text,
    usage: parsed.usage,
    finishReason: parsed.finishReason,
    streamed: false,
    firstByteMs,
    totalMs: Date.now() - started
  };
}

export async function readSseResponse(
  response: Response,
  firstByteMs: number,
  started: number,
  onTextDelta: TextDeltaHandler | null | undefined,
  markStopped: (reason: string) => void,
  providerType?: AiProviderType
): Promise<AiStreamAttemptResult> {
  if (!response.body || typeof response.body.getReader !== "function") {
    const error = new Error("AI streaming response has no readable body") as AiExtendedError;
    error.errorCode = "AI_STREAM_BODY_UNREADABLE";
    throw error;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const resolvedProvider = providerType || "openai";
  let buffer = "";
  let content = "";
  let usage: unknown = null;
  let finishReason = "";
  let done = false;
  let stopDeadline = 0;
  let earlyStopped = false;
  let earlyStopReason = "";
  const applyStreamControl = (control: StreamControlSignal | void): boolean => {
    if (!control || typeof control !== "object") return false;
    if ((control.coverageComplete || control.protocolDone) && !stopDeadline) {
      stopDeadline = Date.now() + AI_STREAM_COMPLETION_GRACE_MS;
    }
    if (control.stop) {
      earlyStopped = true;
      earlyStopReason = String(control.reason || "observer-stop");
      return true;
    }
    return false;
  };
  type ReadOutcome = ReadableStreamReadResult<Uint8Array> | { ytdsGraceExpired: true };
  const readNextPart = async (): Promise<ReadOutcome> => {
    if (!stopDeadline) return reader.read();
    const remainingMs = stopDeadline - Date.now();
    if (remainingMs <= 0) return { ytdsGraceExpired: true };
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    const readPromise = reader.read();
    try {
      const winner = await Promise.race<ReadOutcome>([
        readPromise,
        new Promise((resolve) => {
          graceTimer = setTimeout(
            () => resolve({ ytdsGraceExpired: true }), remainingMs
          );
        })
      ]);
      if ("ytdsGraceExpired" in winner && winner.ytdsGraceExpired) readPromise.catch(() => {});
      return winner;
    } finally {
      if (graceTimer) clearTimeout(graceTimer);
    }
  };
  try {
    while (!done) {
      const part = await readNextPart();
      if ("ytdsGraceExpired" in part && part.ytdsGraceExpired) {
        earlyStopped = true;
        earlyStopReason = "completion-grace-expired";
        markStopped(earlyStopReason);
        try { await reader.cancel(earlyStopReason); } catch (_e) { /* already closed */ }
        break;
      }
      const chunkPart = part as ReadableStreamReadResult<Uint8Array>;
      buffer += decoder.decode(chunkPart.value || new Uint8Array(), { stream: !chunkPart.done });
      const parsed = aiSseEvents(buffer, !!chunkPart.done);
      buffer = parsed.rest;
      let observerStopped = false;
      for (const event of parsed.events) {
        if (event === "[DONE]") {
          done = true;
          break;
        }
        let chunk: unknown;
        try { chunk = JSON.parse(event); }
        catch (_e) {
          const error = new Error("AI service returned invalid SSE JSON") as AiExtendedError;
          error.errorCode = "AI_SSE_INVALID_JSON";
          throw error;
        }
        const piece = parseProviderSseChunk(resolvedProvider, chunk);
        if (piece.error) {
          throw makeInlineProviderError(piece.error);
        }
        if (piece.usage) {
          usage = resolvedProvider === "anthropic"
            ? mergeStreamingUsage(usage, piece.usage)
            : piece.usage;
        }
        if (piece.finishReason) finishReason = piece.finishReason;
        if (piece.delta) {
          content += piece.delta;
          if (typeof onTextDelta === "function" &&
              applyStreamControl(onTextDelta(piece.delta, false))) {
            observerStopped = true;
            break;
          }
        }
        if (piece.done) {
          done = true;
          break;
        }
      }
      if (observerStopped) {
        markStopped(earlyStopReason);
        try { await reader.cancel(earlyStopReason); } catch (_e) { /* already closed */ }
        break;
      }
      if (done && !chunkPart.done) {
        markStopped("sse-done");
        try { await reader.cancel("sse-done"); } catch (_e) { /* already closed */ }
        break;
      }
      if (chunkPart.done) break;
    }
  } catch (err: unknown) {
    // Only mark extension-initiated parse/inline-error aborts as stopped; a
    // reader.read() rejection may come from a mid-stream Chromium net::ERR_*.
    const code = err && typeof err === "object" ? (err as AiExtendedError).errorCode : "";
    if (code === "AI_SSE_INVALID_JSON" || code === "AI_SSE_PROVIDER_ERROR") {
      markStopped(code);
      try { await reader.cancel("sse-error"); } catch (_e) { /* already closed */ }
    }
    throw err;
  } finally {
    try { reader.releaseLock(); } catch (_e) { /* already released */ }
  }
  // Some compatible servers close a valid SSE body without a final [DONE].
  if (!done && !content && !finishReason && !usage) {
    const error = new Error("AI SSE stream ended without content") as AiExtendedError;
    error.errorCode = "AI_SSE_EMPTY";
    throw error;
  }
  if (!earlyStopped && typeof onTextDelta === "function") onTextDelta("", true);
  return {
    response,
    text: content,
    usage,
    streamed: true,
    finishReason,
    earlyStopped,
    earlyStopReason,
    firstByteMs,
    totalMs: Date.now() - started
  };
}

export async function readBoundedResponseText(
  response: Response | null | undefined,
  maxBytes?: number,
  markStopped?: ((reason: string) => void) | null
): Promise<string> {
  const limit = Math.max(1024, Number(maxBytes) || AI_ERROR_BODY_MAX_BYTES);
  if (!response || !response.body || typeof response.body.getReader !== "function") {
    const raw = response && typeof response.text === "function" ? await response.text() : "";
    return String(raw || "").slice(0, limit);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let out = "";
  try {
    while (bytes < limit) {
      const part = await reader.read();
      if (part.done) break;
      const chunk = part.value || new Uint8Array();
      const remaining = limit - bytes;
      const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
      bytes += slice.byteLength;
      out += decoder.decode(slice, { stream: bytes < limit });
      if (bytes >= limit) {
        if (typeof markStopped === "function") markStopped("error-body-limit");
        try { await reader.cancel("error-body-limit"); } catch (_e) { /* ignore */ }
        break;
      }
    }
    out += decoder.decode();
  } finally {
    try { reader.releaseLock(); } catch (_e) { /* ignore */ }
  }
  return out;
}
