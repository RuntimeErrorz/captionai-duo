// Content runtime state, settings, player lookup, and cue sanitization.
import {
  AI_CACHE_CLEAR_REVISION_KEY,
  DEFAULTS,
  FONT_STACKS,
  inferAiProviderType,
  isSameLanguage,
  normalizeAiContextCount,
  normalizeAiMaxConcurrency,
  normalizeAiPrefetchBatches,
  normalizeAiProviderType,
  normalizeAiRateLimitRpm,
  normalizeAiRequestItems,
  normalizeTargetLang,
  parseFiniteNumber
} from "../shared/core.ts";
import { AI_CHANNEL_GLOSSARY_REVISION_KEY } from "../shared/context-metadata.ts";
import { isVisibleElementBox, resolveFullscreenState } from "../shared/display.ts";
import type { CueItem, CuePart, ExtensionSettings } from "../shared/types.ts";
import { videoIdFromUrl } from "../shared/youtube-url.ts";
import { manualTranslationSelected, sendConfig } from "./bridge.ts";
import { maybeScheduleAutoGlossaryDistill, refreshActiveChannelGlossary } from "./channel-glossary.ts";
import { cueTick, prefetchAiBatches, stopCueLoop } from "./cue-playback.ts";
import { scheduleCueRecovery, stopCueRecovery, syncCaptions } from "./cue-recovery.ts";
import { scheduleAiDisplayReflow } from "./display.ts";
import { contentHooks } from "./dom-hooks.ts";
import { applyStateToDom, detachLifecycleListeners, stopNavigationPoll } from "./lifecycle.ts";
import {
  applyPosition,
  clampPct,
  ensureOverlay,
  fontStack,
  hexToRgb,
  outlineStyle,
  removeOverlay,
  rgba,
  setOriginal,
  setTranslation,
  styleOverlay,
  updateEmptyState
} from "./overlay.ts";
import { stopPlayerToggle, syncPlayerToggle } from "./player-toggle.ts";
import { aiRequestBatch, buildSemanticCommitRegions } from "./semantic.ts";
import { cancelAiPrefetchRequests } from "./semantic-requests.ts";
import { captionSession, invalidateCaptionSession, resetCaptionSessionState } from "./session.ts";
import { loadAiTranslationLedger } from "./translation-ledger.ts";
import { notifyTranscriptDataChanged, stopTranscriptSidebar } from "./transcript-sidebar.ts";
import { stopWatchHost } from "./watch-host.ts";

export {
  DEFAULTS,
  FONT_STACKS,
  applyPosition,
  clampPct,
  ensureOverlay,
  fontStack,
  hexToRgb,
  outlineStyle,
  removeOverlay,
  rgba,
  setOriginal,
  setTranslation,
  styleOverlay,
  updateEmptyState
};

export function t(k: string, fb?: string, substitutions?: string | string[]): string {
  try {
    const message = chrome.i18n && chrome.i18n.getMessage(k, substitutions);
    if (message) return message;
  } catch (_e) { /* extension context may be invalidated after a reload */ }
  if (!Array.isArray(substitutions) || !substitutions.length || typeof fb !== "string") {
    return fb ?? "";
  }
  return fb.replace(/\$(\d+)/g, (match, index) => {
    const pos = Number(index) - 1;
    return pos >= 0 && pos < substitutions.length ? String(substitutions[pos]) : match;
  });
}

export const settings: ExtensionSettings = { ...DEFAULTS };

export interface UiDomState {
  settingsLoaded: boolean;
  extensionContextInvalidated: boolean;
  overlay: HTMLDivElement | null;
  panelEl: HTMLDivElement | null;
  origEl: HTMLDivElement | null;
  transEl: HTMLDivElement | null;
}

export const uiDom: UiDomState = {
  settingsLoaded: false,
  extensionContextInvalidated: false,
  overlay: null,
  panelEl: null,
  origEl: null,
  transEl: null
};

