// AI HTTP streaming, retry, timeout, and permission transport.

import {
  AI_DEFAULT_BASE_URL,
  AI_DEFAULT_MODEL,
  aiCredentialScope,
  aiEndpointKind,
  aiHostPermissionPattern,
  aiRequestProfileScope,
  inferAiProviderType,
  normalizeAiBaseUrl,
  normalizeAiContextCount,
  normalizeAiProviderType,
  normalizeAiRateLimitRpm,
  parseAiExtraBody
} from "../shared/core.ts";
import type { AiProviderType, ChannelGlossaryEntry, VideoMetadata } from "../shared/types.ts";
import {
  AI_MAX_ATTEMPTS,
  AI_RETRY_AFTER_ATTEMPT_MAX_MS,
  AI_RETRY_AFTER_FINAL_MAX_MS,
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
import {
  buildProviderRequest,
  resolveProviderEndpointUrl
} from "./provider-adapters.ts";
import {
  readBoundedResponseText,
  readNonSseResponse,
  readSseResponse
} from "./sse.ts";
import type {
  AiStreamAttemptResult,
  StreamControlSignal,
  TextDeltaHandler
} from "./sse.ts";

export { readBoundedResponseText, readNonSseResponse, readSseResponse };
export type { AiStreamAttemptResult, StreamControlSignal, TextDeltaHandler };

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

const AI_ERROR_BODY_MAX_BYTES = 65536;

export async function fetchAiStreamWithTimeout(
  url: string,
  options: RequestInit & { headers?: Record<string, string> },
  timeoutMs: number,
  connectTimeoutMs: number,
  externalSignal?: AbortSignal | null,
  onHeaders?: ((response: Response, firstByteMs: number) => void) | null,
  onTextDelta?: TextDeltaHandler | null,
  providerType?: AiProviderType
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
      const text = await readBoundedResponseText(response, AI_ERROR_BODY_MAX_BYTES, markStopped);
      return { response, text, firstByteMs, totalMs: Date.now() - started };
    }
    const contentType = String(response.headers.get("Content-Type") || "").toLowerCase();
    if (!contentType.includes("text/event-stream")) {
      return await readNonSseResponse(response, firstByteMs, started, onTextDelta, providerType);
    }
    return await readSseResponse(response, firstByteMs, started, onTextDelta, markStopped, providerType);
  } catch (cause: unknown) {
    const c = cause && typeof cause === "object" ? (cause as AiExtendedError) : null;
    const err = new Error((c && c.message) || "AI HTTP attempt failed") as AiExtendedError;
    err.name = (c && c.name) || "Error";
    err.phase = response ? "body" : "connect";
    err.elapsedMs = Date.now() - started;
    err.timedOut = timedOut;
    err.connectTimedOut = connectTimedOut;
    err.errorCode = String((c && c.errorCode) || "");
    if (c && c.providerCode) err.providerCode = String(c.providerCode);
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
    nestedObj ? nestedObj.status : "",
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

export async function getAiConfig(): Promise<AiRuntimeConfig> {
  const [stored, local] = await Promise.all([
    chrome.storage.sync.get([
      "aiProviderType", "aiBaseUrl", "aiModel", "aiRateLimitRpm", "aiContextPast", "aiContextFuture"
    ]),
    chrome.storage.local.get({ aiExtraBodyProfiles: {} })
  ]);
  const rawBaseUrl = stored.aiBaseUrl === undefined ? AI_DEFAULT_BASE_URL : stored.aiBaseUrl;
  const baseUrl = normalizeAiBaseUrl(rawBaseUrl);
  const rawModel = stored.aiModel === undefined ? AI_DEFAULT_MODEL : stored.aiModel;
  const model = String(rawModel == null ? "" : rawModel).trim().slice(0, 160);
  const inferredProvider = inferAiProviderType(baseUrl);
  const providerType = stored.aiProviderType === undefined
    ? inferredProvider
    : normalizeAiProviderType(stored.aiProviderType, inferredProvider);
  const endpointKind = aiEndpointKind(baseUrl);
  const profiles = local.aiExtraBodyProfiles && typeof local.aiExtraBodyProfiles === "object"
    ? (local.aiExtraBodyProfiles as Record<string, unknown>) : {};
  const profileScope = aiRequestProfileScope(baseUrl, model, providerType);
  const legacyScope = aiRequestProfileScope(baseUrl, model);
  const rawExtra = (profileScope && profiles[profileScope]) || (legacyScope && profiles[legacyScope]) || "";
  const parsedExtra = parseAiExtraBody(rawExtra);
  return {
    providerType,
    endpointKind,
    baseUrl,
    endpoint: resolveProviderEndpointUrl(baseUrl, providerType, model, true),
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
    : (cause && cause.errorCode === "AI_SSE_PROVIDER_ERROR" && cause.message) || "AI request failed") as AiExtendedError;
  err.netfail = !cancelled;
  err.cancelled = cancelled;
  err.timeout = aborted && !cancelled;
  err.connectTimeout = !!(cause && cause.connectTimedOut && !cancelled);
  err.errorCode = cancelled ? "AI_CANCELLED" :
    String((cause && cause.errorCode) || "") ||
    (err.connectTimeout ? "AI_CONNECT_TIMEOUT" :
      err.timeout ? "AI_TIMEOUT" :
      (String(attemptInfo.netError || "") || "AI_NETWORK_ERROR"));
  if (cause && cause.providerCode) err.providerCode = String(cause.providerCode);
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
  const providerType = normalizeAiProviderType(config.providerType, "openai");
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
    typeof trace.onTextDelta === "function" ? trace.onTextDelta : null,
    providerType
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
  const requestOptions = buildProviderRequest(
    config, apiKey, messages, maxTokens, temperature, { jsonLines: !!trace.jsonLines }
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
    ? await recordAiTokenUsage(responseUsage, {
        providerType: normalizeAiProviderType(config.providerType, "openai"),
        baseUrl: config.baseUrl,
        model: config.model,
        requestClass
      })
    : null;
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
    const exhausted = finishReason === "length" || finishReason === "max_tokens" || finishReason === "incomplete";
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
