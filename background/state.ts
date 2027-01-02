// Service-worker state, response cache, validation and concurrency.
// Routes cross-origin translation requests here so host_permissions apply
// and content scripts never hit page-CORS restrictions.

import {
  AI_CACHE_CLEAR_REVISION_KEY,
  AI_LEDGER_INDEX_KEY,
  AI_LEDGER_KEY_PREFIX,
  AI_PROMPT_CACHE_VERSION,
  TARGET_LANGS,
  aiRequestItemsLimit,
  compactAiPromptContextRows,
  compactAiPromptCueRows,
  normalizeAiMaxConcurrency,
  normalizeAiProviderType,
  parseFiniteNumber,
  preparePromptContexts,
  utf8ByteLength
} from "../shared/core.ts";
import { aiConcurrencyStatus } from "../shared/commit-state.ts";
import {
  channelGlossaryFingerprint,
  compressVideoMetadataForPrompt
} from "../shared/context-metadata.ts";
import { isYoutubePageUrl } from "../shared/youtube-url.ts";
import type {
  CacheClearState,
  ChannelGlossaryEntry,
  PromptContextEntry,
  TranslationItem,
  TranslationListResult,
  VideoMetadata
} from "../shared/types.ts";
import { enqueueAiLedgerTx } from "./ledger.ts";
import type {
  AiBatchSubscriber,
  AiControllerEntry,
  AiExtendedError,
  AiRuntimeConfig,
  AiTokenUsageMeta,
  CleanBatchItem,
  DebugLogEntry,
  InflightBatchEntry
} from "./types.ts";

export {
  appendDebug,
  clearDebugLogs,
  debugHydrated,
  debugLogs,
  exportDebugLogs,
  rememberDebugSecrets
} from "./diagnostics-store.ts";
export {
  aiTokenScopeKey,
  currentAiTokenUsage,
  recordAiTokenUsage,
  resetAiTokenUsage,
  setAiTokenPricing
} from "./token-usage.ts";
export type { StoredAiTokenUsage } from "./token-usage.ts";
export { utf8ByteLength };
export type {
  AiBatchSubscriber,
  AiControllerEntry,
  AiExtendedError,
  AiRuntimeConfig,
  AiTokenUsageMeta,
  CleanBatchItem,
  DebugLogEntry,
  InflightBatchEntry
};

export const AI_BATCH_INFLIGHT = new Map<string, InflightBatchEntry>();

export const AI_TIMEOUT_FAST_MS = 30000;
export const AI_TIMEOUT_THINKING_MS = 90000;
export const AI_CONNECT_TIMEOUT_URGENT_MS = 8000;
export const AI_CONNECT_TIMEOUT_PREFETCH_MS = 12000;
export const AI_STREAM_COMPLETION_GRACE_MS = 750;
export const AI_MAX_ATTEMPTS = 3;
export const MAX_TRANSLATE_CHARS = 4000;
export const MAX_BATCH_ITEMS = aiRequestItemsLimit();
export const MAX_PROMPT_SOURCE_CHARS = 28000;
export { AI_PROMPT_CACHE_VERSION };
const AI_RESPONSE_CACHE_KEY = "ytdsAiResponseCacheV1";
const AI_RESPONSE_CACHE_MAX_ENTRIES = 96;
const AI_RESPONSE_CACHE_MAX_CHARS = 2000000;
export const AI_RETRY_AFTER_ATTEMPT_MAX_MS = 10000;
export const AI_RETRY_AFTER_FINAL_MAX_MS = 60000;
const AI_RETRY_BACKOFF_BASE_MS = 600;
const AI_RETRY_BACKOFF_MAX_MS = 5000;
const AI_RETRY_JITTER_MS = 250;
const MAX_CLEAR_VIDEO_HISTORY = 200;

const sessionStore = (chrome.storage && chrome.storage.session) || null;

export const aiActiveByTab = new Map<string, { active: number }>();
export const aiControllers = new Map<number, Set<AiControllerEntry>>();
const aiResponseCache = new Map<string, { value: { translations: TranslationItem[]; deferredIds: string[] }; chars: number }>();
let aiResponseCacheChars = 0;
let aiResponseCacheGeneration = 0;
let aiResponseCachePersist: Promise<unknown> = Promise.resolve();

