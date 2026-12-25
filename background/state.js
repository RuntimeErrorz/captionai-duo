// Service-worker state, caches, diagnostics, validation and concurrency.
"use strict";

// background.js — translation service worker
// Routes cross-origin translation requests here so host_permissions apply
// and content scripts never hit page-CORS restrictions.
//
// AI requests use bounded, fully diagnosed HTTP retries; content.js
// separately retries a rejected semantic page.

const AI_BATCH_INFLIGHT = new Map();

const AI_TIMEOUT_FAST_MS = 30000;
const AI_TIMEOUT_THINKING_MS = 90000;
// Waiting for response headers is a different failure mode from consuming a
// healthy SSE body. Retry a dead route promptly while still allowing the
// complete response body to use the normal model deadline.
const AI_CONNECT_TIMEOUT_URGENT_MS = 8000;
const AI_CONNECT_TIMEOUT_PREFETCH_MS = 12000;
const AI_STREAM_COMPLETION_GRACE_MS = 750;
const AI_MAX_ATTEMPTS = 3;
const MAX_TRANSLATE_CHARS = 4000;
const MAX_BATCH_ITEMS = YTDS_SHARED.aiRequestItemsLimit();
const MAX_PROMPT_SOURCE_CHARS = 28000;
const AI_PROMPT_CACHE_VERSION = YTDS_SHARED.AI_PROMPT_CACHE_VERSION;
const AI_RESPONSE_CACHE_KEY = "ytdsAiResponseCacheV1";
const AI_RESPONSE_CACHE_MAX_ENTRIES = 96;
const AI_RESPONSE_CACHE_MAX_CHARS = 2000000;
const AI_TOKEN_USAGE_KEY = "ytdsAiTokenUsageV1";
const AI_RETRY_AFTER_ATTEMPT_MAX_MS = 10000;
const AI_RETRY_AFTER_FINAL_MAX_MS = 60000;
const AI_RETRY_BACKOFF_BASE_MS = 600;
const AI_RETRY_BACKOFF_MAX_MS = 5000;
const AI_RETRY_JITTER_MS = 250;
const DEBUG_FLUSH_DEBOUNCE_MS = 500;

// chrome.storage.session has a 10 MB quota in Chromium >= 112 (manifest sets
// that minimum, though forks may omit it) — degrade to in-memory state.
const sessionStore = (chrome.storage && chrome.storage.session) || null;
const debugStore = sessionStore || (chrome.storage && chrome.storage.local) || null;
// Keep enough headroom for a 30-minute reproduction at the current event
// rate. Detailed request/response/display payloads are retained in memory
// below, while session persistence is bounded well below Chrome's 10 MB quota
// so it never starves response cache, token usage, or status storage.
const DEBUG_MIN_RETENTION_MS = 30 * 60 * 1000;
const DEBUG_RETENTION_MS = DEBUG_MIN_RETENTION_MS + 15 * 60 * 1000;
const DEBUG_MAX = 50000;
const DEBUG_MAX_CHARS = 24000000;
const DEBUG_PERSIST_MAX_CHARS = 3500000;
const DEBUG_MAX_ENTRY_CHARS = 120000;
const DEBUG_BUNDLE_SCHEMA_VERSION = 1;
let debugLogs = [];
let debugChars = 0;
let debugPending = [];
const debugSeenSecrets = new Set();
let debugKnownSecrets = [];
let debugReady = false;
let debugFlushTimer = null;
let debugPersistChain = Promise.resolve();
let debugSequence = 0;
const aiActiveByTab = new Map();
const aiControllers = new Map();
const aiResponseCache = new Map();
let aiResponseCacheChars = 0;
let aiResponseCacheGeneration = 0;
let aiResponseCachePersist = Promise.resolve();
const emptyAiTokenUsage = () => ({
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
  cacheHitTokens: 0,
  cacheMissTokens: 0,
  reasoningTokens: 0,
  reportedRequests: 0,
  unreportedRequests: 0,
  updatedAt: 0
});
let aiTokenUsage = emptyAiTokenUsage();
let aiTokenUsagePersist = Promise.resolve();
function parseStrictFiniteNumber(value) {
  if (value == null || typeof value === "boolean") return NaN;
  if (typeof value === "string" && value.trim() === "") return NaN;
  const num = Number(value);
  return Number.isFinite(num) ? num : NaN;
}

