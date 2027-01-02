// AI HTTP streaming, retry, timeout, and permission transport.

import {
  AI_DEFAULT_BASE_URL,
  AI_DEFAULT_MODEL,
  aiChatCompletionBody,
  aiChatCompletionsUrl,
  aiCompletionText,
  aiCredentialScope,
  aiEndpointKind,
  aiHostPermissionPattern,
  aiRequestProfileScope,
  normalizeAiBaseUrl,
  normalizeAiContextCount,
  normalizeAiRateLimitRpm,
  parseAiExtraBody
} from "../shared/core.ts";
import { aiSseEvents } from "../shared/stream.ts";
import type { ChannelGlossaryEntry, VideoMetadata } from "../shared/types.ts";
import {
  AI_MAX_ATTEMPTS,
  AI_RETRY_AFTER_ATTEMPT_MAX_MS,
  AI_RETRY_AFTER_FINAL_MAX_MS,
  AI_STREAM_COMPLETION_GRACE_MS,
  appendDebug,
  parseRetryAfterMs,
  recordAiTokenUsage,
  rememberDebugSecrets,
  retryDelayMs
} from "./state.ts";
import type { AiExtendedError, AiRuntimeConfig } from "./state.ts";
import {
  AI_NETWORK_TRACE_HEADER,
  aiNetworkAttemptTraceId,
  aiNetworkFailureForTrace,
  markAiNetworkTraceQuiet,
  markAiNetworkTraceStopped
} from "./network.ts";
import {
  AI_CONNECT_TIMEOUT_RETRY_FACTOR,
  AI_MAX_CONNECT_TIMEOUT_MS,
  aiConnectTimeoutMs,
  aiDelay,
  aiTotalTimeoutMs,
  recordAiCompleteResponse,
  recordAiFirstByte,
  waitForAiRequestSlot
} from "./rate-limit.ts";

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

export interface AiCompletionTrace {
  debug?: boolean;
  urgent?: boolean;
  jsonLines?: boolean;
  requestId?: string;
  requestClass?: string;
  commitGuardLocal?: number;
  onProgress?: (translations: unknown[]) => void;
  onRegisterPromote?: (fn: () => void) => void;
  onAttemptStart?: (attempt: number) => void;
  onTextDelta?: TextDeltaHandler;
  hasStreamProgress?: () => boolean;
  videoMetadata?: VideoMetadata | null;
  channelGlossary?: ChannelGlossaryEntry[] | null;
}

function extractCompletionUsage(payload: unknown): unknown {
  const obj = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
  if (!obj) return null;
  const interaction = obj.interaction && typeof obj.interaction === "object"
    ? (obj.interaction as Record<string, unknown>) : null;
  return obj.usage || obj.usageMetadata || obj.usage_metadata || (interaction && interaction.usage) || null;
}

function extractFinishReason(payload: unknown): string {
  const obj = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
  const choice = obj && Array.isArray(obj.choices)
    ? (obj.choices[0] as Record<string, unknown> | undefined) : null;
  return choice && typeof choice.finish_reason === "string" && choice.finish_reason
    ? choice.finish_reason.slice(0, 64) : "";
}