export const ZERO_DUR_FLOOR_MS = 1000;
export const MAX_CUE_COUNT = 50000;
export const MAX_CUE_TEXT_CHARS = 4000;
export const MAX_CUE_PARTS = 512;
export const MAX_CUE_TOTAL_CHARS = 4000000;
export const MAX_TRACK_TIME_MS = 7 * 24 * 60 * 60 * 1000;

export const SEMANTIC_CORE_ITEMS = 32;
export const AI_MAX_REQUEST_ITEMS = 320;
export const AI_MAX_CURRENT_CHARS = 18000;
export const SEMANTIC_COMMIT_GUARD_ITEMS = 16;
export const SEMANTIC_MIN_COMMIT_RUNWAY_ITEMS = 32;
export const AI_URGENT_TARGET_TAIL_ITEMS = 224;
export const AI_SEEK_BACKTRACK_ITEMS = 64;
export const AI_SEEK_LEFT_GUARD_ITEMS = 16;
export const AI_SEEK_SETTLE_MS = 140;
export const AI_MAX_PREFETCH_BATCHES = 12;
export const AI_CONTEXT_GROUPS = 20;
export const SEMANTIC_SOFT_PAUSE_MS = 900;
export const SEMANTIC_HARD_PAUSE_MS = 4000;
export const SEMANTIC_MIN_DISPLAY_UNIT_MS = 650;
export const AI_COLD_RETRY_DELAYS_MS = Object.freeze([400, 1200, 2500]);
export const AI_RATE_RETRY_LIMIT = 6;
export const INITIAL_CUE_RECOVERY_MS = 7000;

export function extensionContextAlive(): boolean {
  if (uiDom.extensionContextInvalidated) return false;
  try {
    return !!(chrome && chrome.runtime && chrome.runtime.id);
  } catch (_e) {
    return false;
  }
}

export function stopForInvalidatedExtensionContext(): void {
  if (uiDom.extensionContextInvalidated) return;
  uiDom.extensionContextInvalidated = true;
  settings.enabled = false;
  if (typeof stopCueLoop === "function") stopCueLoop();
  if (typeof stopCueRecovery === "function") stopCueRecovery();
  if (typeof stopNavigationPoll === "function") stopNavigationPoll();
  if (typeof detachLifecycleListeners === "function") detachLifecycleListeners();
  if (typeof resetCaptionSessionState === "function") {
    resetCaptionSessionState("extension-context-invalid", { cancelRemote: false });
  } else {
    invalidateCaptionSession("extension-context-invalid");
    captionSession.semanticRequestMeta.clear();
    captionSession.transInflight.clear();
    if (captionSession.semanticRequestHolds) captionSession.semanticRequestHolds.clear();
  }
  captionSession.sentGroups = null;
  document.documentElement.classList.remove("ytds-active");
  if (typeof stopPlayerToggle === "function") stopPlayerToggle();
  if (typeof stopTranscriptSidebar === "function") stopTranscriptSidebar();
  if (typeof stopWatchHost === "function") stopWatchHost();
  removeOverlay();
}

export function sendRuntimeMessage(
  message: Record<string, unknown>,
  callback?: (response: unknown, runtimeError: chrome.runtime.LastError | null) => void
): boolean {
  if (!extensionContextAlive()) {
    stopForInvalidatedExtensionContext();
    return false;
  }
  try {
    chrome.runtime.sendMessage(message, (response: unknown) => {
      let runtimeError: chrome.runtime.LastError | null = null;
      try { runtimeError = chrome.runtime.lastError || null; }
      catch (_e) { stopForInvalidatedExtensionContext(); return; }
      if (!extensionContextAlive()) {
        stopForInvalidatedExtensionContext();
        return;
      }
      if (callback) callback(response, runtimeError);
    });
    return true;
  } catch (_e) {
    stopForInvalidatedExtensionContext();
    return false;
  }
}

