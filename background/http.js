// AI HTTP streaming, retry, timeout, and permission transport.
"use strict";

function extractCompletionUsage(payload) {
  return payload && (payload.usage || payload.usageMetadata ||
    payload.usage_metadata || payload.interaction && payload.interaction.usage) || null;
}

function extractFinishReason(payload) {
  const choice = payload && Array.isArray(payload.choices) ? payload.choices[0] : null;
  return choice && typeof choice.finish_reason === "string" && choice.finish_reason
    ? choice.finish_reason.slice(0, 64) : "";
}

async function readNonSseResponse(response, firstByteMs, started, onTextDelta) {
  const payloadText = await response.text();
  let payload;
  try { payload = JSON.parse(payloadText); }
  catch (_e) {
    const error = new Error("AI service returned invalid completion JSON");
    error.errorCode = "AI_RESPONSE_INVALID_JSON";
    throw error;
  }
  const text = YTDS_SHARED.aiCompletionText(payload);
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

async function readSseResponse(response, firstByteMs, started, onTextDelta, markStopped) {
  if (!response.body || typeof response.body.getReader !== "function") {
    const error = new Error("AI streaming response has no readable body");
    error.errorCode = "AI_STREAM_BODY_UNREADABLE";
    throw error;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  let usage = null;
  let finishReason = "";
  let done = false;
  let stopDeadline = 0;
  let earlyStopped = false;
  let earlyStopReason = "";
  const applyStreamControl = (control) => {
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
  const readNextPart = async () => {
    if (!stopDeadline) return reader.read();
    const remainingMs = stopDeadline - Date.now();
    if (remainingMs <= 0) return { ytdsGraceExpired: true };
    let graceTimer = null;
    try {
      return await Promise.race([
        reader.read(),
        new Promise((resolve) => {
          graceTimer = setTimeout(
            () => resolve({ ytdsGraceExpired: true }), remainingMs
          );
        })
      ]);
    } finally {
      if (graceTimer) clearTimeout(graceTimer);
    }
  };
  try {
    while (!done) {
      const part = await readNextPart();
      if (part && part.ytdsGraceExpired) {
        earlyStopped = true;
        earlyStopReason = "completion-grace-expired";
        markStopped(earlyStopReason);
        try { await reader.cancel(earlyStopReason); } catch (_e) { /* already closed */ }
        break;
      }
      buffer += decoder.decode(part.value || new Uint8Array(), { stream: !part.done });
      const parsed = YTDS_SHARED.aiSseEvents(buffer, !!part.done);
      buffer = parsed.rest;
      let observerStopped = false;
      for (const event of parsed.events) {
        if (event === "[DONE]") {
          done = true;
          break;
        }
        let chunk;
        try { chunk = JSON.parse(event); }
        catch (_e) {
          const error = new Error("AI service returned invalid SSE JSON");
          error.errorCode = "AI_SSE_INVALID_JSON";
          throw error;
        }
        const chunkUsage = extractCompletionUsage(chunk);
        if (chunkUsage) usage = chunkUsage;
        const reason = extractFinishReason(chunk);
        if (reason) finishReason = reason;
        const delta = YTDS_SHARED.aiCompletionText(chunk);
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
      if (done && !part.done) {
        markStopped("sse-done");
        try { await reader.cancel("sse-done"); } catch (_e) { /* already closed */ }
        break;
      }
      if (part.done) break;
    }
  } catch (err) {
    // Only mark extension-initiated parse aborts as stopped; a reader.read()
    // rejection may come from a mid-stream Chromium net::ERR_* failure or an
    // already-recorded timeout/cancellation whose reason must be preserved.
    if (err && err.errorCode === "AI_SSE_INVALID_JSON") {
      markStopped(err.errorCode);
      try { await reader.cancel("sse-error"); } catch (_e) { /* already closed */ }
    }
    throw err;
  } finally {
    try { reader.releaseLock(); } catch (_e) { /* already released */ }
  }
  // Some compatible servers close a valid SSE body without a final [DONE].
  if (!done && !content) {
    const error = new Error("AI SSE stream ended without content");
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

async function fetchAiStreamWithTimeout(
  url, options, timeoutMs, connectTimeoutMs, externalSignal, onHeaders, onTextDelta
) {
  const controller = new AbortController();
  const started = Date.now();
  let response = null;
  let timedOut = false;
  let connectTimedOut = false;
  const traceId = options && options.headers && options.headers[AI_NETWORK_TRACE_HEADER];
  const markStopped = (reason) => {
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
    connectTimedOut = true;
    markStopped("connect-timeout");
    controller.abort();
  }, resolvedConnectMs) : null;
  try {
    response = await fetch(url, { ...options, signal: controller.signal });
    clearTimeout(connectTimer);
    const firstByteMs = Date.now() - started;
    if (typeof onHeaders === "function") onHeaders(response, firstByteMs);
    if (!response.ok) {
      const text = await response.text();
      return { response, text, firstByteMs, totalMs: Date.now() - started };
    }
    const contentType = String(response.headers.get("Content-Type") || "").toLowerCase();
    if (!contentType.includes("text/event-stream")) {
      return await readNonSseResponse(response, firstByteMs, started, onTextDelta);
    }
    return await readSseResponse(response, firstByteMs, started, onTextDelta, markStopped);
  } catch (cause) {
    const err = new Error(cause && cause.message || "AI HTTP attempt failed");
    err.name = cause && cause.name || "Error";
    err.phase = response ? "body" : "connect";
    err.elapsedMs = Date.now() - started;
    err.timedOut = timedOut;
    err.connectTimedOut = connectTimedOut;
    err.errorCode = String(cause && cause.errorCode || "");
    throw err;
  } finally {
    clearTimeout(timer);
    clearTimeout(connectTimer);
    if (externalSignal) externalSignal.removeEventListener("abort", abortFromExternal);
  }
}

function aiProviderErrorCode(responseText) {
  let payload;
  try { payload = JSON.parse(String(responseText || "")); }
  catch (_e) { return ""; }
  const nested = payload && payload.error;
  const candidates = [
    nested && typeof nested === "object" ? nested.code : "",
    nested && typeof nested === "object" ? nested.type : "",
    typeof nested === "string" ? nested : "",
    payload && payload.code,
    payload && payload.type
  ];
  for (const value of candidates) {
    const code = String(value == null ? "" : value).trim();
    if (code.length <= 64 && /^[A-Za-z][A-Za-z0-9_.:-]*$/.test(code)) return code;
  }
  return "";
}

function annotateAiHttpError(errorValue, response, responseText) {
  const error = errorValue instanceof Error ? errorValue : new Error(String(errorValue || "AI HTTP request failed"));
  const status = Number(response && response.status);
  error.httpStatus = Number.isInteger(status) ? status : 0;
  error.errorCode = Number.isInteger(status) && status >= 100 && status <= 599
    ? `HTTP_${status}` : "AI_HTTP_UNKNOWN";
  const providerCode = aiProviderErrorCode(responseText);
  if (providerCode) error.providerCode = providerCode;
  return error;
}

function sendTranslationBatchProgress(sender, payload) {
  const tabId = sender && sender.tab && sender.tab.id;
  if (!Number.isInteger(tabId)) return;
  const callback = () => { void chrome.runtime.lastError; };
  try {
    if (Number.isInteger(sender.frameId)) {
      chrome.tabs.sendMessage(tabId, payload, { frameId: sender.frameId }, callback);
    } else {
      chrome.tabs.sendMessage(tabId, payload, callback);
    }
  } catch (_e) { /* content frame closed or navigated */ }
}

async function getAiConfig() {
  const [stored, local] = await Promise.all([
    chrome.storage.sync.get([
      "aiBaseUrl", "aiModel", "aiRateLimitRpm", "aiContextPast", "aiContextFuture"
    ]),
    chrome.storage.local.get({ aiExtraBodyProfiles: {} })
  ]);
  const rawBaseUrl = stored.aiBaseUrl === undefined ? YTDS_SHARED.AI_DEFAULT_BASE_URL : stored.aiBaseUrl;
  const baseUrl = YTDS_SHARED.normalizeAiBaseUrl(rawBaseUrl);
  const rawModel = stored.aiModel === undefined ? YTDS_SHARED.AI_DEFAULT_MODEL : stored.aiModel;
  const model = String(rawModel == null ? "" : rawModel).trim().slice(0, 160);
  const endpointKind = YTDS_SHARED.aiEndpointKind(baseUrl);
  const profiles = local.aiExtraBodyProfiles && typeof local.aiExtraBodyProfiles === "object"
    ? local.aiExtraBodyProfiles : {};
  const profileScope = YTDS_SHARED.aiRequestProfileScope(baseUrl, model);
  const parsedExtra = YTDS_SHARED.parseAiExtraBody(
    profileScope ? profiles[profileScope] || "" : ""
  );
  return {
    endpointKind,
    baseUrl,
    endpoint: YTDS_SHARED.aiChatCompletionsUrl(baseUrl),
    model,
    extraBody: parsedExtra.ok ? parsedExtra.value : {},
    extraBodyCanonical: parsedExtra.ok ? parsedExtra.canonical : "{}",
    rateLimitRpm: YTDS_SHARED.normalizeAiRateLimitRpm(stored.aiRateLimitRpm, 0),
    contextPast: YTDS_SHARED.normalizeAiContextCount(stored.aiContextPast, 1),
    contextFuture: YTDS_SHARED.normalizeAiContextCount(stored.aiContextFuture, 1)
  };
}

async function aiApiKeyForConfig(config) {
  const scope = YTDS_SHARED.aiCredentialScope(config && config.baseUrl);
  if (!scope) return "";
  const stored = await chrome.storage.local.get({ aiApiKeys: {} });
  const keys = stored.aiApiKeys && typeof stored.aiApiKeys === "object"
    ? stored.aiApiKeys : {};
  // A key is optional: local or keyless endpoints work without one, and a
  // provider that needs it answers 401/403, which is reported as such.
  return String(keys[scope] || "").trim();
}

async function ensureAiHostPermission(config) {
  const permissions = chrome.permissions;
  if (!permissions || typeof permissions.contains !== "function") return;
  const pattern = YTDS_SHARED.aiHostPermissionPattern(config.baseUrl);
  if (pattern) {
    try {
      if (await permissions.contains({ origins: [pattern] })) return;
    } catch (_e) { /* invalid match pattern (e.g. IPv6) treated as missing permission */ }
  }
  const err = new Error("AI API host permission has not been granted");
  err.needsPermission = true;
  err.errorCode = "AI_HOST_PERMISSION_MISSING";
  throw err;
}

function aiCompletionRequestOptions(config, apiKey, messages, maxTokens, temperature, jsonLines) {
  const headers = { "Content-Type": "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  return {
    method: "POST",
    credentials: "omit",
    headers,
    body: JSON.stringify(YTDS_SHARED.aiChatCompletionBody(
      config, messages, maxTokens || 2048, temperature == null ? 0.2 : temperature,
      { jsonLines }
    ))
  };
}

function recordAiAttemptResult(attemptInfo, result) {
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

function aiAttemptNetworkError(cause, cancelled, attemptInfo, attempts) {
  const aborted = !!(cause && (cause.name === "AbortError" || cause.timedOut || cause.connectTimedOut));
  const err = new Error(aborted
    ? (cancelled ? "AI request cancelled" : "AI request timed out")
    : "AI request failed");
  err.netfail = !cancelled;
  err.cancelled = cancelled;
  err.timeout = aborted && !cancelled;
  err.connectTimeout = !!(cause && cause.connectTimedOut && !cancelled);
  err.errorCode = cancelled ? "AI_CANCELLED" :
    String(cause && cause.errorCode || "") ||
    (err.connectTimeout ? "AI_CONNECT_TIMEOUT" :
      err.timeout ? "AI_TIMEOUT" :
      (attemptInfo.netError || "AI_NETWORK_ERROR"));
  if (attemptInfo.netError) err.netError = attemptInfo.netError;
  err.httpDiagnostics = { attempts };
  return err;
}

function aiAttemptTraceFields(trace, attemptInfo) {
  return {
    requestId: trace.requestId || "",
    requestClass: trace.requestClass || "",
    attempt: attemptInfo.attempt
  };
}

async function fetchAiCompletionAttempt(config, requestOptions, attemptInfo, trace, externalSignal) {
  const attemptOptions = {
    ...requestOptions,
    headers: { ...requestOptions.headers, [AI_NETWORK_TRACE_HEADER]: attemptInfo.networkTraceId }
  };
  const result = await fetchAiStreamWithTimeout(
    config.endpoint, attemptOptions, attemptInfo.timeoutMs, attemptInfo.connectTimeoutMs,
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
async function noteAiAttemptFailure(cause, attemptInfo, trace, externalSignal, attempt) {
  attemptInfo.phase = cause && cause.phase || "unknown";
  attemptInfo.totalMs = Number(cause && cause.elapsedMs) || 0;
  attemptInfo.timeout = !!(cause && cause.timedOut);
  attemptInfo.connectTimeout = !!(cause && cause.connectTimedOut);
  // webRequest's onErrorOccurred normally precedes the rejected Fetch
  // promise, but yield once so its net::ERR_* detail can join this attempt.
  await aiDelay(0);
  const networkFailure = aiNetworkFailureForTrace(attemptInfo.networkTraceId);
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

function finalRetryAfterMs(res) {
  const maxMs = typeof AI_RETRY_AFTER_FINAL_MAX_MS === "number" ? AI_RETRY_AFTER_FINAL_MAX_MS : 60000;
  if (typeof parseRetryAfterMs === "function") return parseRetryAfterMs(res, maxMs);
  const raw = res && res.headers && typeof res.headers.get === "function"
    ? Number(res.headers.get("Retry-After")) : NaN;
  return Number.isFinite(raw) && raw > 0 ? Math.min(maxMs, Math.ceil(raw * 1000)) : 0;
}

async function aiRawCompletion(
  config, messages, externalSignal, maxTokens, temperature, traceValue
) {
  if (!config.endpoint || !config.model) {
    const err = new Error("AI API Base URL or model is not configured");
    err.needsConfig = true;
    err.errorCode = "AI_CONFIG_MISSING";
    throw err;
  }
  const apiKey = await aiApiKeyForConfig(config);
  await ensureAiHostPermission(config);
  const trace = traceValue && typeof traceValue === "object" ? traceValue : {};
  const requestOptions = aiCompletionRequestOptions(
    config, apiKey, messages, maxTokens, temperature, !!trace.jsonLines
  );

  let res;
  let responseText = "";
  let responseUsage = null;
  const attempts = [];
  const timeoutMs = aiTotalTimeoutMs(config);
  const requestClass = String(trace.requestClass || "");
  let promotedUrgent = !!(trace.urgent || requestClass.startsWith("urgent"));
  let promoteSlotWaiter = null;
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
    const attemptInfo = { attempt: attemptNumber, timeoutMs, connectTimeoutMs, networkTraceId };
    attempts.push(attemptInfo);
    const isUrgent = promotedUrgent;
    try {
      attemptInfo.rateWaitMs = await waitForAiRequestSlot(
        config, externalSignal, isUrgent,
        (fn) => { promoteSlotWaiter = fn; }
      );
      promoteSlotWaiter = null;
    } catch (slotErr) {
      promoteSlotWaiter = null;
      slotErr.httpDiagnostics = { attempts };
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
    } catch (cause) {
      const failure = await noteAiAttemptFailure(cause, attemptInfo, trace, externalSignal, attempt);
      if (failure.willRetry) {
        if (attemptInfo.connectTimeout) {
          recordAiFirstByte(config, connectTimeoutMs);
          connectTimeoutMs = Math.min(
            AI_MAX_CONNECT_TIMEOUT_MS, Math.ceil(connectTimeoutMs * AI_CONNECT_TIMEOUT_RETRY_FACTOR)
          );
        }
        try { await aiDelay(failure.delayMs, externalSignal); }
        catch (delayErr) {
          delayErr.httpDiagnostics = { attempts };
          throw delayErr;
        }
        continue;
      }
      throw aiAttemptNetworkError(cause, failure.cancelled, attemptInfo, attempts);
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
      catch (delayErr) {
        delayErr.httpDiagnostics = { attempts };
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
  const usage = await recordAiTokenUsage(responseUsage);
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
      : "AI service returned an empty answer");
    err.errorCode = filtered ? "AI_PROVIDER_FILTERED"
      : exhausted ? "AI_OUTPUT_EXHAUSTED" : "AI_RESPONSE_EMPTY";
    if (finishReason) err.providerCode = finishReason;
    err.httpDiagnostics = { attempts };
    throw err;
  }
  return { raw, diagnostics: { attempts } };
}
