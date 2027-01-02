// Chrome runtime message router.

import {
  aiErrorDescriptor,
  aiErrorMessage,
  normalizeAiMaxConcurrency
} from "../shared/core.ts";
import {
  normalizeChannelGlossaryEntries,
  normalizeVideoMetadata
} from "../shared/context-metadata.ts";
import { videoIdMatchesPageUrls } from "../shared/youtube-url.ts";
import type { TranslationListResult } from "../shared/types.ts";
import {
  acquireAiSlot,
  appendDebug,
  cleanBatchItems,
  cleanContext,
  cleanSourceLang,
  cleanTargetLang,
  clearAiTranslationCache,
  clearDebugLogs,
  currentAiTokenUsage,
  exportDebugLogs,
  isYoutubeSender,
  parseStrictFiniteNumber,
  persistAiStatus,
  resetAiTokenUsage,
  senderPageUrls,
  setAiTokenPricing
} from "./state.ts";
import type { AiExtendedError } from "./state.ts";
import {
  cancelAiForSender,
  cancelAiRequestForSender,
  promoteAiRequestForSender,
  registerAiController
} from "./rate-limit.ts";
import { aiTranslateBatch } from "./translation.ts";
import {
  classifyLockedTermTopic,
  distillVideoGlossary,
  mutateGlossary,
  parseClassifyLockedTermRequest,
  parseGlossaryDistillRequest
} from "./glossary.ts";
import { ledgerReadEntry, ledgerWriteEntry } from "./ledger.ts";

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

const AI_REQUEST_ID_PATTERN = /^[A-Za-z0-9:_-]{1,128}$/;
const DEBUG_MESSAGE_MAX_CHARS = 50000;

// A full local prefetch slot is ordinary scheduler backpressure, and a
// speculative (non-urgent) provider 429 is retried quietly in the background.
// Neither is evidence the user must act on, so neither surfaces as status;
// the retry response still lets the content state machine resume later.
export function classifyAiRateLimit(err: AiExtendedError | null | undefined, urgent: boolean) {
  const rateLimited = !!(err && err.rateLimited);
  const localBackpressure = rateLimited && err.limitReason === "local-concurrency";
  const backgroundRateLimit = !urgent && rateLimited && !localBackpressure;
  return {
    localBackpressure,
    backgroundRateLimit,
    userVisible: !localBackpressure && !backgroundRateLimit
  };
}

function aiFailureStatusKind(err: AiExtendedError | null | undefined): string {
  if (err && err.needsKey) return "key";
  if (err && err.needsPermission) return "permission";
  if (err && err.timeout) return "timeout";
  if (err && err.rateLimited) return "limited";
  return "error";
}

const AI_CONTEXT_MAX_ITEMS = 20;
const AI_SLOT_BUSY_RETRY_MS = 1500;

function messageFiniteNumber(value: unknown): number {
  if (typeof parseStrictFiniteNumber === "function") return parseStrictFiniteNumber(value);
  if (value == null || typeof value === "boolean") return NaN;
  if (typeof value === "string" && value.trim() === "") return NaN;
  const n = Number(value);
  return Number.isFinite(n) ? n : NaN;
}

export function isExtensionPageSender(sender: chrome.runtime.MessageSender | null | undefined): boolean {
  if (!sender || sender.tab) return false;
  const runtimeId = chrome.runtime && chrome.runtime.id;
  if (runtimeId && sender.id !== runtimeId) return false;
  if (chrome.runtime && typeof chrome.runtime.getURL === "function") {
    const originPrefix = chrome.runtime.getURL("");
    if (originPrefix && (!sender.url || !String(sender.url).startsWith(originPrefix))) {
      return false;
    }
  }
  return true;
}

type SendResponseFn = (response?: unknown) => void;

function respondAsync<T>(
  promise: Promise<T> | T,
  sendResponse: SendResponseFn,
  wrap: (value: T) => unknown
): boolean {
  Promise.resolve(promise).then(
    (value) => sendResponse(wrap(value)),
    (err) => sendResponse({
      ok: false,
      error: aiErrorMessage(err, "request failed")
    })
  );
  return true;
}