export function loadSettings(): Promise<void> {
  return new Promise((resolve) => {
    chrome.storage.sync.get(null, (raw) => {
      const got = (raw || {}) as Partial<ExtensionSettings>;
      Object.assign(settings, DEFAULTS, got);
      settings.targetLang = normalizeTargetLang(settings.targetLang);
      settings.aiProviderType = normalizeAiProviderType(
        settings.aiProviderType, inferAiProviderType(settings.aiBaseUrl)
      );
      settings.aiContextPast = normalizeAiContextCount(settings.aiContextPast, 1);
      settings.aiContextFuture = normalizeAiContextCount(settings.aiContextFuture, 1);
      settings.aiPrefetchBatches = normalizeAiPrefetchBatches(settings.aiPrefetchBatches);
      settings.aiRequestItems = normalizeAiRequestItems(settings.aiRequestItems, DEFAULTS.aiRequestItems);
      settings.aiRateLimitRpm = normalizeAiRateLimitRpm(settings.aiRateLimitRpm, 0);
      settings.aiMaxConcurrency = normalizeAiMaxConcurrency(settings.aiMaxConcurrency, 4);
      uiDom.settingsLoaded = true;
      resolve();
    });
  });
}

export const AI_RETRANSLATE_KEYS = new Set([
  "targetLang", "aiProviderType", "aiBaseUrl", "aiModel", "aiExtraBodyRevision",
  "aiContextPast", "aiContextFuture"
]);
export const LIVE_STYLE_KEYS = new Set([
  "order", "rowGap", "position", "posMode", "posXpct", "posYpct",
  "showOriginal", "origFont", "origSize", "origFullscreenSize", "origColor", "origBg",
  "origBgOpacity", "origStroke", "origStrokeOpacity", "origStrokeWidth",
  "showTranslation", "transFont", "transSize", "transFullscreenSize", "transColor", "transBg",
  "transBgOpacity", "transStroke", "transStrokeOpacity", "transStrokeWidth"
]);
export const AI_REFLOW_KEYS = new Set([
  "showOriginal", "showTranslation",
  "origFont", "origSize", "origFullscreenSize",
  "transFont", "transSize", "transFullscreenSize"
]);

export function restartAiTranslationSession(
  reason?: string,
  options?: { discardLedger?: boolean; cancelRemote?: boolean }
): void {
  resetCaptionSessionState(reason, options);
  if (captionSession.sentGroups && captionSession.sentGroups.length) {
    if (typeof buildSemanticCommitRegions === "function") buildSemanticCommitRegions();
    if (typeof loadAiTranslationLedger === "function" &&
        !(typeof manualTranslationSelected === "function" && manualTranslationSelected()) &&
        !isSameLanguage(captionSession.cueSourceLang, settings.targetLang)) {
      loadAiTranslationLedger();
    }
  }
  if (captionSession.cueTimer) setTranslation("", "");
  if (captionSession.cueList && typeof cueTick === "function") cueTick();
}

function clearRevisionAppliesToVideo(
  nextRaw: unknown,
  prevRaw: unknown,
  activeVideo: string
): boolean {
  const next = nextRaw && typeof nextRaw === "object" ? (nextRaw as Record<string, unknown>) : null;
  const prev = prevRaw && typeof prevRaw === "object" ? (prevRaw as Record<string, unknown>) : null;
  const nextRev = Math.max(0, parseFiniteNumber(next && next.rev) || 0);
  const prevRev = Math.max(0, parseFiniteNumber(prev && prev.rev) || 0);
  if (nextRev <= prevRev) return false;
  if (next && (next.allRev !== undefined || (next.byVideo && typeof next.byVideo === "object"))) {
    const nextAll = Math.max(0, parseFiniteNumber(next.allRev) || 0);
    const prevAll = Math.max(0, parseFiniteNumber(prev && prev.allRev) || 0);
    if (nextAll > prevAll) return true;
    if (!activeVideo) return false;
    const nextVid = next.byVideo && typeof next.byVideo === "object"
      ? Math.max(0, parseFiniteNumber((next.byVideo as Record<string, unknown>)[activeVideo]) || 0) : 0;
    const prevVid = prev && prev.byVideo && typeof prev.byVideo === "object"
      ? Math.max(0, parseFiniteNumber((prev.byVideo as Record<string, unknown>)[activeVideo]) || 0) : 0;
    return nextVid > prevVid;
  }
  const targetVideo = String((next && next.videoId) || "");
  return !targetVideo || (!!activeVideo && targetVideo === activeVideo);
}

