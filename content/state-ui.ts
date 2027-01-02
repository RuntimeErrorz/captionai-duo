// Content runtime state, settings, overlay and caption recovery.
import {
  AI_CACHE_CLEAR_REVISION_KEY,
  DEFAULTS,
  FONT_STACKS,
  isSameLanguage,
  normalizeAiContextCount,
  normalizeAiMaxConcurrency,
  normalizeAiPrefetchBatches,
  normalizeAiRateLimitRpm,
  normalizeAiRequestItems,
  normalizeTargetLang
} from "../shared/core.ts";
import { AI_CHANNEL_GLOSSARY_REVISION_KEY } from "../shared/context-metadata.ts";
import { resolveFullscreenState } from "../shared/display.ts";
import type { CueItem, CuePart, ExtensionSettings } from "../shared/types.ts";
import { videoIdFromUrl } from "../shared/youtube-url.ts";
import { manualTranslationSelected, sendConfig } from "./bridge.ts";
import { maybeScheduleAutoGlossaryDistill, refreshActiveChannelGlossary } from "./channel-glossary.ts";
import { cueTick, prefetchAiBatches, stopCueLoop } from "./cue-playback.ts";
import { scheduleCueRecovery, stopCueRecovery, syncCaptions } from "./cue-recovery.ts";
import { emitDebug } from "./diagnostics.ts";
import { observeSemanticLayout, scheduleAiDisplayReflow } from "./display.ts";
import { contentHooks } from "./dom-hooks.ts";
import { applyStateToDom, detachLifecycleListeners, stopNavigationPoll } from "./lifecycle.ts";
import { stopPlayerToggle, syncPlayerToggle } from "./player-toggle.ts";
import { aiRequestBatch, buildSemanticCommitRegions } from "./semantic.ts";
import { cancelAiPrefetchRequests } from "./semantic-requests.ts";
import { captionSession, invalidateCaptionSession, resetCaptionSessionState } from "./session.ts";
import { loadAiTranslationLedger } from "./translation-ledger.ts";
import { notifyTranscriptDataChanged, stopTranscriptSidebar } from "./transcript-sidebar.ts";

// ---- i18n ----------------------------------------------------------------
// Safe wrapper around chrome.i18n.getMessage: returns the localized string,
// or the supplied fallback if i18n is unavailable / the key is missing, so
// nothing breaks if a message is absent.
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

// ---- shared settings model (MUST match popup DEFAULTS) -------------------
export { DEFAULTS, FONT_STACKS };

export function fontStack(key: string): string {
  return FONT_STACKS[key] || FONT_STACKS.system;
}