export function parseStrictFiniteNumber(value: unknown): number {
  return parseFiniteNumber(value);
}

const aiResponseCacheReady = sessionStore
  ? sessionStore.get({ [AI_RESPONSE_CACHE_KEY]: [] }).then((got) => {
      const entries = Array.isArray(got && got[AI_RESPONSE_CACHE_KEY])
        ? (got[AI_RESPONSE_CACHE_KEY] as Array<{ key?: unknown; value?: { translations?: TranslationItem[]; deferredIds?: string[] } }>)
        : [];
      for (const entry of entries) {
        if (!entry || typeof entry.key !== "string" ||
            !entry.value || !Array.isArray(entry.value.translations)) continue;
        const chars = utf8ByteLength(JSON.stringify(entry.value));
        if (chars > AI_RESPONSE_CACHE_MAX_CHARS) continue;
        const previous = aiResponseCache.get(entry.key);
        if (previous) aiResponseCacheChars = Math.max(0, aiResponseCacheChars - previous.chars);
        aiResponseCache.set(entry.key, {
          value: {
            translations: entry.value.translations,
            deferredIds: Array.isArray(entry.value.deferredIds) ? entry.value.deferredIds : []
          },
          chars
        });
        aiResponseCacheChars += chars;
      }
      trimAiResponseCache();
    }).catch(() => {})
  : Promise.resolve();

function trimAiResponseCache(): void {
  while (aiResponseCache.size > AI_RESPONSE_CACHE_MAX_ENTRIES ||
         aiResponseCacheChars > AI_RESPONSE_CACHE_MAX_CHARS) {
    const first = aiResponseCache.entries().next().value;
    if (!first) break;
    aiResponseCache.delete(first[0]);
    aiResponseCacheChars -= Number(first[1] && first[1].chars) || 0;
  }
  if (aiResponseCacheChars < 0) aiResponseCacheChars = 0;
}

