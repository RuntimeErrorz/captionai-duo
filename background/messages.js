// Chrome runtime message router.
"use strict";

const AI_REQUEST_ID_PATTERN = /^[A-Za-z0-9:_-]{1,128}$/;
const DEBUG_MESSAGE_MAX_CHARS = 50000;

// A full local prefetch slot is ordinary scheduler backpressure, and a
// speculative (non-urgent) provider 429 is retried quietly in the background.
// Neither is evidence the user must act on, so neither surfaces as status;
// the retry response still lets the content state machine resume later.
function classifyAiRateLimit(err, urgent) {
  const rateLimited = !!(err && err.rateLimited);
  const localBackpressure = rateLimited && err.limitReason === "local-concurrency";
  const backgroundRateLimit = !urgent && rateLimited && !localBackpressure;
  return {
    localBackpressure,
    backgroundRateLimit,
    userVisible: !localBackpressure && !backgroundRateLimit
  };
}

function aiFailureStatusKind(err) {
  if (err && err.needsKey) return "key";
  if (err && err.needsPermission) return "permission";
  if (err && err.timeout) return "timeout";
  if (err && err.rateLimited) return "limited";
  return "error";
}

const AI_CONTEXT_MAX_ITEMS = 20;
const AI_SLOT_BUSY_RETRY_MS = 1500;

function messageFiniteNumber(value) {
  if (typeof parseStrictFiniteNumber === "function") return parseStrictFiniteNumber(value);
  if (value == null || typeof value === "boolean") return NaN;
  if (typeof value === "string" && value.trim() === "") return NaN;
  const num = Number(value);
  return Number.isFinite(num) ? num : NaN;
}

function isExtensionPageSender(sender) {
  if (!sender || sender.tab) return false;
  const runtimeId = chrome.runtime && chrome.runtime.id;
  if (runtimeId && sender.id && sender.id !== runtimeId) return false;
  if (sender.url && chrome.runtime && typeof chrome.runtime.getURL === "function") {
    if (!String(sender.url).startsWith(chrome.runtime.getURL(""))) return false;
  }
  return true;
}

function respondAsync(promise, sendResponse, wrap) {
  Promise.resolve(promise).then(
    (value) => sendResponse(wrap(value)),
    (err) => sendResponse({ ok: false, error: String(err && err.message || err || "request failed") })
  );
  return true;
}

function respondPopupAsync(sender, sendResponse, factory, wrap) {
  if (!isExtensionPageSender(sender)) {
    sendResponse({ ok: false, error: "untrusted sender", errorCode: "AI_UNTRUSTED_SENDER" });
    return false;
  }
  return respondAsync(factory(), sendResponse, wrap);
}

function handleDebugLog(msg, sender, sendResponse) {
  let serialized = "";
  try { serialized = JSON.stringify(msg.data); } catch (_e) { /* rejected below */ }
  if (!isYoutubeSender(sender) || !serialized) {
    sendResponse({ ok: false, error: "invalid debug message" });
    return false;
  }
  const eventName = String(msg.event || "event").slice(0, 96);
  if (serialized.length > DEBUG_MESSAGE_MAX_CHARS) {
    appendDebug("content", eventName, {
      truncated: true,
      originalChars: serialized.length,
      keys: msg.data && typeof msg.data === "object"
        ? Object.keys(msg.data).slice(0, 24) : []
    });
    sendResponse({ ok: true, truncated: true });
    return false;
  }
  appendDebug("content", eventName, msg.data);
  sendResponse({ ok: true });
  return false;
}

function handleCancelAiTranslation(msg, sender, sendResponse) {
  if (!isYoutubeSender(sender)) {
    sendResponse({ ok: false, error: "untrusted sender", errorCode: "AI_UNTRUSTED_SENDER" });
    return false;
  }
  cancelAiForSender(sender, msg.videoId, msg.beforeFocusGeneration, msg.keepRequestIds);
  sendResponse({ ok: true });
  return false;
}