function respondPopupAsync<T>(
  sender: chrome.runtime.MessageSender | null | undefined,
  sendResponse: SendResponseFn,
  factory: () => Promise<T> | T,
  wrap: (value: T) => unknown
): boolean {
  if (!isExtensionPageSender(sender)) {
    sendResponse({ ok: false, error: "untrusted sender", errorCode: "AI_UNTRUSTED_SENDER" });
    return false;
  }
  return respondAsync(factory(), sendResponse, wrap);
}

export function handleDebugLog(
  msg: Record<string, unknown>,
  sender: chrome.runtime.MessageSender,
  sendResponse: SendResponseFn
): boolean {
  if (!isYoutubeSender(sender)) {
    sendResponse({ ok: false, error: "invalid debug message" });
    return false;
  }
  let serialized = "";
  try { serialized = JSON.stringify(msg.data); } catch (_e) { /* rejected below */ }
  if (!serialized) {
    sendResponse({ ok: false, error: "invalid debug message" });
    return false;
  }
  const eventName = String(msg.event || "event").slice(0, 96);
  if (serialized.length > DEBUG_MESSAGE_MAX_CHARS) {
    appendDebug("content", eventName, {
      truncated: true,
      originalChars: serialized.length,
      keys: msg.data && typeof msg.data === "object"
        ? Object.keys(msg.data as Record<string, unknown>).slice(0, 24) : []
    });
    sendResponse({ ok: true, truncated: true });
    return false;
  }
  appendDebug("content", eventName, msg.data);
  sendResponse({ ok: true });
  return false;
}

function handleCancelAiTranslation(
  msg: Record<string, unknown>,
  sender: chrome.runtime.MessageSender,
  sendResponse: SendResponseFn
): boolean {
  if (!isYoutubeSender(sender)) {
    sendResponse({ ok: false, error: "untrusted sender", errorCode: "AI_UNTRUSTED_SENDER" });
    return false;
  }
  cancelAiForSender(sender, msg.videoId, msg.beforeFocusGeneration, msg.keepRequestIds);
  sendResponse({ ok: true });
  return false;
}

function handlePromoteAiTranslationRequest(
  msg: Record<string, unknown>,
  sender: chrome.runtime.MessageSender,
  sendResponse: SendResponseFn
): boolean {
  const requestId = String(msg.requestId || "");
  if (!isYoutubeSender(sender) || !AI_REQUEST_ID_PATTERN.test(requestId) ||
      !videoIdMatchesPageUrls(msg.videoId, senderPageUrls(sender))) {
    sendResponse({ ok: false, error: "invalid promotion request" });
    return false;
  }
  sendResponse({
    ok: true,
    promoted: promoteAiRequestForSender(sender, msg.videoId, requestId)
  });
  return false;
}

function handleCancelAiTranslationRequest(
  msg: Record<string, unknown>,
  sender: chrome.runtime.MessageSender,
  sendResponse: SendResponseFn
): boolean {
  const requestId = String(msg.requestId || "");
  if (!isYoutubeSender(sender) || !AI_REQUEST_ID_PATTERN.test(requestId) ||
      !videoIdMatchesPageUrls(msg.videoId, senderPageUrls(sender))) {
    sendResponse({ ok: false, error: "invalid cancellation request" });
    return false;
  }
  sendResponse({
    ok: true,
    cancelled: cancelAiRequestForSender(sender, msg.videoId, requestId)
  });
  return false;
}