const aiTokenUsageReady = sessionStore
  ? sessionStore.get({ [AI_TOKEN_USAGE_KEY]: null }).then((got) => {
      const stored = got && got[AI_TOKEN_USAGE_KEY];
      if (!stored || typeof stored !== "object") return;
      for (const key of Object.keys(aiTokenUsage)) {
        const value = parseStrictFiniteNumber(stored[key]);
        if (Number.isFinite(value)) aiTokenUsage[key] = Math.max(0, Math.round(value));
      }
    }).catch(() => {})
  : Promise.resolve();
function debugSecretsFromLocalStorage(stored) {
  const secrets = new Set();
  const add = (value) => {
    const text = String(value || "").trim();
    if (text.length >= 4) secrets.add(text);
  };
  const keys = stored && stored.aiApiKeys;
  if (keys && typeof keys === "object") Object.values(keys).forEach(add);
  const profileStore = stored && stored.aiConfigProfileStoreV1;
  const profiles = profileStore && Array.isArray(profileStore.profiles)
    ? profileStore.profiles : [];
  for (const profile of profiles) add(profile && profile.apiKey);
  return Array.from(secrets).sort((a, b) => b.length - a.length);
}

function rememberDebugSecrets(values) {
  for (const secret of Array.isArray(values) ? values : []) {
    const text = String(secret || "").trim();
    if (text.length >= 4) debugSeenSecrets.add(text);
  }
  debugKnownSecrets = Array.from(debugSeenSecrets).sort((a, b) => b.length - a.length);
}

async function refreshDebugKnownSecrets() {
  const localStore = chrome.storage && chrome.storage.local;
  if (!localStore) return;
  try {
    const stored = await localStore.get({
      aiApiKeys: {}, aiConfigProfileStoreV1: null
    });
    rememberDebugSecrets(debugSecretsFromLocalStorage(stored));
  } catch (_e) { /* keep previously remembered secrets */ }
}

function sanitizeDebugValue(value) {
  return YTDS_SHARED.sanitizeDiagnosticValue(value, {
    secrets: debugKnownSecrets,
    maxArray: 512,
    maxKeys: 128,
    maxStringChars: 30000
  });
}

function sanitizeDebugEntry(entry) {
  const value = entry && typeof entry === "object" ? entry : {};
  const event = String(sanitizeDebugValue(value.event || "event")).slice(0, 96);
  const data = sanitizeDebugValue(value.data == null ? null : value.data);
  const seq = parseStrictFiniteNumber(value.sequence);
  return {
    protocolVersion: DEBUG_BUNDLE_SCHEMA_VERSION,
    sequence: Number.isFinite(seq) ? Math.max(0, Math.floor(seq)) : 0,
    ts: String(sanitizeDebugValue(value.ts || new Date().toISOString())).slice(0, 48),
    scope: String(sanitizeDebugValue(value.scope || "background")).slice(0, 48),
    event,
    data
  };
}

const debugEntrySizes = new WeakMap();

function utf8ByteLength(text) {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) { bytes += 4; i++; }
    else bytes += 3;
  }
  return bytes;
}

function debugEntryCharSize(entry) {
  if (!entry || typeof entry !== "object") return 0;
  const cached = debugEntrySizes.get(entry);
  if (typeof cached === "number") return cached;
  let size = 0;
  try { size = utf8ByteLength(JSON.stringify(entry)); } catch (_e) { size = 0; }
  debugEntrySizes.set(entry, size);
  return size;
}

const debugHydrated = refreshDebugKnownSecrets().then(async () => {
  let storedLogs = [];
  if (debugStore) {
    try {
      const got = await debugStore.get({ ytdsDebugLogs: [] });
      storedLogs = Array.isArray(got && got.ytdsDebugLogs)
        ? got.ytdsDebugLogs.slice(-DEBUG_MAX) : [];
    } catch (_e) { /* in-memory diagnostics still work */ }
  }
  const hadPending = debugPending.length > 0;
  const rawStoredJson = storedLogs.length ? JSON.stringify(storedLogs) : "";
  debugSequence = 0;
  debugLogs = [...storedLogs, ...debugPending].map((entry) =>
    sanitizeDebugEntry({ ...entry, sequence: ++debugSequence }));
  debugPending = [];
  debugReady = true;
  debugChars = debugLogs.reduce((n, entry) => n + debugEntryCharSize(entry), 0);
  trimDebugLogs();
  const changedStored = storedLogs.length > 0 && JSON.stringify(debugLogs) !== rawStoredJson;
  if ((hadPending || changedStored) && debugStore) persistDebugLogs();
});