function handlePromoteAiTranslationRequest(msg, sender, sendResponse) {
  const requestId = String(msg.requestId || "");
  if (!isYoutubeSender(sender) || !AI_REQUEST_ID_PATTERN.test(requestId) ||
      !YTDS_SHARED.videoIdMatchesPageUrls(msg.videoId, senderPageUrls(sender))) {
    sendResponse({ ok: false, error: "invalid promotion request" });
    return false;
  }
  sendResponse({
    ok: true,
    promoted: typeof promoteAiRequestForSender === "function" &&
      promoteAiRequestForSender(sender, msg.videoId, requestId)
  });
  return false;
}

function handleCancelAiTranslationRequest(msg, sender, sendResponse) {
  const requestId = String(msg.requestId || "");
  if (!isYoutubeSender(sender) || !AI_REQUEST_ID_PATTERN.test(requestId) ||
      !YTDS_SHARED.videoIdMatchesPageUrls(msg.videoId, senderPageUrls(sender))) {
    sendResponse({ ok: false, error: "invalid cancellation request" });
    return false;
  }
  sendResponse({
    ok: true,
    cancelled: cancelAiRequestForSender(sender, msg.videoId, requestId)
  });
  return false;
}

function parseTranslateBatch(msg, sender) {
  const items = cleanBatchItems(msg.items);
  const targetLang = cleanTargetLang(msg.targetLang);
  const sourceLang = cleanSourceLang(msg.sourceLang);
  const contextBefore = cleanContext(msg.contextBefore, AI_CONTEXT_MAX_ITEMS);
  const contextAfter = cleanContext(msg.contextAfter, AI_CONTEXT_MAX_ITEMS);
  const requestId = String(msg.requestId || "");
  if (!items || !targetLang || contextBefore == null || contextAfter == null ||
      !AI_REQUEST_ID_PATTERN.test(requestId) ||
      !YTDS_SHARED.videoIdMatchesPageUrls(msg.videoId, senderPageUrls(sender))) {
    return null;
  }
  return {
    items,
    targetLang,
    sourceLang,
    contextBefore,
    contextAfter,
    requestId,
    videoId: String(msg.videoId || ""),
    urgent: !!msg.urgent,
    debug: !!msg.debug,
    maxConcurrency: YTDS_SHARED.normalizeAiMaxConcurrency(msg.maxConcurrency, 4),
    commitGuardLocal: Number.isInteger(msg.commitGuardLocal) &&
      msg.commitGuardLocal > 0 && msg.commitGuardLocal < items.length
      ? msg.commitGuardLocal : -1,
    focusGeneration: (() => {
      const gen = messageFiniteNumber(msg.focusGeneration);
      return Number.isFinite(gen) ? Math.max(0, Math.floor(gen)) : 0;
    })()
  };
}

function batchStartDiagnostics(msg, batch) {
  return {
    videoId: batch.videoId,
    videoTimeMs: msg.videoTimeMs,
    targetLang: batch.targetLang,
    coreStart: messageFiniteNumber(msg.coreStart),
    coreEnd: messageFiniteNumber(msg.coreEnd),
    requestStart: messageFiniteNumber(msg.requestStart),
    requestEnd: messageFiniteNumber(msg.requestEnd),
    bypassCache: !!msg.bypassCache,
    urgent: batch.urgent,
    requestId: batch.requestId,
    requestClass: batch.urgent ? "urgent" : "prefetch",
    focusGeneration: batch.focusGeneration,
    itemCount: batch.items.length,
    sourceChars: batch.items.reduce((sum, item) => sum + String(item.text || "").length, 0),
    firstId: batch.items.length ? String(batch.items[0].id) : "",
    lastId: batch.items.length ? String(batch.items[batch.items.length - 1].id) : "",
    contextBeforeCount: batch.contextBefore.length,
    contextAfterCount: batch.contextAfter.length
  };
}