function persistAiResponseCache(): Promise<unknown> {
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

function hashCacheText(value: unknown, seed: number): number {
  const text = String(value || "");
  let hash = seed >>> 0;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function aiResponseCacheId(
  config: Partial<AiRuntimeConfig>,
  items: CleanBatchItem[],
  targetLang: string,
  sourceLang: string,
  contextBefore: PromptContextEntry[],
  contextAfter: PromptContextEntry[],
  promptContext?: {
    videoMetadata?: VideoMetadata | null;
    channelGlossary?: ChannelGlossaryEntry[] | null;
  } | null
): string {
  const currentItems = Array.isArray(items) ? items.filter(Boolean) : [];
  const preparedContext = preparePromptContexts(
    contextBefore, contextAfter, config.contextPast, config.contextFuture,
    currentItems, MAX_PROMPT_SOURCE_CHARS
  );
  const metadataPrompt = promptContext && promptContext.videoMetadata
    ? compressVideoMetadataForPrompt(promptContext.videoMetadata) : "";
  const glossaryFp = promptContext && promptContext.channelGlossary
    ? channelGlossaryFingerprint(promptContext.channelGlossary) : "";
  const providerType = normalizeAiProviderType(config.providerType, "openai");
  const canonical = JSON.stringify({
    version: AI_PROMPT_CACHE_VERSION,
    ...(providerType !== "openai" ? { providerType } : {}),
    endpoint: String(config.endpoint || ""),
    endpointKind: String(config.endpointKind || ""),
    model: String(config.model || ""),
    extraBody: config.extraBodyCanonical || "{}",
    targetLang: String(targetLang || ""),
    sourceLang: String(sourceLang || ""),
    current: compactAiPromptCueRows(currentItems),
    absoluteIds: currentItems.map((item) => String((item && item.id) || "")),
    past: compactAiPromptContextRows(preparedContext.past),
    future: compactAiPromptContextRows(preparedContext.future),
    ...(metadataPrompt ? { videoMetadata: metadataPrompt } : {}),
    ...(glossaryFp ? { channelGlossary: glossaryFp } : {})
  });
  return `${canonical.length}:${hashCacheText(canonical, 2166136261).toString(36)}:` +
    hashCacheText(canonical, 3339675911).toString(36);
}

function cloneTranslationItem(item: TranslationItem): TranslationItem {
  const chunks = item && Array.isArray(item.alignedChunks) ? item.alignedChunks : null;
  return {
    ...item,
    ...(chunks ? {
      alignedChunks: chunks.map((chunk) => ({
        ...chunk,
        ids: Array.isArray(chunk && chunk.ids) ? chunk.ids.slice() : []
      }))
    } : {})
  };
}

function cloneCachedTranslations(
  value: { translations?: TranslationItem[]; deferredIds?: string[] } | null | undefined,
  cacheHit: boolean
): TranslationListResult {
  const source = value && Array.isArray(value.translations) ? value.translations : [];
  const deferred = value && Array.isArray(value.deferredIds) ? value.deferredIds.slice() : [];
  const translations: TranslationListResult = source.map(cloneTranslationItem);
  Object.defineProperty(translations, "deferredIds", { value: deferred });
  Object.defineProperty(translations, "httpDiagnostics", {
    value: { attempts: [], cacheHit: !!cacheHit }
  });
  return translations;
}

export async function readAiResponseCache(key: string): Promise<TranslationListResult | null> {
  await aiResponseCacheReady;
  const entry = aiResponseCache.get(key);
  if (!entry) return null;
  aiResponseCache.delete(key);
  aiResponseCache.set(key, entry);
  return cloneCachedTranslations(entry.value, true);
}

export function currentAiResponseCacheGeneration(): number {
  return aiResponseCacheGeneration;
}

export async function writeAiResponseCache(
  key: string,
  translations: TranslationListResult,
  expectedGeneration?: number
): Promise<void> {
  await aiResponseCacheReady;
  if (Number.isInteger(expectedGeneration) && expectedGeneration !== aiResponseCacheGeneration) {
    return;
  }
  const deferredIds = translations && Array.isArray(translations.deferredIds)
    ? translations.deferredIds.slice() : [];
  const value = {
    translations: Array.from(translations || [], cloneTranslationItem),
    deferredIds
  };
  const chars = utf8ByteLength(JSON.stringify(value));
  if (!value.translations.length || chars > AI_RESPONSE_CACHE_MAX_CHARS) return;
  const previous = aiResponseCache.get(key);
  if (previous) aiResponseCacheChars -= previous.chars;
  aiResponseCache.delete(key);
  aiResponseCache.set(key, { value, chars });
  aiResponseCacheChars += chars;
  trimAiResponseCache();
  void persistAiResponseCache();
}

function cancelAiTranslationsForVideo(videoId: string): void {
  const target = String(videoId || "");
  for (const set of Array.from(aiControllers.values())) {
    for (const entry of Array.from(set)) {
      if (!target || entry.videoId === target) entry.controller.abort();
    }
  }
}

function buildNextClearState(
  prevRaw: unknown,
  videoId: string,
  now: number
): CacheClearState {
  const prev = prevRaw && typeof prevRaw === "object"
    ? (prevRaw as Record<string, unknown>) : null;
  const parsedRev = parseFiniteNumber(prev && prev.rev);
  const prevRev = Number.isFinite(parsedRev) ? Math.max(0, Math.floor(parsedRev)) : 0;
  const nextRev = prevRev + 1;
  const parsedAll = parseFiniteNumber(prev && prev.allRev);
  const legacyAll = !prev || !prev.videoId ? prevRev : 0;
  const prevAllRev = Number.isFinite(parsedAll) ? Math.max(0, Math.floor(parsedAll)) : legacyAll;
  const prevByVideo: Record<string, number> = {};
  if (prev && prev.byVideo && typeof prev.byVideo === "object" && !Array.isArray(prev.byVideo)) {
    for (const [vid, r] of Object.entries(prev.byVideo as Record<string, unknown>)) {
      const n = parseFiniteNumber(r);
      if (/^[A-Za-z0-9_-]{6,32}$/.test(vid) && Number.isFinite(n) && n > 0) {
        prevByVideo[vid] = Math.floor(n);
      }
    }
  } else if (prev && typeof prev.videoId === "string" &&
      /^[A-Za-z0-9_-]{6,32}$/.test(prev.videoId) && prevRev > 0) {
    prevByVideo[prev.videoId] = prevRev;
  }
  if (!videoId) {
    return { rev: nextRev, allRev: nextRev, videoId: "", byVideo: {}, at: now };
  }
  prevByVideo[videoId] = nextRev;
  const trimmedEntries = Object.entries(prevByVideo)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_CLEAR_VIDEO_HISTORY);
  return {
    rev: nextRev,
    allRev: prevAllRev,
    videoId,
    byVideo: Object.fromEntries(trimmedEntries),
    at: now
  };
}

export async function clearAiTranslationCache(videoIdValue?: unknown): Promise<{
  clearedVideos: number;
  clearedResponses: number;
  videoId: string;
}> {
  const rawVideoId = String(videoIdValue == null ? "" : videoIdValue).trim();
  if (rawVideoId && !/^[A-Za-z0-9_-]{6,32}$/.test(rawVideoId)) {
    throw new Error("invalid video id");
  }
  const videoId = rawVideoId;
  cancelAiTranslationsForVideo(videoId);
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
  const runClear = async () => {
    if (!localStore) return;
    const prefix = AI_LEDGER_KEY_PREFIX || "aiLedgerV1:";
    const indexKey = AI_LEDGER_INDEX_KEY || "aiLedgerIndexV1";
    const clearRevKey = AI_CACHE_CLEAR_REVISION_KEY || "aiTranslationCacheRevision";
    let allKeys: string[] = [];
    const storeWithKeys = localStore as chrome.storage.LocalStorageArea & { getKeys?: () => Promise<string[]> };
    if (typeof storeWithKeys.getKeys === "function") {
      allKeys = await storeWithKeys.getKeys().catch(() => []);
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
      const gotIndex = await localStore.get({ [indexKey]: {} }).catch(() => ({} as Record<string, unknown>));
      const rawIndex = gotIndex && gotIndex[indexKey];
      const index = rawIndex && typeof rawIndex === "object"
        ? { ...(rawIndex as Record<string, unknown>) } : {};
      let indexChanged = false;
      for (const key of ledgerKeys) {
        if (Object.prototype.hasOwnProperty.call(index, key)) {
          delete index[key];
          indexChanged = true;
        }
      }
      if (indexChanged) await localStore.set({ [indexKey]: index }).catch(() => {});
    }
    const gotRev = await localStore.get({ [clearRevKey]: null }).catch(() => ({} as Record<string, unknown>));
    const nextState = buildNextClearState(gotRev && gotRev[clearRevKey], videoId, Date.now());
    await localStore.set({ [clearRevKey]: nextState }).catch(() => {});
  };
  if (typeof enqueueAiLedgerTx === "function") await enqueueAiLedgerTx(runClear);
  else await runClear();
  return { clearedVideos, clearedResponses, videoId };
}

export function senderPageUrls(sender: chrome.runtime.MessageSender | null | undefined): string[] {
  return [
    sender && sender.tab && sender.tab.url,
    sender && sender.url
  ].filter((value): value is string => typeof value === "string" && !!value);
}

export function isYoutubeSender(sender: chrome.runtime.MessageSender | null | undefined): boolean {
  return senderPageUrls(sender).some(isYoutubePageUrl);
}

export function cleanTargetLang(value: unknown): string {
  return typeof value === "string" && (TARGET_LANGS as readonly string[]).includes(value) ? value : "";
}

export function cleanSourceLang(value: unknown): string {
  const lang = typeof value === "string" ? value.trim() : "";
  return /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8}){0,2}$/.test(lang)
    ? lang.slice(0, 24) : "";
}