function persistedDebugLogsSlice() {
  const maxEntries = Math.min(debugLogs.length, DEBUG_MAX);
  const out = [];
  let chars = 0;
  for (let i = debugLogs.length - 1; i >= debugLogs.length - maxEntries; i--) {
    const entry = debugLogs[i];
    const size = debugEntryCharSize(entry) + 2;
    if (out.length && chars + size > DEBUG_PERSIST_MAX_CHARS) break;
    out.push(entry);
    chars += size;
  }
  return out.reverse();
}

function persistDebugLogs() {
  if (!debugStore || !debugReady) return Promise.resolve();
  const snapshot = persistedDebugLogsSlice();
  debugPersistChain = debugPersistChain.catch(() => {}).then(() =>
    debugStore.set({ ytdsDebugLogs: snapshot })
  );
  return debugPersistChain.catch(() => {});
}

if (chrome.storage && chrome.storage.onChanged &&
    typeof chrome.storage.onChanged.addListener === "function") {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    const credentialKeys = new Set([
      "aiApiKeys", "aiConfigProfileStoreV1"
    ]);
    if (areaName !== "local" || !Object.keys(changes || {}).some(
      (key) => credentialKeys.has(key)
    )) return;
    const oldCredentials = {};
    const newCredentials = {};
    for (const key of credentialKeys) {
      if (changes[key]) {
        oldCredentials[key] = changes[key].oldValue;
        newCredentials[key] = changes[key].newValue;
      }
    }
    rememberDebugSecrets([
      ...debugSecretsFromLocalStorage(oldCredentials),
      ...debugSecretsFromLocalStorage(newCredentials)
    ]);
    Promise.all([debugHydrated, refreshDebugKnownSecrets()]).then(() => {
      debugLogs = debugLogs.map(sanitizeDebugEntry);
      debugChars = debugLogs.reduce((n, entry) => n + debugEntryCharSize(entry), 0);
      trimDebugLogs();
      return persistDebugLogs();
    }).catch(() => {});
  });
}

const aiResponseCacheReady = sessionStore
  ? sessionStore.get({ [AI_RESPONSE_CACHE_KEY]: [] }).then((got) => {
      const entries = Array.isArray(got && got[AI_RESPONSE_CACHE_KEY])
        ? got[AI_RESPONSE_CACHE_KEY] : [];
      for (const entry of entries) {
        if (!entry || typeof entry.key !== "string" ||
            !entry.value || !Array.isArray(entry.value.translations)) continue;
        const chars = utf8ByteLength(JSON.stringify(entry.value));
        if (chars > AI_RESPONSE_CACHE_MAX_CHARS) continue;
        aiResponseCache.set(entry.key, { value: entry.value, chars });
        aiResponseCacheChars += chars;
      }
      trimAiResponseCache();
    }).catch(() => {})
  : Promise.resolve();

function trimAiResponseCache() {
  while (aiResponseCache.size > AI_RESPONSE_CACHE_MAX_ENTRIES ||
         aiResponseCacheChars > AI_RESPONSE_CACHE_MAX_CHARS) {
    const first = aiResponseCache.entries().next().value;
    if (!first) break;
    aiResponseCache.delete(first[0]);
    aiResponseCacheChars -= Number(first[1] && first[1].chars) || 0;
  }
  if (aiResponseCacheChars < 0) aiResponseCacheChars = 0;
}

function persistAiTokenUsage(snapshot) {
  if (!sessionStore) return Promise.resolve();
  aiTokenUsagePersist = aiTokenUsagePersist.catch(() => {}).then(() =>
    sessionStore.set({ [AI_TOKEN_USAGE_KEY]: snapshot })
  );
  return aiTokenUsagePersist.catch(() => {});
}

async function recordAiTokenUsage(rawUsage) {
  await aiTokenUsageReady;
  const usage = YTDS_SHARED.normalizeAiTokenUsage(rawUsage);
  if (usage) {
    for (const key of [
      "promptTokens", "completionTokens", "totalTokens",
      "cacheHitTokens", "cacheMissTokens", "reasoningTokens"
    ]) aiTokenUsage[key] += usage[key];
    aiTokenUsage.reportedRequests++;
  } else {
    aiTokenUsage.unreportedRequests++;
  }
  aiTokenUsage.updatedAt = Date.now();
  await persistAiTokenUsage({ ...aiTokenUsage });
  return usage;
}