function handleStorageChange(
  changes: Record<string, chrome.storage.StorageChange>,
  area: string
): void {
  if (!extensionContextAlive()) return;
  if (area === "local") {
    const change = changes && changes[AI_CACHE_CLEAR_REVISION_KEY];
    const activeVideo = String(captionSession.cueVideoId || captionSession.currentVideoId || "");
    if (change && settings.enabled &&
        clearRevisionAppliesToVideo(change.newValue, change.oldValue, activeVideo)) {
      restartAiTranslationSession("cache-cleared", { discardLedger: true });
    }
    const glossaryChange = changes && changes[AI_CHANNEL_GLOSSARY_REVISION_KEY];
    if (glossaryChange && typeof refreshActiveChannelGlossary === "function") {
      const gNext = glossaryChange.newValue as { rev?: unknown; channelId?: unknown; source?: unknown } | null | undefined;
      const gPrev = glossaryChange.oldValue as { rev?: unknown } | null | undefined;
      const nextGRev = Math.max(0, Number(gNext && gNext.rev) || 0);
      const prevGRev = Math.max(0, Number(gPrev && gPrev.rev) || 0);
      if (nextGRev > prevGRev) {
        const changedChannel = String((gNext && gNext.channelId) || "");
        const activeChannel = String((captionSession.videoMetadata && captionSession.videoMetadata.channelId) || "");
        const source = String((gNext && gNext.source) || "");
        const keepCurrentCache = source === "auto-distill" || source === "sidebar-manual" ||
          source === "config-import" || source === "reset";
        if (!changedChannel || (activeChannel && changedChannel === activeChannel)) {
          void refreshActiveChannelGlossary(
            activeChannel || undefined,
            source || "updated",
            { allowRestart: !keepCurrentCache }
          );
        }
      }
    }
    return;
  }
  if (area !== "sync") return;
  let needRetranslate = false;
  let needDisplayReflow = false;
  let enabledChanged = false;
  let prefetchChanged = false;
  let lookaheadShrank = false;
  const settingsRecord = settings as unknown as Record<string, unknown>;
  const defaultsRecord = DEFAULTS as unknown as Record<string, unknown>;
  for (const k of Object.keys(changes)) {
    if (k in settingsRecord) {
      const oldV = settingsRecord[k];
      settingsRecord[k] = changes[k].newValue === undefined ? defaultsRecord[k] : changes[k].newValue;
      if (k === "enabled" && oldV !== settingsRecord[k]) enabledChanged = true;
      if (k === "targetLang") settings.targetLang = normalizeTargetLang(settings.targetLang);
      if (k === "aiProviderType") {
        settings.aiProviderType = normalizeAiProviderType(
          settings.aiProviderType, inferAiProviderType(settings.aiBaseUrl)
        );
      }
      if (k === "aiContextPast") {
        settings.aiContextPast = normalizeAiContextCount(settings.aiContextPast, 1);
      }
      if (k === "aiContextFuture") {
        settings.aiContextFuture = normalizeAiContextCount(settings.aiContextFuture, 1);
      }
      if (k === "aiPrefetchBatches") {
        settings.aiPrefetchBatches = normalizeAiPrefetchBatches(settings.aiPrefetchBatches);
        prefetchChanged = prefetchChanged || oldV !== settings.aiPrefetchBatches;
        lookaheadShrank = settings.aiPrefetchBatches < Number(oldV);
      }
      if (k === "aiRequestItems") {
        settings.aiRequestItems = normalizeAiRequestItems(settings.aiRequestItems, DEFAULTS.aiRequestItems);
        prefetchChanged = prefetchChanged || oldV !== settings.aiRequestItems;
      }
      if (k === "aiRateLimitRpm") {
        settings.aiRateLimitRpm = normalizeAiRateLimitRpm(settings.aiRateLimitRpm, 0);
        prefetchChanged = prefetchChanged || oldV !== settings.aiRateLimitRpm;
      }
      if (k === "aiMaxConcurrency") {
        settings.aiMaxConcurrency = normalizeAiMaxConcurrency(settings.aiMaxConcurrency, 4);
        prefetchChanged = prefetchChanged || oldV !== settings.aiMaxConcurrency;
      }
      if (AI_RETRANSLATE_KEYS.has(k) && oldV !== settingsRecord[k]) {
        needRetranslate = true;
      }
      if (AI_REFLOW_KEYS.has(k) && oldV !== settingsRecord[k]) {
        needDisplayReflow = true;
      }
    }
  }
  const autoGlossaryChanged = Object.prototype.hasOwnProperty.call(changes, "autoGlossaryEnabled");
  if ((settings.enabled || enabledChanged) && typeof applyStateToDom === "function") {
    applyStateToDom(false);
  }
  if (typeof syncPlayerToggle === "function") syncPlayerToggle();
  if (uiDom.overlay) styleOverlay();
  if (Object.prototype.hasOwnProperty.call(changes, "order") &&
      typeof notifyTranscriptDataChanged === "function") {
    notifyTranscriptDataChanged(true);
  }
  if (needDisplayReflow && typeof scheduleAiDisplayReflow === "function") scheduleAiDisplayReflow(true);
  if (enabledChanged && typeof syncCaptions === "function") syncCaptions();
  if (needRetranslate && settings.enabled) {
    restartAiTranslationSession("settings-change");
  } else if (prefetchChanged) {
    if (lookaheadShrank && typeof cancelAiPrefetchRequests === "function") cancelAiPrefetchRequests();
    if (settings.enabled && captionSession.activeGroupIdx >= 0) {
      if (typeof aiRequestBatch === "function") aiRequestBatch(captionSession.activeGroupIdx, true, true);
      if (typeof prefetchAiBatches === "function") prefetchAiBatches(captionSession.activeGroupIdx, false);
    }
  }
  if (!needRetranslate && settings.enabled && settings.autoGlossaryEnabled === true &&
      (autoGlossaryChanged || enabledChanged) &&
      typeof maybeScheduleAutoGlossaryDistill === "function") {
    maybeScheduleAutoGlossaryDistill();
  }
  if (enabledChanged && settings.enabled && captionSession.currentVideoId && !captionSession.cueList) {
    if (typeof sendConfig === "function") sendConfig("enabled");
    if (typeof scheduleCueRecovery === "function") scheduleCueRecovery(INITIAL_CUE_RECOVERY_MS);
  }
}