// ---- color helpers (tolerant of #rgb / #rrggbb) --------------------------
export function hexToRgb(hex: unknown): { r: number; g: number; b: number } {
  let h = String(hex || "").trim().replace(/^#/, "");
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  if (h.length !== 6 || /[^0-9a-fA-F]/.test(h)) return { r: 0, g: 0, b: 0 };
  return {
    r: parseInt(h.slice(0, 2), 16),
    g: parseInt(h.slice(2, 4), 16),
    b: parseInt(h.slice(4, 6), 16)
  };
}

export function strictFiniteNumber(v: unknown): number {
  if (v == null || typeof v === "boolean") return NaN;
  if (typeof v === "string" && v.trim() === "") return NaN;
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}

export function rgba(hex: unknown, alpha: unknown): string {
  const { r, g, b } = hexToRgb(hex);
  let a = strictFiniteNumber(alpha);
  if (!Number.isFinite(a)) a = 1;
  a = Math.max(0, Math.min(1, a));
  return `rgba(${r},${g},${b},${a})`;
}

// Native Chromium text stroke gives predictable independent opacity/width.
// Opacity 0 or width 0 means genuinely OFF (no hidden fallback shadow).
export function outlineStyle(strokeHex: unknown, strokeOpacity: unknown, strokeWidth: unknown): string {
  const a = strictFiniteNumber(strokeOpacity);
  const w = strictFiniteNumber(strokeWidth);
  if (!Number.isFinite(a) || a <= 0 || !Number.isFinite(w) || w <= 0) return "0px transparent";
  return `${Math.max(0, Math.min(8, w))}px ${rgba(strokeHex, a)}`;
}

export function clampPct(v: unknown): number {
  let n = strictFiniteNumber(v);
  if (!Number.isFinite(n)) n = 50;
  return Math.max(2, Math.min(98, n));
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

// drag bookkeeping (listeners live on panelEl, so they die with overlay)
let dragging = false;
let dragPointerId: number | null = null;
let dragTargetEl: HTMLElement | null = null;
let dragMoved = false;       // true once the pointer actually moved past threshold
let dragGrabDy = 0;
let dragStartY = 0;
let dragSaveTimer: ReturnType<typeof setTimeout> | null = null;
let dragSuppressClickUntil = 0;
const DRAG_THRESHOLD = 3;    // px the pointer must move before it counts as a drag

export const ZERO_DUR_FLOOR_MS = 1000; // min visible window for a trailing zero-dur cue
export const MAX_CUE_COUNT = 50000;
export const MAX_CUE_TEXT_CHARS = 4000;
export const MAX_CUE_PARTS = 512;
export const MAX_CUE_TOTAL_CHARS = 4000000;
export const MAX_TRACK_TIME_MS = 7 * 24 * 60 * 60 * 1000;

export const SEMANTIC_CORE_ITEMS = 32; // UI/prefetch scope only; never a semantic boundary
export const AI_MAX_REQUEST_ITEMS = 320; // every lane's cap; equals aiRequestItemsLimit()
export const AI_MAX_CURRENT_CHARS = 18000; // bound source payload independently of item count
export const SEMANTIC_COMMIT_GUARD_ITEMS = 16; // always-carried trailing safety area
export const SEMANTIC_MIN_COMMIT_RUNWAY_ITEMS = 32; // minimum unresolved context after a committed prefix
// Fixed counts, not seconds of speech: simulated over 1.5-4.5 words/s, a
// runway of 60/90/150 s and a backtrack of 25-40 s changed stalls by under 1%,
// so the simpler fixed values stay.
// Swept 96-288 in simulation with no measurable effect; it is the cap minus
// the seek lead-in and twice the guard (320 - 64 - 2 x 16).
export const AI_URGENT_TARGET_TAIL_ITEMS = 224; // reach past the visible target
export const AI_SEEK_BACKTRACK_ITEMS = 64; // read-only lead-in, divided by playback speed
export const AI_SEEK_LEFT_GUARD_ITEMS = 16; // never commit units touching a seek edge
export const AI_SEEK_SETTLE_MS = 140; // wait for seeked or a short idle before requesting
export const AI_MAX_PREFETCH_BATCHES = 12;
export const AI_CONTEXT_GROUPS = 20; // surrounding original cues, never lexical tokens
export const SEMANTIC_SOFT_PAUSE_MS = 900; // timing hint only; the model may cross it
export const SEMANTIC_HARD_PAUSE_MS = 4000; // true discontinuity; semantic units may not cross
export const SEMANTIC_MIN_DISPLAY_UNIT_MS = 650; // co-display imperceptibly short units from one raw cue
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

// ---- settings ------------------------------------------------------------
export function loadSettings(): Promise<void> {
  return new Promise((resolve) => {
    chrome.storage.sync.get(null, (raw) => {
      const got = (raw || {}) as Partial<ExtensionSettings>;
      Object.assign(settings, DEFAULTS, got);
      settings.targetLang = normalizeTargetLang(settings.targetLang);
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

// Language, provider/model, or context changes invalidate cached translations
// while reusing the loaded YouTube cue timeline.
export const AI_RETRANSLATE_KEYS = new Set([
  "targetLang", "aiBaseUrl", "aiModel", "aiExtraBodyRevision",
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

function handleStorageChange(
  changes: Record<string, chrome.storage.StorageChange>,
  area: string
): void {
  if (!extensionContextAlive()) return;
  if (area === "local") {
    const change = changes && changes[AI_CACHE_CLEAR_REVISION_KEY];
    const next = change && change.newValue as { rev?: unknown; videoId?: unknown } | null | undefined;
    const prev = change && change.oldValue as { rev?: unknown } | null | undefined;
    const nextRev = Math.max(0, Number(next && next.rev) || 0);
    const prevRev = Math.max(0, Number(prev && prev.rev) || 0);
    if (nextRev > prevRev && settings.enabled) {
      const targetVideo = String((next && next.videoId) || "");
      const activeVideo = String(captionSession.cueVideoId || captionSession.currentVideoId || "");
      if (!targetVideo || (activeVideo && targetVideo === activeVideo)) {
        restartAiTranslationSession("cache-cleared", { discardLedger: true });
      }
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
        const keepCurrentCache = source === "auto-distill" || source === "sidebar-manual";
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
  // Scheduling settings never invalidate in-flight work: its translations stay
  // correct. Only a shorter lookahead reach makes speculative requests surplus.
  let prefetchChanged = false;
  let lookaheadShrank = false;
  const settingsRecord = settings as unknown as Record<string, unknown>;
  const defaultsRecord = DEFAULTS as unknown as Record<string, unknown>;
  for (const k of Object.keys(changes)) {
    if (k in settingsRecord) {
      const oldV = settingsRecord[k];
      settingsRecord[k] = changes[k].newValue === undefined ? defaultsRecord[k] : changes[k].newValue;
      if (k === "targetLang") settings.targetLang = normalizeTargetLang(settings.targetLang);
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
  const enabledChanged = Object.prototype.hasOwnProperty.call(changes, "enabled");
  const autoGlossaryChanged = Object.prototype.hasOwnProperty.call(changes, "autoGlossaryEnabled");
  if ((settings.enabled || enabledChanged) && typeof applyStateToDom === "function") {
    applyStateToDom(false);
  }
  if (typeof syncPlayerToggle === "function") syncPlayerToggle();
  if (uiDom.overlay) styleOverlay();   // position/fonts/colors/bg/stroke/sizes apply live
  if (Object.prototype.hasOwnProperty.call(changes, "order") &&
      typeof notifyTranscriptDataChanged === "function") {
    notifyTranscriptDataChanged(true);
  }
  if (needDisplayReflow && typeof scheduleAiDisplayReflow === "function") scheduleAiDisplayReflow(true);
  if (enabledChanged && typeof syncCaptions === "function") syncCaptions();   // master switch flipped from popup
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
  if (enabledChanged && settings.enabled && !captionSession.cueList) {
    if (typeof sendConfig === "function") sendConfig("enabled");
    if (typeof scheduleCueRecovery === "function") scheduleCueRecovery(INITIAL_CUE_RECOVERY_MS);
  }
}

if (!(typeof window === "object" && window &&
    (window as Window & { __ytdsContentLoaded?: boolean }).__ytdsContentLoaded) &&
    typeof chrome !== "undefined" && chrome && chrome.storage && chrome.storage.onChanged) {
  chrome.storage.onChanged.addListener(handleStorageChange);
}

// ---- generic helpers -----------------------------------------------------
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

export function isVisiblePlayerElement(el: Element | null): boolean {
  if (!el || el.isConnected === false) return false;
  if (typeof el.closest === "function" && el.closest("[hidden]")) return false;
  if (typeof el.getBoundingClientRect === "function") {
    const rect = el.getBoundingClientRect();
    if (rect && rect.width === 0 && rect.height === 0) return false;
  }
  return true;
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
  if (moviePlayer && isVisiblePlayerElement(moviePlayer)) return moviePlayer;
  if (typeof document.querySelectorAll === "function") {
    for (const candidate of document.querySelectorAll(".html5-video-player")) {
      if (isVisiblePlayerElement(candidate)) return candidate;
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

// ---- overlay -------------------------------------------------------------
export function ensureOverlay(): HTMLElement | null {
  if (contentHooks.ensureOverlay) return contentHooks.ensureOverlay();
  const player = getPlayer();
  if (!player) return null;
  if (uiDom.overlay && uiDom.overlay.isConnected && uiDom.overlay.parentNode === player) return uiDom.overlay;
  if (uiDom.overlay && uiDom.overlay.isConnected) {
    player.appendChild(uiDom.overlay);
    styleOverlay();
    if (typeof observeSemanticLayout === "function") observeSemanticLayout();
    return uiDom.overlay;
  }

  dragging = false;
  dragPointerId = null;
  dragTargetEl = null;
  uiDom.overlay = document.createElement("div");
  uiDom.overlay.id = "ytds-overlay";
  uiDom.panelEl = document.createElement("div");
  uiDom.panelEl.className = "ytds-panel";
  uiDom.transEl = document.createElement("div");
  uiDom.transEl.className = "ytds-line ytds-trans";
  uiDom.origEl = document.createElement("div");
  uiDom.origEl.className = "ytds-line ytds-orig";

  uiDom.panelEl.appendChild(uiDom.transEl);
  uiDom.panelEl.appendChild(uiDom.origEl);
  attachDragListeners(uiDom.panelEl);
  uiDom.overlay.appendChild(uiDom.panelEl);
  player.appendChild(uiDom.overlay);
  styleOverlay();
  if (typeof observeSemanticLayout === "function") observeSemanticLayout();
  return uiDom.overlay;
}

function attachDragListeners(el: HTMLElement): void {
  el.addEventListener("pointerdown", onHandlePointerDown);
  el.addEventListener("pointermove", onHandlePointerMove);
  el.addEventListener("pointerup", onHandlePointerUp);
  el.addEventListener("pointercancel", onHandlePointerUp);
  el.addEventListener("lostpointercapture", onHandlePointerUp);
  el.addEventListener("click", onDragClick);
  el.addEventListener("dblclick", onHandleDblClick);
}

function onDragClick(e: Event): void {
  if (Date.now() <= dragSuppressClickUntil) {
    dragSuppressClickUntil = 0;
    e.preventDefault();
    e.stopPropagation();
  }
}

function onHandlePointerDown(e: PointerEvent): void {
  if (e.button !== 0 || dragging) return;
  const player = getPlayer();
  if (!player) return;
  dragging = true;
  dragPointerId = e.pointerId;
  dragTargetEl = (e.currentTarget as HTMLElement | null) || uiDom.panelEl;
  dragMoved = false;              // no real movement yet — a bare click won't persist
  dragSuppressClickUntil = 0;
  dragStartY = e.clientY;
  // Record only the vertical grab offset; horizontal position stays centered.
  if (uiDom.overlay) {
    const orect = uiDom.overlay.getBoundingClientRect();
    dragGrabDy = e.clientY - (orect.top + orect.height / 2);
  } else {
    dragGrabDy = 0;
  }
  if (uiDom.overlay) uiDom.overlay.classList.add("ytds-dragging");
  try { if (dragTargetEl) dragTargetEl.setPointerCapture(e.pointerId); } catch (_e) { /* ignore */ }
  e.preventDefault();
  e.stopPropagation();
}

function onHandlePointerMove(e: PointerEvent): void {
  if (!dragging || (dragPointerId != null && e.pointerId !== dragPointerId)) return;
  const player = getPlayer();
  if (!player) return;
  // Vertical-axis lock: ignore horizontal movement; require threshold to drag.
  if (!dragMoved) {
    if (Math.abs(e.clientY - dragStartY) < DRAG_THRESHOLD) return;
    dragMoved = true;
  }
  const rect = player.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const cy = e.clientY - dragGrabDy;
  const centerPct = ((cy - rect.top) / rect.height) * 100;
  const halfHeight = uiDom.overlay ? uiDom.overlay.getBoundingClientRect().height / 2 : 0;
  const anchor = customPositionAnchor(centerPct);
  const anchoredY = anchor === "top" ? cy - halfHeight
    : anchor === "bottom" ? cy + halfHeight : cy;
  const ypct = clampPct(((anchoredY - rect.top) / rect.height) * 100);
  settings.posMode = "custom";
  settings.posXpct = 50;
  settings.posYpct = ypct;
  applyPosition();                // smooth live feedback; no storage write
  e.preventDefault();
}

function onHandlePointerUp(e: PointerEvent): void {
  if (!dragging || (dragPointerId != null && e.pointerId !== dragPointerId)) return;
  const target = dragTargetEl || uiDom.panelEl;
  dragging = false;
  dragPointerId = null;
  dragTargetEl = null;
  if (uiDom.overlay) uiDom.overlay.classList.remove("ytds-dragging");
  try { if (target) target.releasePointerCapture(e.pointerId); } catch (_e) { /* ignore */ }
  // Persist only after a real drag; bare clicks must not enter custom mode.
  if (!dragMoved) return;
  dragSuppressClickUntil = Date.now() + 250;
  if (dragSaveTimer) clearTimeout(dragSaveTimer);
  dragSaveTimer = setTimeout(() => {
    dragSaveTimer = null;
    try {
      if (!extensionContextAlive()) { stopForInvalidatedExtensionContext(); return; }
      chrome.storage.sync.set({ posMode: "custom", posXpct: 50, posYpct: settings.posYpct });
    } catch (_e) { stopForInvalidatedExtensionContext(); }
  }, 60);
}

function onHandleDblClick(e: Event): void {
  e.preventDefault();
  e.stopPropagation();
  if (dragSaveTimer) { clearTimeout(dragSaveTimer); dragSaveTimer = null; }
  dragging = false;
  dragPointerId = null;
  dragTargetEl = null;
  dragMoved = false;
  dragSuppressClickUntil = 0;
  if (uiDom.overlay) uiDom.overlay.classList.remove("ytds-dragging");
  settings.posMode = "preset";
  applyPosition();
  try {
    if (extensionContextAlive()) chrome.storage.sync.set({ posMode: "preset" });
    else stopForInvalidatedExtensionContext();
  } catch (_e) { stopForInvalidatedExtensionContext(); }
}

const PRESET_POSITIONS = new Set(["bottom", "center", "top"]);
const CUSTOM_ANCHOR_TOP_MAX_PCT = 40;
const CUSTOM_ANCHOR_BOTTOM_MIN_PCT = 60;
const customPositionAnchor = (yPct: number): "top" | "bottom" | "center" =>
  yPct < CUSTOM_ANCHOR_TOP_MAX_PCT ? "top" : yPct > CUSTOM_ANCHOR_BOTTOM_MIN_PCT ? "bottom" : "center";
const formatPct = (value: number): string => `${Math.round(value * 1000) / 1000}%`;

// Apply ONLY positioning (shared by styleOverlay + live drag feedback).
export function applyPosition(): void {
  if (!uiDom.overlay) return;
  if (settings.posMode === "custom") {
    uiDom.overlay.classList.remove("ytds-pos-bottom", "ytds-pos-center", "ytds-pos-top");
    const y = clampPct(settings.posYpct);
    const anchor = customPositionAnchor(y);
    // Anchor to the nearest edge so wrapped lines grow inward instead of clipping.
    uiDom.overlay.style.left = "50%";
    uiDom.overlay.style.top = anchor === "bottom" ? "auto" : formatPct(y);
    uiDom.overlay.style.bottom = anchor === "bottom" ? formatPct(100 - y) : "auto";
    uiDom.overlay.style.transform = anchor === "center" ? "translate(-50%, -50%)" : "translateX(-50%)";
  } else {
    // preset: hand control back to the CSS classes
    uiDom.overlay.style.left = "";
    uiDom.overlay.style.top = "";
    uiDom.overlay.style.bottom = "";
    uiDom.overlay.style.transform = "";
    uiDom.overlay.classList.remove("ytds-pos-bottom", "ytds-pos-center", "ytds-pos-top");
    const pos = PRESET_POSITIONS.has(settings.position) ? settings.position : "bottom";
    uiDom.overlay.classList.add("ytds-pos-" + pos);
  }
}

export function styleOverlay(): void {
  if (contentHooks.styleOverlay) {
    contentHooks.styleOverlay();
    return;
  }
  if (!uiDom.overlay || !uiDom.panelEl || !uiDom.origEl || !uiDom.transEl) return;

  // spacing + order
  const rowGap = Math.max(0, Number(settings.rowGap) || 0);
  uiDom.panelEl.style.gap = rowGap + "px";
  if (settings.order === "trans-top") {
    uiDom.overlay.classList.add("ytds-trans-top");
    uiDom.overlay.classList.remove("ytds-orig-top");
  } else {
    uiDom.overlay.classList.add("ytds-orig-top");
    uiDom.overlay.classList.remove("ytds-trans-top");
  }

  // original line
  uiDom.origEl.style.fontFamily = fontStack(settings.origFont);
  const fullscreen = isPlayerFullscreen();
  uiDom.origEl.style.fontSize = (fullscreen ? settings.origFullscreenSize : settings.origSize) + "px";
  uiDom.origEl.style.color = settings.origColor;
  const origBg = rgba(settings.origBg, settings.origBgOpacity);
  uiDom.origEl.style.setProperty("--ytds-line-bg", origBg);
  uiDom.origEl.style.textShadow = "none";
  uiDom.origEl.style.webkitTextStroke = outlineStyle(
    settings.origStroke, settings.origStrokeOpacity, settings.origStrokeWidth
  );
  uiDom.origEl.style.paintOrder = "stroke";

  // translation line
  uiDom.transEl.style.fontFamily = fontStack(settings.transFont);
  uiDom.transEl.style.fontSize = (fullscreen ? settings.transFullscreenSize : settings.transSize) + "px";
  uiDom.transEl.style.color = settings.transColor;
  const transBg = rgba(settings.transBg, settings.transBgOpacity);
  uiDom.transEl.style.setProperty("--ytds-line-bg", transBg);
  uiDom.transEl.style.textShadow = "none";
  uiDom.transEl.style.webkitTextStroke = outlineStyle(
    settings.transStroke, settings.transStrokeOpacity, settings.transStrokeWidth
  );
  uiDom.transEl.style.paintOrder = "stroke";

  const sharedBg = origBg === transBg;
  uiDom.origEl.style.backgroundColor = sharedBg ? "" : origBg;
  uiDom.transEl.style.backgroundColor = sharedBg ? "" : transBg;

  // per-line visibility
  uiDom.origEl.style.display = settings.showOriginal ? "" : "none";
  uiDom.transEl.style.display = settings.showTranslation ? "" : "none";
  uiDom.panelEl.style.backgroundColor = "";
  uiDom.panelEl.style.setProperty("--ytds-shared-bg", sharedBg ? origBg : "");
  uiDom.overlay.classList.toggle("ytds-shared-bg", sharedBg);

  applyPosition();
  updateEmptyState();
}

export function removeOverlay(): void {
  if (dragSaveTimer) { clearTimeout(dragSaveTimer); dragSaveTimer = null; }
  if (captionSession.semanticResizeObserver) {
    captionSession.semanticResizeObserver.disconnect();
    captionSession.semanticResizeObserver = null;
  }
  if (captionSession.semanticReflowFrame != null) {
    cancelAnimationFrame(captionSession.semanticReflowFrame);
    captionSession.semanticReflowFrame = null;
  }
  dragging = false;
  dragPointerId = null;
  dragTargetEl = null;
  dragSuppressClickUntil = 0;
  if (uiDom.overlay) { uiDom.overlay.remove(); uiDom.overlay = null; } // removes panel + its listeners
  uiDom.panelEl = null;
  uiDom.origEl = null;
  uiDom.transEl = null;
}

// Hide the container only when there is no VISIBLE content. A line counts as
// empty if its layer is turned off (showOriginal/showTranslation) OR it has
// no text — so a disabled-but-non-empty layer does not keep the box open.
export function updateEmptyState(): void {
  if (contentHooks.updateEmptyState) {
    contentHooks.updateEmptyState();
    return;
  }
  if (!uiDom.overlay || !uiDom.origEl || !uiDom.transEl) return;
  const oEmpty = !settings.showOriginal || !uiDom.origEl.textContent;
  const tEmpty = !settings.showTranslation || !uiDom.transEl.textContent;
  uiDom.overlay.classList.toggle("ytds-empty", oEmpty && tEmpty);
  uiDom.overlay.classList.toggle("ytds-two-lines", !oEmpty && !tEmpty);
}

export function sanitizeCueList(value: unknown): CueItem[] | null {
  if (!Array.isArray(value) || value.length > MAX_CUE_COUNT) return null;
  let totalChars = 0;
  const out: CueItem[] = [];
  for (const raw of value as Array<Record<string, unknown> | null | undefined>) {
    const start = strictFiniteNumber(raw && raw.start);
    const dur = strictFiniteNumber(raw && raw.dur);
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
        const offsetMs = strictFiniteNumber(rawPart && rawPart.offsetMs);
        const part: CuePart = {
          text: partText,
          offsetMs: Number.isFinite(offsetMs) && offsetMs >= 0 && offsetMs <= dur ? offsetMs : 0
        };
        if (!(Number.isFinite(offsetMs) && offsetMs >= 0 && offsetMs <= dur)) {
          delete (part as Partial<CuePart>).offsetMs;
        }
        const durationMs = strictFiniteNumber(rawPart && rawPart.durationMs);
        if (Number.isFinite(durationMs) && durationMs >= 0 &&
            durationMs <= Math.max(dur, 60 * 60 * 1000)) {
          part.durationMs = durationMs;
        }
        parts.push(part);
      }
      if (parts.length) cue.parts = parts;
    }
    const lastOff = strictFiniteNumber(raw && raw.lastOff);
    if (Number.isFinite(lastOff)) cue.lastOff = Math.max(start, Math.min(MAX_TRACK_TIME_MS, lastOff));
    out.push(cue);
  }
  return out.length ? out : null;
}

export function setOriginal(text: string): void {
  if (contentHooks.setOriginal) {
    contentHooks.setOriginal(text);
    return;
  }
  const next = text || "";
  if (uiDom.overlay && uiDom.overlay.isConnected && uiDom.origEl && uiDom.origEl.textContent === next) return;
  if (!ensureOverlay() || !uiDom.origEl) return;
  if (uiDom.origEl.textContent === next) return;
  uiDom.origEl.textContent = next;
  updateEmptyState();
}

export function setTranslation(text: string, forSource?: string, displayState?: string): void {
  if (contentHooks.setTranslation) {
    contentHooks.setTranslation(text, forSource, displayState);
    return;
  }
  const next = text || "";
  const wantPending = displayState === "pending";
  const wantError = displayState === "error" || displayState === "error-retrying";
  const wantRetrying = displayState === "error-retrying";
  if (uiDom.overlay && uiDom.overlay.isConnected && uiDom.transEl && uiDom.transEl.textContent === next &&
      uiDom.transEl.classList.contains("ytds-translation-pending") === wantPending &&
      uiDom.transEl.classList.contains("ytds-translation-error") === wantError &&
      uiDom.transEl.classList.contains("ytds-translation-retrying") === wantRetrying) {
    return;
  }
  if (!ensureOverlay() || !uiDom.transEl) return;
  const previous = uiDom.transEl.textContent;
  if (previous !== next) uiDom.transEl.textContent = next;
  uiDom.transEl.classList.toggle("ytds-translation-pending", wantPending);
  uiDom.transEl.classList.toggle("ytds-translation-error", wantError);
  uiDom.transEl.classList.toggle("ytds-translation-retrying", wantRetrying);
  updateEmptyState();
  if (previous !== next) {
    emitDebug("translation-painted", {
      cueIdx: captionSession.activeCueIdx,
      groupIdx: captionSession.activeGroupIdx,
      source: forSource || "",
      previousTranslation: previous,
      translation: next
    });
  }
}