async function currentAiTokenUsage() {
  await aiTokenUsageReady;
  return { ...aiTokenUsage };
}

async function resetAiTokenUsage() {
  await aiTokenUsageReady;
  aiTokenUsage = emptyAiTokenUsage();
  await persistAiTokenUsage({ ...aiTokenUsage });
  return { ...aiTokenUsage };
}

function persistAiResponseCache() {
  if (!sessionStore) return Promise.resolve();
  const entries = Array.from(aiResponseCache, ([key, entry]) => ({
    key,
    value: entry.value
  }));
  aiResponseCachePersist = aiResponseCachePersist.catch(() => {}).then(() =>
    sessionStore.set({ [AI_RESPONSE_CACHE_KEY]: entries })
  );
  return aiResponseCachePersist.catch(() => {});
}

function hashCacheText(value, seed) {
  const text = String(value || "");
  let hash = seed >>> 0;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function aiResponseCacheId(config, items, targetLang, sourceLang, contextBefore, contextAfter) {
  const currentItems = Array.isArray(items) ? items.filter(Boolean) : [];
  const preparedContext = YTDS_SHARED.preparePromptContexts(
    contextBefore, contextAfter, config.contextPast, config.contextFuture,
    currentItems, MAX_PROMPT_SOURCE_CHARS
  );
  const canonical = JSON.stringify({
    version: AI_PROMPT_CACHE_VERSION,
    endpoint: String(config.endpoint || ""),
    endpointKind: String(config.endpointKind || ""),
    model: String(config.model || ""),
    extraBody: config.extraBodyCanonical || "{}",
    targetLang: String(targetLang || ""),
    sourceLang: String(sourceLang || ""),
    current: YTDS_SHARED.compactAiPromptCueRows(currentItems),
    // The model sees request-local positions, but cached translations still
    // contain the caller's absolute IDs. Keep those coordinates in the cache
    // identity so equal text at different timeline locations cannot collide.
    absoluteIds: currentItems.map((item) => String(item && item.id || "")),
    past: YTDS_SHARED.compactAiPromptContextRows(preparedContext.past),
    future: YTDS_SHARED.compactAiPromptContextRows(preparedContext.future)
  });
  return `${canonical.length}:${hashCacheText(canonical, 2166136261).toString(36)}:` +
    hashCacheText(canonical, 3339675911).toString(36);
}

function cloneTranslationItem(item) {
  return {
    ...item,
    ...(Array.isArray(item && item.alignedChunks) ? {
      alignedChunks: item.alignedChunks.map((chunk) => ({
        ...chunk,
        ids: Array.isArray(chunk && chunk.ids) ? chunk.ids.slice() : []
      }))
    } : {})
  };
}

function cloneCachedTranslations(value, cacheHit) {
  const source = value && Array.isArray(value.translations) ? value.translations : [];
  const translations = source.map(cloneTranslationItem);
  Object.defineProperty(translations, "deferredIds", {
    value: Array.isArray(value && value.deferredIds) ? value.deferredIds.slice() : []
  });
  Object.defineProperty(translations, "httpDiagnostics", {
    value: { attempts: [], cacheHit: !!cacheHit }
  });
  return translations;
}

async function readAiResponseCache(key) {
  await aiResponseCacheReady;
  const entry = aiResponseCache.get(key);
  if (!entry) return null;
  aiResponseCache.delete(key);
  aiResponseCache.set(key, entry);
  return cloneCachedTranslations(entry.value, true);
}

function currentAiResponseCacheGeneration() {
  return aiResponseCacheGeneration;
}

async function writeAiResponseCache(key, translations, expectedGeneration) {
  await aiResponseCacheReady;
  if (Number.isInteger(expectedGeneration) && expectedGeneration !== aiResponseCacheGeneration) {
    return;
  }
  const value = {
    translations: Array.from(translations || [], cloneTranslationItem),
    deferredIds: Array.isArray(translations && translations.deferredIds)
      ? translations.deferredIds.slice() : []
  };
  const chars = utf8ByteLength(JSON.stringify(value));
  if (!value.translations.length || chars > AI_RESPONSE_CACHE_MAX_CHARS) return;
  const previous = aiResponseCache.get(key);
  if (previous) aiResponseCacheChars -= previous.chars;
  aiResponseCache.delete(key);
  aiResponseCache.set(key, { value, chars });
  aiResponseCacheChars += chars;
  trimAiResponseCache();
  persistAiResponseCache();
}

function cancelAiTranslationsForVideo(videoId) {
  const target = String(videoId || "");
  for (const set of Array.from(aiControllers.values())) {
    for (const entry of Array.from(set)) {
      if (!target || entry.videoId === target) entry.controller.abort();
    }
  }
}

async function clearAiTranslationCache(videoIdValue) {
  const rawVideoId = String(videoIdValue == null ? "" : videoIdValue).trim();
  const videoId = rawVideoId && /^[A-Za-z0-9_-]{6,32}$/.test(rawVideoId) ? rawVideoId : "";
  await aiResponseCacheReady;
  aiResponseCacheGeneration++;
  const clearedResponses = aiResponseCache.size;
  aiResponseCache.clear();
  aiResponseCacheChars = 0;
  if (sessionStore) {
    aiResponseCachePersist = aiResponseCachePersist.catch(() => {}).then(() =>
      sessionStore.set({ [AI_RESPONSE_CACHE_KEY]: [], ytdsAiStatus: null })
    );
    await aiResponseCachePersist.catch(() => {});
  }
  cancelAiTranslationsForVideo(videoId);

  let clearedVideos = 0;
  const localStore = chrome.storage && chrome.storage.local;
  if (localStore) {
    const prefix = YTDS_SHARED.AI_LEDGER_KEY_PREFIX || "aiLedgerV1:";
    const indexKey = YTDS_SHARED.AI_LEDGER_INDEX_KEY || "aiLedgerIndexV1";
    const clearRevKey = YTDS_SHARED.AI_CACHE_CLEAR_REVISION_KEY || "aiTranslationCacheRevision";
    let allKeys = [];
    if (typeof localStore.getKeys === "function") {
      allKeys = await localStore.getKeys().catch(() => []);
    } else {
      const all = await localStore.get(null).catch(() => ({}));
      allKeys = Object.keys(all || {});
    }
    const targetPrefix = videoId ? `${prefix}${videoId}:` : prefix;
    const ledgerKeys = allKeys.filter((key) => key.startsWith(targetPrefix));
    clearedVideos = ledgerKeys.length;
    if (!videoId) {
      const toRemove = allKeys.filter((key) => key === indexKey || key.startsWith(prefix));
      if (toRemove.length) await localStore.remove(toRemove).catch(() => {});
    } else if (ledgerKeys.length) {
      await localStore.remove(ledgerKeys).catch(() => {});
      const gotIndex = await localStore.get({ [indexKey]: {} }).catch(() => ({}));
      const index = gotIndex && gotIndex[indexKey] && typeof gotIndex[indexKey] === "object"
        ? { ...gotIndex[indexKey] } : {};
      let indexChanged = false;
      for (const key of ledgerKeys) {
        if (Object.prototype.hasOwnProperty.call(index, key)) {
          delete index[key];
          indexChanged = true;
        }
      }
      if (indexChanged) await localStore.set({ [indexKey]: index }).catch(() => {});
    }
    const gotRev = await localStore.get({ [clearRevKey]: null }).catch(() => ({}));
    const prevRev = Math.max(0, Number(gotRev && gotRev[clearRevKey] && gotRev[clearRevKey].rev) || 0);
    await localStore.set({
      [clearRevKey]: { rev: prevRev + 1, videoId, at: Date.now() }
    }).catch(() => {});
  }
  return { clearedVideos, clearedResponses, videoId };
}

function appendDebug(scope, event, data) {
  let entry = sanitizeDebugEntry({
    sequence: ++debugSequence,
    ts: new Date().toISOString(),
    scope: String(scope || "background"),
    event: String(event || "event"),
    data: data == null ? null : data
  });
  let serialized = "";
  try { serialized = JSON.stringify(entry); } catch (_e) { serialized = ""; }
  if (!serialized || serialized.length > DEBUG_MAX_ENTRY_CHARS) {
    entry = sanitizeDebugEntry({
      sequence: entry.sequence,
      ts: entry.ts,
      scope: entry.scope,
      event: entry.event,
      data: {
        truncated: true,
        originalChars: serialized.length,
        keys: data && typeof data === "object" ? Object.keys(data).slice(0, 24) : []
      }
    });
    serialized = JSON.stringify(entry);
  }
  const entryBytes = utf8ByteLength(serialized);
  debugEntrySizes.set(entry, entryBytes);
  if (!debugReady) {
    if (debugPending.length < DEBUG_MAX) debugPending.push(entry);
    return;
  }
  debugLogs.push(entry);
  debugChars += entryBytes;
  trimDebugLogs();
  if (!debugStore || debugFlushTimer) return;
  debugFlushTimer = setTimeout(() => {
    debugFlushTimer = null;
    persistDebugLogs();
  }, DEBUG_FLUSH_DEBOUNCE_MS);
}

function trimDebugLogs() {
  const cutoff = Date.now() - DEBUG_RETENTION_MS;
  const isTooOld = (entry) => {
    const timestamp = Date.parse(String(entry && entry.ts || ""));
    return Number.isFinite(timestamp) && timestamp < cutoff;
  };
  let drop = 0;
  while (drop < debugLogs.length &&
      (debugLogs.length - drop > DEBUG_MAX || debugChars > DEBUG_MAX_CHARS ||
       isTooOld(debugLogs[drop]))) {
    debugChars -= debugEntryCharSize(debugLogs[drop]);
    drop++;
  }
  if (drop > 0) debugLogs.splice(0, drop);
  if (debugChars < 0) debugChars = 0;
}

async function exportDebugLogs() {
  await debugHydrated;
  // Re-sanitize at the final boundary so legacy session entries and a key
  // added after the event was recorded cannot leak through the clipboard.
  await refreshDebugKnownSecrets();
  const entries = debugLogs.map(sanitizeDebugEntry);
  const firstTs = entries.length ? entries[0].ts : "";
  const lastTs = entries.length ? entries[entries.length - 1].ts : "";
  const firstMs = Date.parse(firstTs);
  const lastMs = Date.parse(lastTs);
  return JSON.stringify({
    schemaVersion: DEBUG_BUNDLE_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    extensionVersion: String(chrome.runtime.getManifest().version || ""),
    entryCount: entries.length,
    coverageMs: Number.isFinite(firstMs) && Number.isFinite(lastMs)
      ? Math.max(0, lastMs - firstMs) : 0,
    firstEntryAt: firstTs,
    lastEntryAt: lastTs,
    entries
  }, null, 2);
}

async function clearDebugLogs() {
  await debugHydrated;
  if (debugFlushTimer) {
    clearTimeout(debugFlushTimer);
    debugFlushTimer = null;
  }
  debugLogs = [];
  debugChars = 0;
  if (debugStore) {
    debugPersistChain = debugPersistChain.catch(() => {}).then(() =>
      debugStore.set({ ytdsDebugLogs: [] })
    );
    await debugPersistChain.catch(() => {});
  }
}

function isYoutubeSender(sender) {
  return senderPageUrls(sender).some(YTDS_SHARED.isYoutubePageUrl);
}

function senderPageUrls(sender) {
  // tab.url reflects the current SPA location more reliably; sender.url can
  // still be the restored/home document URL during the browser's first video.
  return [
    sender && sender.tab && sender.tab.url,
    sender && sender.url
  ].filter((value) => typeof value === "string" && value);
}

function cleanTargetLang(value) {
  return YTDS_SHARED.TARGET_LANGS.includes(value) ? value : "";
}

function cleanSourceLang(value) {
  const lang = typeof value === "string" ? value.trim() : "";
  return /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8}){0,2}$/.test(lang)
    ? lang.slice(0, 24) : "";
}