if (!(typeof window === "object" && window &&
    (window as Window & { __ytdsContentLoaded?: boolean }).__ytdsContentLoaded) &&
    typeof chrome !== "undefined" && chrome && chrome.storage && chrome.storage.onChanged) {
  chrome.storage.onChanged.addListener(handleStorageChange);
}

export function videoIdFromLocation(): string {
  return typeof location === "object" && location ? videoIdFromUrl(location.href) : "";
}

export function nextConfigNonce(): number {
  try {
    const value = new Uint32Array(1);
    crypto.getRandomValues(value);
    if (value[0]) return value[0];
  } catch (_e) { /* very old/locked-down runtime */ }
  captionSession.nonceFallback = (captionSession.nonceFallback + 1) >>> 0;
  return captionSession.nonceFallback || 1;
}

export function getPlayer(): Element | null {
  if (contentHooks.getPlayer) return contentHooks.getPlayer();
  const isShorts = typeof location === "object" && location &&
    /^\/shorts\//.test(String(location.pathname || ""));
  if (isShorts) {
    const shortsPlayer = document.querySelector("#shorts-player") ||
      document.querySelector("ytd-reel-video-renderer[is-active] .html5-video-player");
    if (shortsPlayer) return shortsPlayer;
  }
  const moviePlayer = document.querySelector("#movie_player");
  if (moviePlayer && isVisibleElementBox(moviePlayer)) return moviePlayer;
  if (typeof document.querySelectorAll === "function") {
    for (const candidate of document.querySelectorAll(".html5-video-player")) {
      if (isVisibleElementBox(candidate)) return candidate;
    }
  }
  return moviePlayer || document.querySelector(".html5-video-player");
}