export function cleanText(value: unknown): string {
  if (typeof value !== "string") return "";
  const text = value.trim();
  return text && text.length <= MAX_TRANSLATE_CHARS ? text : "";
}

export function cleanContext(value: unknown, limit: number): PromptContextEntry[] | null {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > limit) return null;
  const out: PromptContextEntry[] = [];
  for (const raw of value) {
    const entry = raw as Record<string, unknown> | null | undefined;
    const text = cleanText(entry && entry.text);
    if (!text) return null;
    out.push({
      id: entry && entry.id != null ? String(entry.id).slice(0, 24) : "",
      text
    });
  }
  return out;
}

const MAX_BATCH_TOTAL_CHARS = 64000;

export function cleanBatchItems(value: unknown): CleanBatchItem[] | null {
  if (!Array.isArray(value) || !value.length || value.length > MAX_BATCH_ITEMS) return null;
  const seen = new Set<string>();
  const out: CleanBatchItem[] = [];
  let totalChars = 0;
  for (const raw of value) {
    const entry = raw as Record<string, unknown> | null | undefined;
    const id = String(entry && entry.id);
    const cueId = String(entry && entry.cueId);
    const text = cleanText(entry && entry.text);
    const startMs = parseFiniteNumber(entry && entry.startMs);
    const endMs = parseFiniteNumber(entry && entry.endMs);
    totalChars += text.length;
    if (!/^\d{1,8}$/.test(id) || !/^\d{1,8}$/.test(cueId) || seen.has(id) || !text ||
        totalChars > MAX_BATCH_TOTAL_CHARS ||
        !Number.isFinite(startMs) || !Number.isFinite(endMs) ||
        startMs < 0 || endMs < startMs || endMs > 7 * 24 * 60 * 60 * 1000) return null;
    seen.add(id);
    const pauseMs = parseFiniteNumber(entry && entry.pauseAfterMs);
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

export function acquireAiSlot(
  sender: chrome.runtime.MessageSender | null | undefined,
  urgent: boolean,
  maxConcurrency: unknown
): () => void {
  const key = sender && sender.tab && Number.isInteger(sender.tab.id)
    ? `tab:${sender.tab.id}` : "extension";
  const state = aiActiveByTab.get(key) || { active: 0 };
  const maxActive = normalizeAiMaxConcurrency(maxConcurrency, 4);
  const status = aiConcurrencyStatus(state.active, maxActive, !!urgent);
  if (!status.allowed) {
    const err = new Error("AI local concurrency guard busy") as AiExtendedError;
    err.rateLimited = true;
    err.retryAfterMs = status.retryAfterMs;
    err.limitReason = status.reason;
    throw err;
  }
  state.active++;
  aiActiveByTab.set(key, state);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    state.active = Math.max(0, state.active - 1);
    if (!state.active) aiActiveByTab.delete(key);
  };
}

export function persistAiStatus(kind: string, errorCode: string): void {
  if (!sessionStore) return;
  sessionStore.set({
    ytdsAiStatus: kind ? {
      kind,
      message: "",
      errorCode: String(errorCode || "").slice(0, 64),
      ts: Date.now()
    } : null
  }).catch(() => {});
}

export function parseRetryAfterMs(res: Response | null | undefined, maxMs: number): number {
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

export function retryDelayMs(res: Response | null | undefined, attempt: number): number {
  const retryAfterMs = parseRetryAfterMs(res, AI_RETRY_AFTER_ATTEMPT_MAX_MS);
  if (retryAfterMs > 0) return retryAfterMs;
  return Math.min(AI_RETRY_BACKOFF_MAX_MS, AI_RETRY_BACKOFF_BASE_MS * Math.pow(2, attempt)) +
    Math.round(Math.random() * AI_RETRY_JITTER_MS);
}

if (chrome.permissions && chrome.permissions.onAdded &&
    typeof chrome.permissions.onAdded.addListener === "function") {
  chrome.permissions.onAdded.addListener(async (granted) => {
    if (!granted || !Array.isArray(granted.origins) || !granted.origins.length) return;
    try {
      const stored = await chrome.storage.sync.get({ aiExtraBodyRevision: 0 });
      const prevRev = parseFiniteNumber(stored.aiExtraBodyRevision);
      await chrome.storage.sync.set({
        aiExtraBodyRevision: (Number.isFinite(prevRev) ? Math.max(0, Math.floor(prevRev)) : 0) + 1
      });
    } catch (_e) { /* the next manual change retries */ }
  });
}