async function readNonSseResponse(
  response: Response,
  firstByteMs: number,
  started: number,
  onTextDelta?: TextDeltaHandler | null
): Promise<AiStreamAttemptResult> {
  const payloadText = await response.text();
  let payload: unknown;
  try { payload = JSON.parse(payloadText); }
  catch (_e) {
    const error = new Error("AI service returned invalid completion JSON") as AiExtendedError;
    error.errorCode = "AI_RESPONSE_INVALID_JSON";
    throw error;
  }
  const text = aiCompletionText(payload);
  if (typeof onTextDelta === "function") onTextDelta(text, true);
  return {
    response,
    text,
    usage: extractCompletionUsage(payload),
    finishReason: extractFinishReason(payload),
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
  markStopped: (reason: string) => void
): Promise<AiStreamAttemptResult> {
  if (!response.body || typeof response.body.getReader !== "function") {
    const error = new Error("AI streaming response has no readable body") as AiExtendedError;
    error.errorCode = "AI_STREAM_BODY_UNREADABLE";
    throw error;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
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
        const chunkUsage = extractCompletionUsage(chunk);
        if (chunkUsage) usage = chunkUsage;
        const reason = extractFinishReason(chunk);
        if (reason) finishReason = reason;
        const delta = aiCompletionText(chunk);
        content += delta;
        if (delta && typeof onTextDelta === "function" &&
            applyStreamControl(onTextDelta(delta, false))) {
          observerStopped = true;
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
    // Only mark extension-initiated parse aborts as stopped; a reader.read()
    // rejection may come from a mid-stream Chromium net::ERR_* failure or an
    // already-recorded timeout/cancellation whose reason must be preserved.
    if (err && typeof err === "object" && (err as AiExtendedError).errorCode === "AI_SSE_INVALID_JSON") {
      markStopped("AI_SSE_INVALID_JSON");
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

const AI_ERROR_BODY_MAX_BYTES = 65536;

export async function readBoundedResponseText(response: Response | null | undefined, maxBytes?: number): Promise<string> {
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

export async function fetchAiStreamWithTimeout(
  url: string,
  options: RequestInit & { headers?: Record<string, string> },
  timeoutMs: number,
  connectTimeoutMs: number,
  externalSignal?: AbortSignal | null,
  onHeaders?: ((response: Response, firstByteMs: number) => void) | null,
  onTextDelta?: TextDeltaHandler | null
): Promise<AiStreamAttemptResult> {
  const controller = new AbortController();
  const started = Date.now();
  let response: Response | null = null;
  let timedOut = false;
  let connectTimedOut = false;
  const traceId = options && options.headers && options.headers[AI_NETWORK_TRACE_HEADER];
  const markStopped = (reason: string) => {
    if (traceId && typeof markAiNetworkTraceStopped === "function") markAiNetworkTraceStopped(traceId, reason);
  };
  const abortFromExternal = () => { markStopped("cancelled"); controller.abort(); };
  if (externalSignal) {
    if (externalSignal.aborted) { markStopped("cancelled"); controller.abort(); }
    else externalSignal.addEventListener("abort", abortFromExternal, { once: true });
  }
  const resolvedConnectMs = Math.min(timeoutMs, Math.max(50, Number(connectTimeoutMs) || timeoutMs));
  const timer = setTimeout(() => {
    if (!response) {
      connectTimedOut = true;
      markStopped("connect-timeout");
    } else {
      timedOut = true;
      markStopped("timeout");
    }
    controller.abort();
  }, timeoutMs);
  const connectTimer = resolvedConnectMs < timeoutMs ? setTimeout(() => {
    if (response) return;
    connectTimedOut = true;
    markStopped("connect-timeout");
    controller.abort();
  }, resolvedConnectMs) : null;
  try {
    response = await fetch(url, { ...options, signal: controller.signal });
    if (connectTimer) clearTimeout(connectTimer);
    const firstByteMs = Date.now() - started;
    if (typeof onHeaders === "function") onHeaders(response, firstByteMs);
    if (!response.ok) {
      const text = await readBoundedResponseText(response, AI_ERROR_BODY_MAX_BYTES);
      return { response, text, firstByteMs, totalMs: Date.now() - started };
    }
    const contentType = String(response.headers.get("Content-Type") || "").toLowerCase();
    if (!contentType.includes("text/event-stream")) {
      return await readNonSseResponse(response, firstByteMs, started, onTextDelta);
    }
    return await readSseResponse(response, firstByteMs, started, onTextDelta, markStopped);
  } catch (cause: unknown) {
    const c = cause && typeof cause === "object" ? (cause as AiExtendedError) : null;
    const err = new Error((c && c.message) || "AI HTTP attempt failed") as AiExtendedError;
    err.name = (c && c.name) || "Error";
    err.phase = response ? "body" : "connect";
    err.elapsedMs = Date.now() - started;
    err.timedOut = timedOut;
    err.connectTimedOut = connectTimedOut;
    err.errorCode = String((c && c.errorCode) || "");
    throw err;
  } finally {
    clearTimeout(timer);
    if (connectTimer) clearTimeout(connectTimer);
    if (externalSignal) externalSignal.removeEventListener("abort", abortFromExternal);
  }
}

function aiProviderErrorCode(responseText: unknown): string {
  let payload: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(String(responseText || ""));
    if (!parsed || typeof parsed !== "object") return "";
    payload = parsed as Record<string, unknown>;
  } catch (_e) { return ""; }
  const nested = payload.error;
  const nestedObj = nested && typeof nested === "object" ? (nested as Record<string, unknown>) : null;
  const candidates = [
    nestedObj ? nestedObj.code : "",
    nestedObj ? nestedObj.type : "",
    typeof nested === "string" ? nested : "",
    payload.code,
    payload.type
  ];
  for (const value of candidates) {
    const code = String(value == null ? "" : value).trim();
    if (code.length <= 64 && /^[A-Za-z][A-Za-z0-9_.:-]*$/.test(code)) return code;
  }
  return "";
}

function annotateAiHttpError(
  errorValue: unknown,
  response: Response | null | undefined,
  responseText: unknown
): AiExtendedError {
  const error = (errorValue instanceof Error
    ? errorValue : new Error(String(errorValue || "AI HTTP request failed"))) as AiExtendedError;
  const status = Number(response && response.status);
  error.httpStatus = Number.isInteger(status) ? status : 0;
  error.errorCode = Number.isInteger(status) && status >= 100 && status <= 599
    ? `HTTP_${status}` : "AI_HTTP_UNKNOWN";
  const providerCode = aiProviderErrorCode(responseText);
  if (providerCode) error.providerCode = providerCode;
  return error;
}

export function sendTranslationBatchProgress(
  sender: chrome.runtime.MessageSender | null | undefined,
  payload: unknown
): void {
  const tabId = sender && sender.tab && sender.tab.id;
  if (!Number.isInteger(tabId)) return;
  const callback = () => { void chrome.runtime.lastError; };
  try {
    if (sender && Number.isInteger(sender.frameId)) {
      chrome.tabs.sendMessage(tabId!, payload, { frameId: sender.frameId }, callback);
    } else {
      chrome.tabs.sendMessage(tabId!, payload, callback);
    }
  } catch (_e) { /* content frame closed or navigated */ }
}

export async function getAiConfig(): Promise<AiRuntimeConfig> {
  const [stored, local] = await Promise.all([
    chrome.storage.sync.get([
      "aiBaseUrl", "aiModel", "aiRateLimitRpm", "aiContextPast", "aiContextFuture"
    ]),
    chrome.storage.local.get({ aiExtraBodyProfiles: {} })
  ]);
  const rawBaseUrl = stored.aiBaseUrl === undefined ? AI_DEFAULT_BASE_URL : stored.aiBaseUrl;
  const baseUrl = normalizeAiBaseUrl(rawBaseUrl);
  const rawModel = stored.aiModel === undefined ? AI_DEFAULT_MODEL : stored.aiModel;
  const model = String(rawModel == null ? "" : rawModel).trim().slice(0, 160);
  const endpointKind = aiEndpointKind(baseUrl);
  const profiles = local.aiExtraBodyProfiles && typeof local.aiExtraBodyProfiles === "object"
    ? (local.aiExtraBodyProfiles as Record<string, unknown>) : {};
  const profileScope = aiRequestProfileScope(baseUrl, model);
  const parsedExtra = parseAiExtraBody(profileScope ? profiles[profileScope] || "" : "");
  return {
    endpointKind,
    baseUrl,
    endpoint: aiChatCompletionsUrl(baseUrl),
    model,
    extraBody: parsedExtra.ok ? parsedExtra.value : {},
    extraBodyCanonical: parsedExtra.ok ? parsedExtra.canonical : "{}",
    rateLimitRpm: normalizeAiRateLimitRpm(stored.aiRateLimitRpm, 0),
    contextPast: normalizeAiContextCount(stored.aiContextPast, 1),
    contextFuture: normalizeAiContextCount(stored.aiContextFuture, 1)
  };
}

export async function aiApiKeyForConfig(config: Partial<AiRuntimeConfig> | null | undefined): Promise<string> {
  const scope = aiCredentialScope(config && config.baseUrl);
  if (!scope) return "";
  const stored = await chrome.storage.local.get({ aiApiKeys: {} });
  const keys = stored.aiApiKeys && typeof stored.aiApiKeys === "object"
    ? (stored.aiApiKeys as Record<string, unknown>) : {};
  // A key is optional: local or keyless endpoints work without one, and a
  // provider that needs it answers 401/403, which is reported as such.
  const key = String(keys[scope] || "").trim();
  if (key && typeof rememberDebugSecrets === "function") rememberDebugSecrets([key]);
  return key;
}

export async function ensureAiHostPermission(config: Partial<AiRuntimeConfig>): Promise<void> {
  const permissions = chrome.permissions;
  if (!permissions || typeof permissions.contains !== "function") return;
  const pattern = aiHostPermissionPattern(config.baseUrl);
  if (pattern) {
    try {
      if (await permissions.contains({ origins: [pattern] })) return;
    } catch (_e) { /* invalid match pattern (e.g. IPv6) treated as missing permission */ }
  }
  const err = new Error("AI API host permission has not been granted") as AiExtendedError;
  err.needsPermission = true;
  err.errorCode = "AI_HOST_PERMISSION_MISSING";
  throw err;
}

function aiCompletionRequestOptions(
  config: Partial<AiRuntimeConfig>,
  apiKey: string,
  messages: unknown,
  maxTokens?: number,
  temperature?: number,
  jsonLines?: boolean
): { method: string; credentials: RequestCredentials; headers: Record<string, string>; body: string } {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  return {
    method: "POST",
    credentials: "omit",
    headers,
    body: JSON.stringify(aiChatCompletionBody(
      config, messages, maxTokens || 2048, temperature == null ? 0.2 : temperature,
      { jsonLines }
    ))
  };
}

function recordAiAttemptResult(attemptInfo: Record<string, unknown>, result: AiStreamAttemptResult): void {
  const text = String(result.text || "");
  attemptInfo.totalMs = result.totalMs;
  attemptInfo.bodyMs = Math.max(0, result.totalMs - result.firstByteMs);
  attemptInfo.responseChars = text.length;
  attemptInfo.earlyStopped = !!result.earlyStopped;
  attemptInfo.earlyStopReason = String(result.earlyStopReason || "");
  if (result.finishReason) attemptInfo.finishReason = String(result.finishReason);
  if (!result.response.ok) {
    const providerCode = aiProviderErrorCode(text);
    if (providerCode) attemptInfo.providerCode = providerCode;
  }
}

function aiAttemptNetworkError(
  cause: AiExtendedError | null,
  cancelled: boolean,
  attemptInfo: Record<string, unknown>,
  attempts: Record<string, unknown>[]
): AiExtendedError {
  const aborted = !!(cause && (cause.name === "AbortError" || cause.timedOut || cause.connectTimedOut));
  const err = new Error(aborted
    ? (cancelled ? "AI request cancelled" : "AI request timed out")
    : "AI request failed") as AiExtendedError;
  err.netfail = !cancelled;
  err.cancelled = cancelled;
  err.timeout = aborted && !cancelled;
  err.connectTimeout = !!(cause && cause.connectTimedOut && !cancelled);
  err.errorCode = cancelled ? "AI_CANCELLED" :
    String((cause && cause.errorCode) || "") ||
    (err.connectTimeout ? "AI_CONNECT_TIMEOUT" :
      err.timeout ? "AI_TIMEOUT" :
      (String(attemptInfo.netError || "") || "AI_NETWORK_ERROR"));
  if (attemptInfo.netError) err.netError = String(attemptInfo.netError);
  err.httpDiagnostics = { attempts };
  return err;
}

function aiAttemptTraceFields(trace: AiCompletionTrace, attemptInfo: Record<string, unknown>) {
  return {
    requestId: trace.requestId || "",
    requestClass: trace.requestClass || "",
    attempt: attemptInfo.attempt
  };
}

async function fetchAiCompletionAttempt(
  config: AiRuntimeConfig,
  requestOptions: { method: string; credentials: RequestCredentials; headers: Record<string, string>; body: string },
  attemptInfo: Record<string, unknown>,
  trace: AiCompletionTrace,
  externalSignal?: AbortSignal | null
): Promise<AiStreamAttemptResult> {
  if (!trace.debug && typeof markAiNetworkTraceQuiet === "function") {
    markAiNetworkTraceQuiet(attemptInfo.networkTraceId);
  }
  const attemptOptions = {
    ...requestOptions,
    headers: { ...requestOptions.headers, [AI_NETWORK_TRACE_HEADER]: String(attemptInfo.networkTraceId) }
  };
  const result = await fetchAiStreamWithTimeout(
    config.endpoint,
    attemptOptions,
    Number(attemptInfo.timeoutMs),
    Number(attemptInfo.connectTimeoutMs),
    externalSignal,
    (response, firstByteMs) => {
      attemptInfo.firstByteMs = firstByteMs;
      if (response.ok) recordAiFirstByte(config, firstByteMs);
      attemptInfo.status = response.status;
      if (trace.debug) appendDebug("background", "ai-http-first-byte", {
        ...aiAttemptTraceFields(trace, attemptInfo),
        firstByteMs,
        status: response.status
      });
    },
    typeof trace.onTextDelta === "function" ? trace.onTextDelta : null
  );
  recordAiAttemptResult(attemptInfo, result);
  if (result.response.ok && !attemptInfo.earlyStopped) recordAiCompleteResponse(config, result.totalMs);
  if (trace.debug) appendDebug("background", "ai-http-body-complete", {
    ...aiAttemptTraceFields(trace, attemptInfo),
    status: result.response.status,
    firstByteMs: result.firstByteMs,
    bodyMs: attemptInfo.bodyMs,
    totalMs: result.totalMs,
    responseChars: String(result.text || "").length,
    earlyStopped: attemptInfo.earlyStopped,
    earlyStopReason: attemptInfo.earlyStopReason,
    finishReason: attemptInfo.finishReason || ""
  });
  return result;
}

// Network-level failures retry only while nothing has streamed: once units
// were delivered, a replay could duplicate or reorder committed captions.
async function noteAiAttemptFailure(
  cause: AiExtendedError | null,
  attemptInfo: Record<string, unknown>,
  trace: AiCompletionTrace,
  externalSignal: AbortSignal | null | undefined,
  attempt: number
): Promise<{ cancelled: boolean; willRetry: boolean; delayMs: number }> {
  attemptInfo.phase = (cause && cause.phase) || "unknown";
  attemptInfo.totalMs = Number(cause && cause.elapsedMs) || 0;
  attemptInfo.timeout = !!(cause && cause.timedOut);
  attemptInfo.connectTimeout = !!(cause && cause.connectTimedOut);
  // webRequest's onErrorOccurred normally precedes the rejected Fetch
  // promise, but yield once so its net::ERR_* detail can join this attempt.
  await aiDelay(0);
  const networkFailure = typeof aiNetworkFailureForTrace === "function"
    ? aiNetworkFailureForTrace(attemptInfo.networkTraceId) : null;
  if (networkFailure) attemptInfo.netError = networkFailure.error;
  const cancelled = !!(externalSignal && externalSignal.aborted) || !!(cause && cause.cancelled);
  const hasStreamProgress = typeof trace.hasStreamProgress === "function" &&
    trace.hasStreamProgress();
  const willRetry = !cancelled && !hasStreamProgress && attempt + 1 < AI_MAX_ATTEMPTS;
  const delayMs = willRetry ? retryDelayMs(null, attempt) : 0;
  if (trace.debug) appendDebug("background", "ai-http-attempt-error", {
    ...aiAttemptTraceFields(trace, attemptInfo),
    phase: attemptInfo.phase,
    durationMs: attemptInfo.totalMs,
    timeout: attemptInfo.timeout,
    connectTimeout: attemptInfo.connectTimeout,
    connectTimeoutMs: attemptInfo.connectTimeoutMs,
    cancelled,
    willRetry,
    retryDelayMs: delayMs,
    error: String(cause),
    netError: attemptInfo.netError || "",
    networkTraceId: attemptInfo.networkTraceId
  });
  return { cancelled, willRetry, delayMs };
}

function finalRetryAfterMs(res: Response | null | undefined): number {
  return parseRetryAfterMs(res, AI_RETRY_AFTER_FINAL_MAX_MS);
}

export async function aiRawCompletion(
  config: AiRuntimeConfig,
  messages: unknown,
  externalSignal?: AbortSignal | null,
  maxTokens?: number,
  temperature?: number,
  traceValue?: AiCompletionTrace | null
): Promise<{ raw: string; diagnostics: { attempts: Record<string, unknown>[] } }> {
  if (!config.endpoint || !config.model) {
    const err = new Error("AI API Base URL or model is not configured") as AiExtendedError;
    err.needsConfig = true;
    err.errorCode = "AI_CONFIG_MISSING";
    throw err;
  }
  const apiKey = await aiApiKeyForConfig(config);
  await ensureAiHostPermission(config);
  const trace: AiCompletionTrace = traceValue && typeof traceValue === "object" ? traceValue : {};
  const requestOptions = aiCompletionRequestOptions(
    config, apiKey, messages, maxTokens, temperature, !!trace.jsonLines
  );

  let res: Response | undefined;
  let responseText = "";
  let responseUsage: unknown = null;
  const attempts: Record<string, unknown>[] = [];
  const timeoutMs = aiTotalTimeoutMs(config);
  const requestClass = String(trace.requestClass || "");
  let promotedUrgent = !!(trace.urgent || requestClass.startsWith("urgent"));
  let promoteSlotWaiter: (() => void) | null = null;
  if (typeof trace.onRegisterPromote === "function") {
    trace.onRegisterPromote(() => {
      promotedUrgent = true;
      if (typeof promoteSlotWaiter === "function") promoteSlotWaiter();
    });
  }
  let connectTimeoutMs = aiConnectTimeoutMs(config, promotedUrgent);
  for (let attempt = 0; attempt < AI_MAX_ATTEMPTS; attempt++) {
    const attemptNumber = attempt + 1;
    const networkTraceId = aiNetworkAttemptTraceId(trace.requestId, attemptNumber);
    const attemptInfo: Record<string, unknown> = {
      attempt: attemptNumber, timeoutMs, connectTimeoutMs, networkTraceId
    };
    attempts.push(attemptInfo);
    const isUrgent = promotedUrgent;
    try {
      attemptInfo.rateWaitMs = await waitForAiRequestSlot(
        config, externalSignal, isUrgent,
        (fn) => { promoteSlotWaiter = fn; }
      );
      promoteSlotWaiter = null;
    } catch (slotErr: unknown) {
      promoteSlotWaiter = null;
      if (slotErr && typeof slotErr === "object") {
        (slotErr as AiExtendedError).httpDiagnostics = { attempts };
      }
      throw slotErr;
    }
    if (typeof trace.onAttemptStart === "function") trace.onAttemptStart(attemptNumber);
    if (trace.debug) appendDebug("background", "ai-http-attempt-start", {
      requestId: trace.requestId || "",
      requestClass: trace.requestClass || "",
      attempt: attemptNumber,
      timeoutMs,
      connectTimeoutMs,
      networkTraceId,
      rateWaitMs: attemptInfo.rateWaitMs,
      requestChars: requestOptions.body.length
    });
    try {
      const result = await fetchAiCompletionAttempt(
        config, requestOptions, attemptInfo, trace, externalSignal
      );
      res = result.response;
      responseText = result.text;
      responseUsage = result.usage || null;
    } catch (cause: unknown) {
      const errCause = cause && typeof cause === "object" ? (cause as AiExtendedError) : null;
      const failure = await noteAiAttemptFailure(errCause, attemptInfo, trace, externalSignal, attempt);
      if (failure.willRetry) {
        if (attemptInfo.connectTimeout) {
          recordAiFirstByte(config, connectTimeoutMs);
          connectTimeoutMs = Math.min(
            AI_MAX_CONNECT_TIMEOUT_MS, Math.ceil(connectTimeoutMs * AI_CONNECT_TIMEOUT_RETRY_FACTOR)
          );
        }
        try { await aiDelay(failure.delayMs, externalSignal); }
        catch (delayErr: unknown) {
          if (delayErr && typeof delayErr === "object") {
            (delayErr as AiExtendedError).httpDiagnostics = { attempts };
          }
          throw delayErr;
        }
        continue;
      }
      throw aiAttemptNetworkError(errCause, failure.cancelled, attemptInfo, attempts);
    }
    if (res.status === 401 || res.status === 403) {
      const err = annotateAiHttpError(new Error("AI API key was rejected"), res, responseText);
      err.needsKey = true;
      err.httpDiagnostics = { attempts };
      throw err;
    }
    if ([408, 429, 500, 502, 503, 504].includes(res.status) &&
        attempt + 1 < AI_MAX_ATTEMPTS) {
      // If a 429 explicitly asks for a backoff longer than our per-attempt cap,
      // release the worker slot and surface retryAfterMs to the content scheduler
      // instead of burning RPM quota retrying prematurely.
      if (res.status === 429 && finalRetryAfterMs(res) > AI_RETRY_AFTER_ATTEMPT_MAX_MS) {
        break;
      }
      const delayMs = retryDelayMs(res, attempt);
      attemptInfo.retryStatus = res.status;
      attemptInfo.retryDelayMs = delayMs;
      if (trace.debug) appendDebug("background", "ai-http-retry", {
        requestId: trace.requestId || "",
        requestClass: trace.requestClass || "",
        attempt: attemptNumber,
        status: res.status,
        retryDelayMs: delayMs
      });
      try { await aiDelay(delayMs, externalSignal); }
      catch (delayErr: unknown) {
        if (delayErr && typeof delayErr === "object") {
          (delayErr as AiExtendedError).httpDiagnostics = { attempts };
        }
        throw delayErr;
      }
      continue;
    }
    break;
  }
  if (!res || !res.ok) {
    const err = annotateAiHttpError(
      new Error(`AI HTTP ${res ? res.status : "unknown"}`), res, responseText
    );
    err.rateLimited = !!(res && res.status === 429);
    if (err.rateLimited) {
      const retryAfterMs = finalRetryAfterMs(res);
      if (retryAfterMs > 0) err.retryAfterMs = retryAfterMs;
    }
    err.httpDiagnostics = { attempts };
    throw err;
  }
  const usage = typeof recordAiTokenUsage === "function"
    ? await recordAiTokenUsage(responseUsage) : null;
  const raw = String(responseText || "").trim();
  if (trace.debug) appendDebug("background", "ai-token-usage", {
    requestId: trace.requestId || "",
    requestClass: trace.requestClass || "",
    reported: !!usage,
    usage
  });
  if (!raw) {
    const last = attempts[attempts.length - 1] || {};
    const finishReason = String(last.finishReason || "").toLowerCase();
    const filtered = /filter|safety|recitation|block/.test(finishReason);
    const exhausted = finishReason === "length" || finishReason === "max_tokens";
    const err = new Error(filtered
      ? "AI provider blocked the response"
      : exhausted ? "AI response hit its output limit before any text"
      : "AI service returned an empty answer") as AiExtendedError;
    err.errorCode = filtered ? "AI_PROVIDER_FILTERED"
      : exhausted ? "AI_OUTPUT_EXHAUSTED" : "AI_RESPONSE_EMPTY";
    if (finishReason) err.providerCode = finishReason;
    err.httpDiagnostics = { attempts };
    throw err;
  }
  return { raw, diagnostics: { attempts } };
}