function cleanText(value) {
  if (typeof value !== "string") return "";
  const text = value.trim();
  return text && text.length <= MAX_TRANSLATE_CHARS ? text : "";
}

function cleanContext(value, limit) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > limit) return null;
  const out = [];
  for (const entry of value) {
    const text = cleanText(entry && entry.text);
    if (!text) return null;
    out.push({
      id: entry && entry.id != null ? String(entry.id).slice(0, 24) : "",
      text
    });
  }
  return out;
}

function parseStrictFiniteMs(value) {
  if (value == null || typeof value === "boolean") return NaN;
  if (typeof value === "string" && value.trim() === "") return NaN;
  const num = Number(value);
  return Number.isFinite(num) ? num : NaN;
}

function cleanBatchItems(value) {
  if (!Array.isArray(value) || !value.length || value.length > MAX_BATCH_ITEMS) return null;
  const seen = new Set();
  const out = [];
  for (const entry of value) {
    const id = String(entry && entry.id);
    const cueId = String(entry && entry.cueId);
    const text = cleanText(entry && entry.text);
    const startMs = parseStrictFiniteMs(entry && entry.startMs);
    const endMs = parseStrictFiniteMs(entry && entry.endMs);
    if (!/^\d{1,8}$/.test(id) || !/^\d{1,8}$/.test(cueId) || seen.has(id) || !text ||
        !Number.isFinite(startMs) || !Number.isFinite(endMs) ||
        startMs < 0 || endMs < startMs || endMs > 7 * 24 * 60 * 60 * 1000) return null;
    seen.add(id);
    const pauseMs = parseStrictFiniteMs(entry && entry.pauseAfterMs);
    out.push({
      id,
      cueId,
      text,
      startMs: Math.round(startMs),
      endMs: Math.round(endMs),
      pauseAfterMs: Math.max(0, Math.min(600000,
        Math.round(Number.isFinite(pauseMs) ? pauseMs : 0))),
      softAfter: !!(entry && entry.softAfter),
      hardAfter: !!(entry && entry.hardAfter)
    });
  }
  return out;
}