function parseTranslateBatch(msg: Record<string, unknown>, sender: chrome.runtime.MessageSender) {
  const items = cleanBatchItems(msg.items);
  const targetLang = cleanTargetLang(msg.targetLang);
  const sourceLang = cleanSourceLang(msg.sourceLang);
  const contextBefore = cleanContext(msg.contextBefore, AI_CONTEXT_MAX_ITEMS);
  const contextAfter = cleanContext(msg.contextAfter, AI_CONTEXT_MAX_ITEMS);
  const requestId = String(msg.requestId || "");
  if (!items || !targetLang || contextBefore == null || contextAfter == null ||
      !AI_REQUEST_ID_PATTERN.test(requestId) ||
      !videoIdMatchesPageUrls(msg.videoId, senderPageUrls(sender))) {
    return null;
  }
  const rawGuard = msg.commitGuardLocal;
  const videoId = String(msg.videoId || "");
  const rawMeta = msg.videoMetadata != null ? normalizeVideoMetadata(msg.videoMetadata) : null;
  const videoMetadata = rawMeta && (!rawMeta.videoId || rawMeta.videoId === videoId) ? rawMeta : null;
  const channelGlossary = msg.channelGlossary != null
    ? normalizeChannelGlossaryEntries(msg.channelGlossary) : [];
  return {
    items,
    targetLang,
    sourceLang,
    contextBefore,
    contextAfter,
    requestId,
    videoId,
    videoMetadata,
    channelGlossary,
    urgent: !!msg.urgent,
    debug: !!msg.debug,
    maxConcurrency: normalizeAiMaxConcurrency(msg.maxConcurrency, 4),
    commitGuardLocal: typeof rawGuard === "number" && Number.isInteger(rawGuard) &&
      rawGuard > 0 && rawGuard < items.length
      ? rawGuard : -1,
    focusGeneration: (() => {
      const gen = messageFiniteNumber(msg.focusGeneration);
      return Number.isFinite(gen) ? Math.max(0, Math.floor(gen)) : 0;
    })()
  };
}

type ParsedBatch = NonNullable<ReturnType<typeof parseTranslateBatch>>;