export function isPlayerFullscreen(): boolean {
  if (contentHooks.isPlayerFullscreen) return contentHooks.isPlayerFullscreen();
  const hasFullscreen = "fullscreenElement" in document;
  const player = hasFullscreen ? null : getPlayer();
  return resolveFullscreenState(
    hasFullscreen,
    document.fullscreenElement,
    !!(player && player.classList.contains("ytp-fullscreen"))
  );
}

export function getVideo(): HTMLVideoElement | null {
  if (contentHooks.getVideo) return contentHooks.getVideo();
  const p = getPlayer();
  return ((p && p.querySelector("video")) ||
          document.querySelector("video.html5-main-video") ||
          document.querySelector("video")) as HTMLVideoElement | null;
}

export function sanitizeCueList(value: unknown): CueItem[] | null {
  if (!Array.isArray(value) || value.length > MAX_CUE_COUNT) return null;
  let totalChars = 0;
  const out: CueItem[] = [];
  for (const raw of value as Array<Record<string, unknown> | null | undefined>) {
    const start = parseFiniteNumber(raw && raw.start);
    const dur = parseFiniteNumber(raw && raw.dur);
    const text = typeof (raw && raw.text) === "string" ? (raw!.text as string).trim() : "";
    if (!Number.isFinite(start) || start < 0 || start > MAX_TRACK_TIME_MS ||
        !Number.isFinite(dur) || dur < 0 || dur > 60 * 60 * 1000 ||
        !text || text.length > MAX_CUE_TEXT_CHARS) continue;
    totalChars += text.length;
    if (totalChars > MAX_CUE_TOTAL_CHARS) return null;
    const cue: CueItem = { start, dur, text };
    const rawParts = raw && Array.isArray(raw.parts) ? raw.parts : null;
    if (rawParts && rawParts.length <= MAX_CUE_PARTS) {
      const parts: CuePart[] = [];
      for (const rawPart of rawParts as Array<Record<string, unknown> | null | undefined>) {
        const partText = typeof (rawPart && rawPart.text) === "string"
          ? (rawPart!.text as string).replace(/\s+/g, " ").trim().slice(0, MAX_CUE_TEXT_CHARS) : "";
        if (!partText) continue;
        totalChars += partText.length;
        if (totalChars > MAX_CUE_TOTAL_CHARS) return null;
        const offsetMs = parseFiniteNumber(rawPart && rawPart.offsetMs);
        const part: CuePart = {
          text: partText,
          offsetMs: Number.isFinite(offsetMs) && offsetMs >= 0 && offsetMs <= dur ? offsetMs : 0
        };
        if (!(Number.isFinite(offsetMs) && offsetMs >= 0 && offsetMs <= dur)) {
          delete (part as Partial<CuePart>).offsetMs;
        }
        const durationMs = parseFiniteNumber(rawPart && rawPart.durationMs);
        if (Number.isFinite(durationMs) && durationMs >= 0 &&
            durationMs <= Math.max(dur, 60 * 60 * 1000)) {
          part.durationMs = durationMs;
        }
        parts.push(part);
      }
      if (parts.length) cue.parts = parts;
    }
    const lastOff = parseFiniteNumber(raw && raw.lastOff);
    if (Number.isFinite(lastOff)) cue.lastOff = Math.max(start, Math.min(MAX_TRACK_TIME_MS, lastOff));
    out.push(cue);
  }
  return out.length ? out : null;
}