function acquireAiSlot(sender, urgent, maxConcurrency) {
  const key = sender && sender.tab && Number.isInteger(sender.tab.id)
    ? `tab:${sender.tab.id}` : "extension";
  const state = aiActiveByTab.get(key) || { active: 0 };
  const maxActive = YTDS_SHARED.normalizeAiMaxConcurrency(maxConcurrency, 4);
  const status = YTDS_SHARED.aiConcurrencyStatus(
    state.active, maxActive, !!urgent
  );
  if (!status.allowed) {
    const err = new Error("AI local concurrency guard busy");
    err.rateLimited = true;
    err.retryAfterMs = status.retryAfterMs;
    err.limitReason = status.reason;
    throw err;
  }
  state.active++;
  aiActiveByTab.set(key, state);
  return () => {
    state.active = Math.max(0, state.active - 1);
    if (!state.active) aiActiveByTab.delete(key);
  };
}

function persistAiStatus(kind, errorCode) {
  if (!sessionStore) return;
  sessionStore.set({
    ytdsAiStatus: kind ? {
      kind,
      // The popup only needs the normalized code. Do not persist provider
      // error text, which may echo prompt data or credentials.
      message: "",
      errorCode: String(errorCode || "").slice(0, 64),
      ts: Date.now()
    } : null
  }).catch(() => {});
}