function batchStartDiagnostics(msg: Record<string, unknown>, batch: ParsedBatch) {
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

function slotUnavailableResponse(err: AiExtendedError | null | undefined, batch: ParsedBatch) {
  const errorInfo = aiErrorDescriptor(err);
  if (classifyAiRateLimit(err, batch.urgent).userVisible) {
    persistAiStatus("limited", errorInfo.code);
  }
  return {
    ok: false,
    error: aiErrorMessage(err, "AI local concurrency guard busy"),
    errorCode: errorInfo.code,
    providerCode: errorInfo.providerCode,
    rateLimited: true,
    retryAfterMs: Number(err && err.retryAfterMs) || AI_SLOT_BUSY_RETRY_MS,
    limitReason: String((err && err.limitReason) || "")
  };
}

type AnnotatedTranslations = TranslationListResult & {
  error?: string;
  errorCode?: string;
  providerCode?: string;
  cancelled?: boolean;
  httpDiagnostics?: { attempts: Record<string, unknown>[]; cacheHit?: boolean };
};

export function batchSuccessResponse(
  translations: AnnotatedTranslations,
  batch: ParsedBatch,
  batchStarted: number
) {
  const deferredIds = translations.deferredIds || [];
  const streamPartial = !!translations.streamPartial;
  const streamError = String(translations.error || translations.streamError || "");
  const errorInfo = streamError || translations.errorCode
    ? aiErrorDescriptor({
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
    if (!httpDiagnostics.cacheHit && (!partialError || batch.urgent)) {
      persistAiStatus(partialError ? "partial" : "", errorInfo.code);
    }
  }
  return {
    ok: !cancelled,
    translations,
    ...(streamError || translations.errorCode || cancelled ? {
      error: streamError,
      errorCode: errorInfo.code,
      providerCode: errorInfo.providerCode
    } : {}),
    deferredIds,
    httpDiagnostics,
    partial: !cancelled && streamPartial,
    streamPartial,
    cancelled
  };
}

export function batchFailureResponse(
  err: AiExtendedError | null | undefined,
  batch: ParsedBatch,
  batchStarted: number
) {
  const errorInfo = aiErrorDescriptor(err);
  if (!(err && err.cancelled) &&
      classifyAiRateLimit(err, batch.urgent).userVisible) {
    persistAiStatus(aiFailureStatusKind(err), errorInfo.code);
  }
  const httpDiagnostics = (err && err.httpDiagnostics) || { attempts: [] };
  if (batch.debug) appendDebug("background", "batch-error", {
    durationMs: Date.now() - batchStarted,
    error: aiErrorMessage(err, "AI request failed"),
    errorCode: errorInfo.code,
    providerCode: errorInfo.providerCode,
    httpDiagnostics
  });
  return {
    ok: false,
    error: aiErrorMessage(err, "AI request failed"),
    errorCode: errorInfo.code,
    providerCode: errorInfo.providerCode,
    netfail: !!(err && err.netfail),
    needsKey: !!(err && err.needsKey),
    needsPermission: !!(err && err.needsPermission),
    timeout: !!(err && err.timeout),
    connectTimeout: !!(err && err.connectTimeout),
    rateLimited: !!(err && err.rateLimited),
    retryAfterMs: Number(err && err.retryAfterMs) || 0,
    limitReason: String((err && err.limitReason) || ""),
    cancelled: !!(err && err.cancelled),
    httpDiagnostics
  };
}

function handleTranslateBatch(
  msg: Record<string, unknown>,
  sender: chrome.runtime.MessageSender,
  sendResponse: SendResponseFn
): boolean {
  if (!isYoutubeSender(sender)) {
    sendResponse({ ok: false, error: "untrusted sender" });
    return false;
  }
  const batch = parseTranslateBatch(msg, sender);
  if (!batch) {
    sendResponse({ ok: false, error: "invalid translation batch", errorCode: "AI_INVALID_BATCH" });
    return false;
  }
  let release: () => void;
  try { release = acquireAiSlot(sender, batch.urgent, batch.maxConcurrency); }
  catch (err: unknown) {
    sendResponse(slotUnavailableResponse(err as AiExtendedError, batch));
    return false;
  }
  const controller = new AbortController();
  const promoteObservers = new Set<() => void>();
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
      videoMetadata: batch.videoMetadata,
      channelGlossary: batch.channelGlossary.length ? batch.channelGlossary : null,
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
    .then((translations) => sendResponse(batchSuccessResponse(translations as AnnotatedTranslations, batch, batchStarted)))
    .catch((err: unknown) => sendResponse(batchFailureResponse(err as AiExtendedError, batch, batchStarted)))
    .finally(() => {
      unregisterController();
      release();
    });
  return true;
}

function handleClearTranslationCache(
  msg: Record<string, unknown>,
  sender: chrome.runtime.MessageSender,
  sendResponse: SendResponseFn
): boolean {
  if (!isExtensionPageSender(sender)) {
    sendResponse({ ok: false, error: "untrusted sender", errorCode: "AI_UNTRUSTED_SENDER" });
    return false;
  }
  const scope = msg && msg.scope === "video" ? "video" : "all";
  const videoId = scope === "video" ? String((msg && msg.videoId) || "").trim() : "";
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

function handleLedgerRead(
  msg: Record<string, unknown>,
  sender: chrome.runtime.MessageSender,
  sendResponse: SendResponseFn
): boolean {
  const videoId = String((msg && msg.videoId) || "");
  const key = String((msg && msg.key) || "");
  if (!isYoutubeSender(sender) ||
      !videoIdMatchesPageUrls(videoId, senderPageUrls(sender))) {
    sendResponse({ ok: false, error: "invalid ledger read request" });
    return false;
  }
  return respondAsync(
    ledgerReadEntry(key, videoId),
    sendResponse,
    (result) => ({ ok: true, ...result })
  );
}

function handleLedgerWrite(
  msg: Record<string, unknown>,
  sender: chrome.runtime.MessageSender,
  sendResponse: SendResponseFn
): boolean {
  const videoId = String((msg && msg.videoId) || "");
  if (!isYoutubeSender(sender) ||
      !videoIdMatchesPageUrls(videoId, senderPageUrls(sender))) {
    sendResponse({ ok: false, error: "invalid ledger write request" });
    return false;
  }
  return respondAsync(
    ledgerWriteEntry(msg),
    sendResponse,
    (result) => ({ ok: true, ...result })
  );
}

type MessageHandler = (
  msg: Record<string, unknown>,
  sender: chrome.runtime.MessageSender,
  sendResponse: SendResponseFn
) => boolean;

function handleDistillGlossary(
  msg: Record<string, unknown>,
  sender: chrome.runtime.MessageSender,
  sendResponse: SendResponseFn
): boolean {
  const fromYoutube = isYoutubeSender(sender);
  const fromExtension = isExtensionPageSender(sender);
  if (!fromYoutube && !fromExtension) {
    sendResponse({ ok: false, error: "untrusted sender", errorCode: "AI_UNTRUSTED_SENDER" });
    return false;
  }
  const req = parseGlossaryDistillRequest(msg);
  if (!req || (fromYoutube && !videoIdMatchesPageUrls(req.videoId, senderPageUrls(sender)))) {
    sendResponse({ ok: false, error: "invalid glossary distill request" });
    return false;
  }
  return respondAsync(
    distillVideoGlossary(req),
    sendResponse,
    (result) => result
  );
}

function handleClassifyLockedTerm(
  msg: Record<string, unknown>,
  sender: chrome.runtime.MessageSender,
  sendResponse: SendResponseFn
): boolean {
  if (!isYoutubeSender(sender)) {
    sendResponse({ ok: false, error: "untrusted sender", errorCode: "AI_UNTRUSTED_SENDER" });
    return false;
  }
  const req = parseClassifyLockedTermRequest(msg);
  if (!req || !videoIdMatchesPageUrls(req.videoId, senderPageUrls(sender))) {
    sendResponse({ ok: false, error: "invalid term classification request" });
    return false;
  }
  return respondAsync(
    classifyLockedTermTopic(req),
    sendResponse,
    (result) => result
  );
}

function handleMutateGlossary(
  msg: Record<string, unknown>,
  sender: chrome.runtime.MessageSender,
  sendResponse: SendResponseFn
): boolean {
  const fromExtension = isExtensionPageSender(sender);
  const fromYoutube = !fromExtension && isYoutubeSender(sender);
  if (!fromExtension && !fromYoutube) {
    sendResponse({ ok: false, error: "untrusted sender", errorCode: "AI_UNTRUSTED_SENDER" });
    return false;
  }
  return respondAsync(
    mutateGlossary(msg, fromExtension),
    sendResponse,
    (result) => result
  );
}

const RUNTIME_MESSAGE_HANDLERS: Readonly<Record<string, MessageHandler>> = Object.freeze({
  getAiTokenUsage: (_msg, sender, sendResponse) =>
    respondPopupAsync(sender, sendResponse, () => currentAiTokenUsage(), (usage) => ({ ok: true, usage })),
  resetAiTokenUsage: (_msg, sender, sendResponse) =>
    respondPopupAsync(sender, sendResponse, () => resetAiTokenUsage(), (usage) => ({ ok: true, usage })),
  setAiTokenPricing: (msg, sender, sendResponse) =>
    respondPopupAsync(
      sender,
      sendResponse,
      () => setAiTokenPricing(msg.scope, msg.pricing),
      (usage) => ({ ok: true, usage })
    ),
  debugLog: handleDebugLog,
  getDebugLogs: (_msg, sender, sendResponse) =>
    respondPopupAsync(sender, sendResponse, () => exportDebugLogs(), (logs) => ({ ok: true, logs })),
  clearDebugLogs: (_msg, sender, sendResponse) =>
    respondPopupAsync(sender, sendResponse, () => clearDebugLogs(), () => ({ ok: true })),
  clearTranslationCache: handleClearTranslationCache,
  ledgerRead: handleLedgerRead,
  ledgerWrite: handleLedgerWrite,
  distillGlossary: handleDistillGlossary,
  classifyLockedTerm: handleClassifyLockedTerm,
  mutateGlossary: handleMutateGlossary,
  cancelAiTranslation: handleCancelAiTranslation,
  cancelAiTranslationRequest: handleCancelAiTranslationRequest,
  promoteAiTranslationRequest: handlePromoteAiTranslationRequest,
  translateBatch: handleTranslateBatch
});

if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.onMessage) {
  chrome.runtime.onMessage.addListener((msg: Record<string, unknown>, sender, sendResponse) => {
    const runtimeId = chrome.runtime && chrome.runtime.id;
    if (runtimeId && sender && sender.id && sender.id !== runtimeId) return undefined;
    const type = msg && typeof msg.type === "string" ? msg.type : "";
    const handler = Object.prototype.hasOwnProperty.call(RUNTIME_MESSAGE_HANDLERS, type)
      ? RUNTIME_MESSAGE_HANDLERS[type] : null;
    return handler ? handler(msg, sender, sendResponse) : undefined;
  });
}