function slotUnavailableResponse(err, batch) {
  const errorInfo = YTDS_SHARED.aiErrorDescriptor(err);
  if (classifyAiRateLimit(err, batch.urgent).userVisible) {
    persistAiStatus("limited", errorInfo.code);
  }
  return {
    ok: false,
    error: String(err),
    errorCode: errorInfo.code,
    providerCode: errorInfo.providerCode,
    rateLimited: true,
    retryAfterMs: Number(err && err.retryAfterMs) || AI_SLOT_BUSY_RETRY_MS,
    limitReason: String(err && err.limitReason || "")
  };
}

function batchSuccessResponse(translations, batch, batchStarted) {
  const deferredIds = translations.deferredIds || [];
  const streamPartial = !!translations.streamPartial;
  const streamError = String(translations.error || translations.streamError || "");
  const errorInfo = streamError || translations.errorCode
    ? YTDS_SHARED.aiErrorDescriptor({
        errorCode: translations.errorCode || "AI_JSONL_INVALID",
        providerCode: translations.providerCode
      })
    : { code: "", providerCode: "" };
  const cancelled = !!translations.cancelled || errorInfo.code === "AI_CANCELLED";
  const httpDiagnostics = translations.httpDiagnostics || { attempts: [] };
  if (batch.debug) appendDebug("background", "batch-complete", {
    durationMs: Date.now() - batchStarted,
    translationCount: translations.length,
    unitCount: new Set(translations.map((item) => item && item.unitId).filter(Boolean)).size,
    deferredCount: deferredIds.length,
    attemptCount: Array.isArray(httpDiagnostics.attempts) ? httpDiagnostics.attempts.length : 0,
    streamPartial,
    errorCode: errorInfo.code,
    providerCode: errorInfo.providerCode
  });
  if (!cancelled) {
    const partialError = !!(streamError || translations.errorCode);
    if (!partialError || batch.urgent) {
      persistAiStatus(partialError ? "partial" : "", errorInfo.code);
    }
  }
  return {
    ok: !cancelled,
    translations,
    ...(streamError || translations.errorCode || cancelled ? { error: streamError, errorCode: errorInfo.code,
      providerCode: errorInfo.providerCode } : {}),
    deferredIds,
    httpDiagnostics,
    partial: !cancelled && streamPartial,
    streamPartial,
    cancelled
  };
}

function batchFailureResponse(err, batch, batchStarted) {
  const errorInfo = YTDS_SHARED.aiErrorDescriptor(err);
  if (!(err && err.cancelled) &&
      classifyAiRateLimit(err, batch.urgent).userVisible) {
    persistAiStatus(aiFailureStatusKind(err), errorInfo.code);
  }
  const httpDiagnostics = err && err.httpDiagnostics || { attempts: [] };
  if (batch.debug) appendDebug("background", "batch-error", {
    durationMs: Date.now() - batchStarted,
    error: String(err),
    errorCode: errorInfo.code,
    providerCode: errorInfo.providerCode,
    httpDiagnostics
  });
  return {
    ok: false,
    error: String(err),
    errorCode: errorInfo.code,
    providerCode: errorInfo.providerCode,
    netfail: !!(err && err.netfail),
    needsKey: !!(err && err.needsKey),
    needsPermission: !!(err && err.needsPermission),
    timeout: !!(err && err.timeout),
    connectTimeout: !!(err && err.connectTimeout),
    rateLimited: !!(err && err.rateLimited),
    retryAfterMs: Number(err && err.retryAfterMs) || 0,
    limitReason: String(err && err.limitReason || ""),
    cancelled: !!(err && err.cancelled),
    httpDiagnostics
  };
}