function parseRetryAfterMs(res, maxMs) {
  const raw = res && res.headers && typeof res.headers.get === "function"
    ? String(res.headers.get("Retry-After") || "").trim() : "";
  if (!raw) return 0;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(maxMs, Math.ceil(seconds * 1000));
  }
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    if (delta > 0) return Math.min(maxMs, Math.ceil(delta));
  }
  return 0;
}

function retryDelayMs(res, attempt) {
  const retryAfterMs = parseRetryAfterMs(res, AI_RETRY_AFTER_ATTEMPT_MAX_MS);
  if (retryAfterMs > 0) return retryAfterMs;
  return Math.min(AI_RETRY_BACKOFF_MAX_MS, AI_RETRY_BACKOFF_BASE_MS * Math.pow(2, attempt)) +
    Math.round(Math.random() * AI_RETRY_JITTER_MS);
}


// A newly granted API host is new request material: bump the shared revision
// so open video tabs retry, even if the popup closed during the prompt.
if (chrome.permissions && chrome.permissions.onAdded &&
    typeof chrome.permissions.onAdded.addListener === "function") {
  chrome.permissions.onAdded.addListener(async (granted) => {
    if (!granted || !Array.isArray(granted.origins) || !granted.origins.length) return;
    try {
      const stored = await chrome.storage.sync.get({ aiExtraBodyRevision: 0 });
      const prevRev = parseStrictFiniteNumber(stored.aiExtraBodyRevision);
      await chrome.storage.sync.set({
        aiExtraBodyRevision: (Number.isFinite(prevRev) ? Math.max(0, Math.floor(prevRev)) : 0) + 1
      });
    } catch (_e) { /* the next manual change retries */ }
  });
}