function handleTranslateBatch(msg, sender, sendResponse) {
  if (!isYoutubeSender(sender)) {
    sendResponse({ ok: false, error: "untrusted sender" });
    return false;
  }
  const batch = parseTranslateBatch(msg, sender);
  if (!batch) {
    sendResponse({ ok: false, error: "invalid translation batch", errorCode: "AI_INVALID_BATCH" });
    return false;
  }
  let release;
  try { release = acquireAiSlot(sender, batch.urgent, batch.maxConcurrency); }
  catch (err) {
    sendResponse(slotUnavailableResponse(err, batch));
    return false;
  }
  const controller = new AbortController();
  const promoteObservers = new Set();
  const unregisterController = registerAiController(
    sender, msg.videoId, controller, batch.focusGeneration, batch.requestId, batch.urgent,
    () => {
      batch.urgent = true;
      for (const fn of promoteObservers) fn();
    }
  );
  const batchStarted = Date.now();
  if (batch.debug) appendDebug("background", "batch-start", batchStartDiagnostics(msg, batch));
  const tabKey = sender && sender.tab && Number.isInteger(sender.tab.id) ? sender.tab.id : "extension";
  const scope = `${tabKey}:${batch.videoId.slice(0, 32)}:focus:${batch.focusGeneration}`;
  aiTranslateBatch(
    batch.items, batch.targetLang, batch.sourceLang, batch.contextBefore, batch.contextAfter,
    batch.debug, scope, controller.signal,
    {
      requestId: batch.requestId,
      urgent: batch.urgent,
      bypassCache: !!msg.bypassCache,
      commitGuardLocal: batch.commitGuardLocal,
      onRegisterPromote: (fn) => {
        if (typeof fn !== "function") return;
        promoteObservers.add(fn);
        if (batch.urgent) fn();
      },
      onProgress: (translations) => sendTranslationBatchProgress(sender, {
        type: "translationBatchProgress",
        requestId: batch.requestId,
        videoId: batch.videoId,
        focusGeneration: batch.focusGeneration,
        translations
      })
    }
  )
    .then((translations) => sendResponse(batchSuccessResponse(translations, batch, batchStarted)))
    .catch((err) => sendResponse(batchFailureResponse(err, batch, batchStarted)))
    .finally(() => {
      unregisterController();
      release();
    });
  return true;
}

function handleClearTranslationCache(msg, sender, sendResponse) {
  if (!isExtensionPageSender(sender)) {
    sendResponse({ ok: false, error: "untrusted sender", errorCode: "AI_UNTRUSTED_SENDER" });
    return false;
  }
  const scope = msg && msg.scope === "video" ? "video" : "all";
  const videoId = scope === "video" ? String(msg && msg.videoId || "").trim() : "";
  if (scope === "video" && !/^[A-Za-z0-9_-]{6,32}$/.test(videoId)) {
    sendResponse({ ok: false, error: "invalid video id" });
    return false;
  }
  return respondAsync(
    clearAiTranslationCache(videoId),
    sendResponse,
    (result) => ({ ok: true, ...result })
  );
}

const RUNTIME_MESSAGE_HANDLERS = Object.freeze({
  getAiTokenUsage: (_msg, sender, sendResponse) =>
    respondPopupAsync(sender, sendResponse, () => currentAiTokenUsage(), (usage) => ({ ok: true, usage })),
  resetAiTokenUsage: (_msg, sender, sendResponse) =>
    respondPopupAsync(sender, sendResponse, () => resetAiTokenUsage(), (usage) => ({ ok: true, usage })),
  debugLog: handleDebugLog,
  getDebugLogs: (_msg, sender, sendResponse) =>
    respondPopupAsync(sender, sendResponse, () => exportDebugLogs(), (logs) => ({ ok: true, logs })),
  clearDebugLogs: (_msg, sender, sendResponse) =>
    respondPopupAsync(sender, sendResponse, () => clearDebugLogs(), () => ({ ok: true })),
  clearTranslationCache: handleClearTranslationCache,
  cancelAiTranslation: handleCancelAiTranslation,
  cancelAiTranslationRequest: handleCancelAiTranslationRequest,
  promoteAiTranslationRequest: handlePromoteAiTranslationRequest,
  translateBatch: handleTranslateBatch
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const runtimeId = chrome.runtime && chrome.runtime.id;
  if (runtimeId && sender && sender.id && sender.id !== runtimeId) return undefined;
  const type = msg && typeof msg.type === "string" ? msg.type : "";
  const handler = Object.prototype.hasOwnProperty.call(RUNTIME_MESSAGE_HANDLERS, type)
    ? RUNTIME_MESSAGE_HANDLERS[type] : null;
  return handler ? handler(msg, sender, sendResponse) : undefined;
});
