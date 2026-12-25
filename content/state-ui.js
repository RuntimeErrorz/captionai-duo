// Content runtime state, settings, overlay and caption recovery.
"use strict";

if (window.__ytdsContentLoaded) {
  throw new Error("CaptionAI content runtime was injected twice");
}
window.__ytdsContentLoaded = true;

// ---- i18n ----------------------------------------------------------------
// Safe wrapper around chrome.i18n.getMessage: returns the localized string,
// or the supplied fallback if i18n is unavailable / the key is missing, so
// nothing breaks if a message is absent.
function t(k, fb) {
  try {
    const message = chrome.i18n && chrome.i18n.getMessage(k);
    if (message) return message;
  } catch (_e) { /* extension context may be invalidated after a reload */ }
  return fb;
}

// ---- shared settings model (MUST match popup.js DEFAULTS) ----------------
const DEFAULTS = YTDS_SHARED.DEFAULTS;

// Font key -> font-family stack (shared with popup preview).
const FONT_STACKS = YTDS_SHARED.FONT_STACKS;
function fontStack(key) {
  return FONT_STACKS[key] || FONT_STACKS.system;
}

// ---- color helpers (tolerant of #rgb / #rrggbb) --------------------------
function hexToRgb(hex) {
  let h = String(hex || "").trim().replace(/^#/, "");
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  if (h.length !== 6 || /[^0-9a-fA-F]/.test(h)) return { r: 0, g: 0, b: 0 };
  return {
    r: parseInt(h.slice(0, 2), 16),
    g: parseInt(h.slice(2, 4), 16),
    b: parseInt(h.slice(4, 6), 16)
  };
}
function strictFiniteNumber(v) {
  if (v == null || typeof v === "boolean") return NaN;
  if (typeof v === "string" && v.trim() === "") return NaN;
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}
function rgba(hex, alpha) {
  const { r, g, b } = hexToRgb(hex);
  let a = strictFiniteNumber(alpha);
  if (!Number.isFinite(a)) a = 1;
  a = Math.max(0, Math.min(1, a));
  return `rgba(${r},${g},${b},${a})`;
}
// Native Chromium text stroke gives predictable independent opacity/width.
// Opacity 0 or width 0 means genuinely OFF (no hidden fallback shadow).
function outlineStyle(strokeHex, strokeOpacity, strokeWidth) {
  const a = strictFiniteNumber(strokeOpacity);
  const w = strictFiniteNumber(strokeWidth);
  if (!Number.isFinite(a) || a <= 0 || !Number.isFinite(w) || w <= 0) return "0px transparent";
  return `${Math.max(0, Math.min(8, w))}px ${rgba(strokeHex, a)}`;
}
function clampPct(v) {
  let n = strictFiniteNumber(v);
  if (!Number.isFinite(n)) n = 50;
  return Math.max(2, Math.min(98, n));
}

let settings = { ...DEFAULTS };
let settingsLoaded = false;
let extensionContextInvalidated = false;

// overlay
let overlay = null;
let panelEl = null;
let origEl = null;
let transEl = null;

// drag bookkeeping (listeners live on panelEl, so they die with overlay)
let dragging = false;
let dragPointerId = null;
let dragTargetEl = null;
let dragMoved = false;       // true once the pointer actually moved past threshold
let dragGrabDy = 0;
let dragStartY = 0;
let dragSaveTimer = null;
let dragSuppressClickUntil = 0;
const DRAG_THRESHOLD = 3;    // px the pointer must move before it counts as a drag

// Video/track/request/display/recovery state is owned by captionSession, which
// is initialized by the next ordered content module.
const ZERO_DUR_FLOOR_MS = 1000; // min visible window for a trailing zero-dur cue
const MAX_CUE_COUNT = 50000;
const MAX_CUE_TEXT_CHARS = 4000;
const MAX_CUE_PARTS = 512;
const MAX_CUE_TOTAL_CHARS = 4000000;
const MAX_TRACK_TIME_MS = 7 * 24 * 60 * 60 * 1000;

const SEMANTIC_CORE_ITEMS = 32; // UI/prefetch scope only; never a semantic boundary
const AI_MAX_REQUEST_ITEMS = 320; // every lane's cap; equals YTDS_SHARED.aiRequestItemsLimit()
const AI_MAX_CURRENT_CHARS = 18000; // bound source payload independently of item count
const SEMANTIC_COMMIT_GUARD_ITEMS = 16; // always-carried trailing safety area
const SEMANTIC_MIN_COMMIT_RUNWAY_ITEMS = 32; // minimum unresolved context after a committed prefix
// Fixed counts, not seconds of speech: simulated over 1.5-4.5 words/s, a
// runway of 60/90/150 s and a backtrack of 25-40 s changed stalls by under 1%,
// so the simpler fixed values stay.
// Swept 96-288 in simulation with no measurable effect; it is the cap minus
// the seek lead-in and twice the guard (320 - 64 - 2 x 16).
const AI_URGENT_TARGET_TAIL_ITEMS = 224; // reach past the visible target
const AI_SEEK_BACKTRACK_ITEMS = 64; // read-only lead-in, divided by playback speed
const AI_SEEK_LEFT_GUARD_ITEMS = 16; // never commit units touching a seek edge
const AI_SEEK_SETTLE_MS = 140; // wait for seeked or a short idle before requesting
const AI_MAX_PREFETCH_BATCHES = 12;
const AI_CONTEXT_GROUPS = 20; // surrounding original cues, never lexical tokens
const SEMANTIC_SOFT_PAUSE_MS = 900; // timing hint only; the model may cross it
const SEMANTIC_HARD_PAUSE_MS = 4000; // true discontinuity; semantic units may not cross
const SEMANTIC_MIN_DISPLAY_UNIT_MS = 650; // co-display imperceptibly short units from one raw cue
const AI_COLD_RETRY_DELAYS_MS = Object.freeze([400, 1200, 2500]);
const AI_RATE_RETRY_LIMIT = 6;

const INITIAL_CUE_RECOVERY_MS = 7000;

function extensionContextAlive() {
  if (extensionContextInvalidated) return false;
  try {
    return !!(chrome && chrome.runtime && chrome.runtime.id);
  } catch (_e) {
    return false;
  }
}

function stopForInvalidatedExtensionContext() {
  if (extensionContextInvalidated) return;
  extensionContextInvalidated = true;
  settings.enabled = false;
  stopCueLoop();
  stopCueRecovery();
  if (typeof stopNavigationPoll === "function") stopNavigationPoll();
  if (typeof detachLifecycleListeners === "function") detachLifecycleListeners();
  if (typeof resetCaptionSessionState === "function") {
    resetCaptionSessionState("extension-context-invalid", { cancelRemote: false });
  } else {
    invalidateCaptionSession("extension-context-invalid");
    clearPendingTimer();
    captionSession.semanticRequestMeta.clear();
    captionSession.transInflight.clear();
    if (captionSession.semanticRequestHolds) captionSession.semanticRequestHolds.clear();
  }
  captionSession.sentGroups = null;
  document.documentElement.classList.remove("ytds-active");
  stopPlayerToggle();
  removeOverlay();
}

function sendRuntimeMessage(message, callback) {
  if (!extensionContextAlive()) {
    stopForInvalidatedExtensionContext();
    return false;
  }
  try {
    chrome.runtime.sendMessage(message, (response) => {
      let runtimeError = null;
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
function loadSettings() {
  return new Promise((resolve) => {
    chrome.storage.sync.get(null, (got) => {
      got = got || {};
      settings = { ...DEFAULTS, ...got };
      settings.targetLang = YTDS_SHARED.normalizeTargetLang(settings.targetLang);
      settings.aiContextPast =
        YTDS_SHARED.normalizeAiContextCount(settings.aiContextPast, 1);
      settings.aiContextFuture =
        YTDS_SHARED.normalizeAiContextCount(settings.aiContextFuture, 1);
      settings.aiPrefetchBatches =
        YTDS_SHARED.normalizeAiPrefetchBatches(settings.aiPrefetchBatches);
      settings.aiRequestItems =
        YTDS_SHARED.normalizeAiRequestItems(settings.aiRequestItems, DEFAULTS.aiRequestItems);
      settings.aiRateLimitRpm =
        YTDS_SHARED.normalizeAiRateLimitRpm(settings.aiRateLimitRpm, 0);
      settings.aiMaxConcurrency =
        YTDS_SHARED.normalizeAiMaxConcurrency(settings.aiMaxConcurrency, 4);
      settingsLoaded = true;
      resolve();
    });
  });
}

// Language, provider/model, or context changes invalidate cached translations
// while reusing the loaded YouTube cue timeline.
const AI_RETRANSLATE_KEYS = new Set([
  "targetLang", "aiBaseUrl", "aiModel", "aiExtraBodyRevision",
  "aiContextPast", "aiContextFuture"
]);
const LIVE_STYLE_KEYS = new Set([
  "order", "rowGap", "position", "posMode", "posXpct", "posYpct",
  "showOriginal", "origFont", "origSize", "origFullscreenSize", "origColor", "origBg",
  "origBgOpacity", "origStroke", "origStrokeOpacity", "origStrokeWidth",
  "showTranslation", "transFont", "transSize", "transFullscreenSize", "transColor", "transBg",
  "transBgOpacity", "transStroke", "transStrokeOpacity", "transStrokeWidth"
]);
const AI_REFLOW_KEYS = new Set([
  "showOriginal", "showTranslation",
  "origFont", "origSize", "origFullscreenSize",
  "transFont", "transSize", "transFullscreenSize"
]);

function restartAiTranslationSession(reason, options) {
  resetCaptionSessionState(reason, options);
  if (captionSession.sentGroups && captionSession.sentGroups.length) {
    buildSemanticCommitRegions();
    if (typeof loadAiTranslationLedger === "function") loadAiTranslationLedger();
  }
  if (captionSession.cueTimer) setTranslation("", "");
  if (captionSession.cueList) cueTick();
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (!extensionContextAlive()) return;
  if (area === "local") {
    const change = changes && changes[YTDS_SHARED.AI_CACHE_CLEAR_REVISION_KEY];
    const next = change && change.newValue;
    const prev = change && change.oldValue;
    const nextRev = Math.max(0, Number(next && next.rev) || 0);
    const prevRev = Math.max(0, Number(prev && prev.rev) || 0);
    if (nextRev > prevRev && settings.enabled) {
      const targetVideo = String(next && next.videoId || "");
      const activeVideo = String(captionSession.cueVideoId || captionSession.currentVideoId || "");
      if (!targetVideo || (activeVideo && targetVideo === activeVideo)) {
        restartAiTranslationSession("cache-cleared", { discardLedger: true });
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
  for (const k of Object.keys(changes)) {
    if (k in settings) {
      const oldV = settings[k];
      settings[k] = changes[k].newValue === undefined ? DEFAULTS[k] : changes[k].newValue;
      if (k === "targetLang") settings.targetLang = YTDS_SHARED.normalizeTargetLang(settings.targetLang);
      if (k === "aiContextPast") {
        settings.aiContextPast = YTDS_SHARED.normalizeAiContextCount(settings.aiContextPast, 1);
      }
      if (k === "aiContextFuture") {
        settings.aiContextFuture = YTDS_SHARED.normalizeAiContextCount(settings.aiContextFuture, 1);
      }
      if (k === "aiPrefetchBatches") {
        settings.aiPrefetchBatches =
          YTDS_SHARED.normalizeAiPrefetchBatches(settings.aiPrefetchBatches);
        prefetchChanged = oldV !== settings.aiPrefetchBatches;
        lookaheadShrank = settings.aiPrefetchBatches < Number(oldV);
      }
      if (k === "aiRequestItems") {
        settings.aiRequestItems =
          YTDS_SHARED.normalizeAiRequestItems(settings.aiRequestItems, DEFAULTS.aiRequestItems);
        prefetchChanged = prefetchChanged || oldV !== settings.aiRequestItems;
      }
      if (k === "aiRateLimitRpm") {
        settings.aiRateLimitRpm =
          YTDS_SHARED.normalizeAiRateLimitRpm(settings.aiRateLimitRpm, 0);
        prefetchChanged = prefetchChanged || oldV !== settings.aiRateLimitRpm;
      }
      if (k === "aiMaxConcurrency") {
        settings.aiMaxConcurrency =
          YTDS_SHARED.normalizeAiMaxConcurrency(settings.aiMaxConcurrency, 4);
        prefetchChanged = prefetchChanged || oldV !== settings.aiMaxConcurrency;
      }
      if (AI_RETRANSLATE_KEYS.has(k) && oldV !== settings[k]) {
        needRetranslate = true;
      }
      if (AI_REFLOW_KEYS.has(k) && oldV !== settings[k]) {
        needDisplayReflow = true;
      }
    }
  }
  const enabledChanged = Object.prototype.hasOwnProperty.call(changes, "enabled");
  if (settings.enabled || enabledChanged) applyStateToDom(false);
  syncPlayerToggle();
  if (overlay) styleOverlay();   // position/fonts/colors/bg/stroke/sizes apply live
  if (needDisplayReflow) scheduleAiDisplayReflow(true);
  if (enabledChanged) syncCaptions();   // master switch flipped from popup
  if (needRetranslate && settings.enabled) {
    restartAiTranslationSession("settings-change");
  } else if (prefetchChanged) {
    if (lookaheadShrank) cancelAiPrefetchRequests();
    if (settings.enabled && captionSession.activeGroupIdx >= 0) {
      aiRequestBatch(captionSession.activeGroupIdx, true, true);
      prefetchAiBatches(captionSession.activeGroupIdx, false);
    }
  }
  if (enabledChanged && settings.enabled && !captionSession.cueList) {
    sendConfig("enabled");
    scheduleCueRecovery(INITIAL_CUE_RECOVERY_MS);
  }
});

// ---- generic helpers -----------------------------------------------------
function videoIdFromLocation() {
  return YTDS_SHARED.videoIdFromUrl(location.href);
}

function nextConfigNonce() {
  try {
    const value = new Uint32Array(1);
    crypto.getRandomValues(value);
    if (value[0]) return value[0];
  } catch (_e) { /* very old/locked-down runtime */ }
  captionSession.nonceFallback = (captionSession.nonceFallback + 1) >>> 0;
  return captionSession.nonceFallback || 1;
}

function getPlayer() {
  return document.querySelector("#movie_player") ||
         document.querySelector(".html5-video-player");
}

function isPlayerFullscreen() {
  const player = getPlayer();
  return YTDS_SHARED.resolveFullscreenState(
    "fullscreenElement" in document,
    document.fullscreenElement,
    !!(player && player.classList.contains("ytp-fullscreen"))
  );
}

function getVideo() {
  const p = getPlayer();
  return (p && p.querySelector("video")) ||
         document.querySelector("video.html5-main-video") ||
         document.querySelector("video");
}

// ---- overlay -------------------------------------------------------------
function ensureOverlay() {
  const player = getPlayer();
  if (!player) return null;
  if (overlay && overlay.isConnected && overlay.parentNode === player) return overlay;
  if (overlay && overlay.isConnected) {
    player.appendChild(overlay);
    styleOverlay();
    observeSemanticLayout();
    return overlay;
  }

  overlay = document.createElement("div");
  overlay.id = "ytds-overlay";
  panelEl = document.createElement("div");
  panelEl.className = "ytds-panel";
  transEl = document.createElement("div");
  transEl.className = "ytds-line ytds-trans";
  origEl = document.createElement("div");
  origEl.className = "ytds-line ytds-orig";

  panelEl.appendChild(transEl);
  panelEl.appendChild(origEl);
  attachDragListeners(panelEl);
  overlay.appendChild(panelEl);
  player.appendChild(overlay);
  styleOverlay();
  observeSemanticLayout();
  return overlay;
}

function attachDragListeners(el) {
  el.addEventListener("pointerdown", onHandlePointerDown);
  el.addEventListener("pointermove", onHandlePointerMove);
  el.addEventListener("pointerup", onHandlePointerUp);
  el.addEventListener("pointercancel", onHandlePointerUp);
  el.addEventListener("click", onDragClick);
  el.addEventListener("dblclick", onHandleDblClick);
}

function onDragClick(e) {
  if (Date.now() <= dragSuppressClickUntil) {
    dragSuppressClickUntil = 0;
    e.preventDefault();
    e.stopPropagation();
  }
}

function onHandlePointerDown(e) {
  if (e.button !== 0 || dragging) return;
  const player = getPlayer();
  if (!player) return;
  dragging = true;
  dragPointerId = e.pointerId;
  dragTargetEl = e.currentTarget || panelEl;
  dragMoved = false;              // no real movement yet — a bare click won't persist
  dragSuppressClickUntil = 0;
  dragStartY = e.clientY;
  // Record only the vertical grab offset; horizontal position stays centered.
  if (overlay) {
    const orect = overlay.getBoundingClientRect();
    dragGrabDy = e.clientY - (orect.top + orect.height / 2);
  } else {
    dragGrabDy = 0;
  }
  if (overlay) overlay.classList.add("ytds-dragging");
  try { if (dragTargetEl) dragTargetEl.setPointerCapture(e.pointerId); } catch (_e) { /* ignore */ }
  e.preventDefault();
  e.stopPropagation();
}

function onHandlePointerMove(e) {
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
  const halfHeight = overlay ? overlay.getBoundingClientRect().height / 2 : 0;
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

function onHandlePointerUp(e) {
  if (!dragging || (dragPointerId != null && e.pointerId !== dragPointerId)) return;
  const target = dragTargetEl || panelEl;
  dragging = false;
  dragPointerId = null;
  dragTargetEl = null;
  if (overlay) overlay.classList.remove("ytds-dragging");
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

function onHandleDblClick(e) {
  e.preventDefault();
  e.stopPropagation();
  if (dragSaveTimer) { clearTimeout(dragSaveTimer); dragSaveTimer = null; }
  dragging = false;
  dragPointerId = null;
  dragTargetEl = null;
  dragMoved = false;
  dragSuppressClickUntil = 0;
  if (overlay) overlay.classList.remove("ytds-dragging");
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
const customPositionAnchor = (yPct) =>
  yPct < CUSTOM_ANCHOR_TOP_MAX_PCT ? "top" : yPct > CUSTOM_ANCHOR_BOTTOM_MIN_PCT ? "bottom" : "center";
const formatPct = (value) => `${Math.round(value * 1000) / 1000}%`;

// Apply ONLY positioning (shared by styleOverlay + live drag feedback).
function applyPosition() {
  if (!overlay) return;
  if (settings.posMode === "custom") {
    overlay.classList.remove("ytds-pos-bottom", "ytds-pos-center", "ytds-pos-top");
    const y = clampPct(settings.posYpct);
    const anchor = customPositionAnchor(y);
    // Anchor to the nearest edge so wrapped lines grow inward instead of clipping.
    overlay.style.left = "50%";
    overlay.style.top = anchor === "bottom" ? "auto" : formatPct(y);
    overlay.style.bottom = anchor === "bottom" ? formatPct(100 - y) : "auto";
    overlay.style.transform = anchor === "center" ? "translate(-50%, -50%)" : "translateX(-50%)";
  } else {
    // preset: hand control back to the CSS classes
    overlay.style.left = "";
    overlay.style.top = "";
    overlay.style.bottom = "";
    overlay.style.transform = "";
    overlay.classList.remove("ytds-pos-bottom", "ytds-pos-center", "ytds-pos-top");
    const pos = PRESET_POSITIONS.has(settings.position) ? settings.position : "bottom";
    overlay.classList.add("ytds-pos-" + pos);
  }
}

function styleOverlay() {
  if (!overlay) return;

  // spacing + order
  const rowGap = Math.max(0, Number(settings.rowGap) || 0);
  panelEl.style.gap = rowGap + "px";
  if (settings.order === "trans-top") {
    overlay.classList.add("ytds-trans-top");
    overlay.classList.remove("ytds-orig-top");
  } else {
    overlay.classList.add("ytds-orig-top");
    overlay.classList.remove("ytds-trans-top");
  }

  // original line
  origEl.style.fontFamily = fontStack(settings.origFont);
  const fullscreen = isPlayerFullscreen();
  origEl.style.fontSize = (fullscreen ? settings.origFullscreenSize : settings.origSize) + "px";
  origEl.style.color = settings.origColor;
  const origBg = rgba(settings.origBg, settings.origBgOpacity);
  origEl.style.setProperty("--ytds-line-bg", origBg);
  origEl.style.textShadow = "none";
  origEl.style.webkitTextStroke = outlineStyle(
    settings.origStroke, settings.origStrokeOpacity, settings.origStrokeWidth
  );
  origEl.style.paintOrder = "stroke";

  // translation line
  transEl.style.fontFamily = fontStack(settings.transFont);
  transEl.style.fontSize = (fullscreen ? settings.transFullscreenSize : settings.transSize) + "px";
  transEl.style.color = settings.transColor;
  const transBg = rgba(settings.transBg, settings.transBgOpacity);
  transEl.style.setProperty("--ytds-line-bg", transBg);
  transEl.style.textShadow = "none";
  transEl.style.webkitTextStroke = outlineStyle(
    settings.transStroke, settings.transStrokeOpacity, settings.transStrokeWidth
  );
  transEl.style.paintOrder = "stroke";

  const sharedBg = origBg === transBg;
  origEl.style.backgroundColor = sharedBg ? "" : origBg;
  transEl.style.backgroundColor = sharedBg ? "" : transBg;

  // per-line visibility
  origEl.style.display = settings.showOriginal ? "" : "none";
  transEl.style.display = settings.showTranslation ? "" : "none";
  panelEl.style.backgroundColor = "";
  panelEl.style.setProperty("--ytds-shared-bg", sharedBg ? origBg : "");
  overlay.classList.toggle("ytds-shared-bg", sharedBg);

  applyPosition();
  updateEmptyState();
}

function removeOverlay() {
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
  if (overlay) { overlay.remove(); overlay = null; } // removes panel + its listeners
  panelEl = null;
  origEl = null;
  transEl = null;
}

// Hide the container only when there is no VISIBLE content. A line counts as
// empty if its layer is turned off (showOriginal/showTranslation) OR it has
// no text — so a disabled-but-non-empty layer does not keep the box open.
function updateEmptyState() {
  if (!overlay) return;
  const oEmpty = !settings.showOriginal || !origEl.textContent;
  const tEmpty = !settings.showTranslation || !transEl.textContent;
  overlay.classList.toggle("ytds-empty", oEmpty && tEmpty);
  overlay.classList.toggle("ytds-two-lines", !oEmpty && !tEmpty);
}

function sanitizeCueList(value) {
  if (!Array.isArray(value) || value.length > MAX_CUE_COUNT) return null;
  let totalChars = 0;
  const out = [];
  for (const raw of value) {
    const start = strictFiniteNumber(raw && raw.start);
    const dur = strictFiniteNumber(raw && raw.dur);
    const text = typeof (raw && raw.text) === "string" ? raw.text.trim() : "";
    if (!Number.isFinite(start) || start < 0 || start > MAX_TRACK_TIME_MS ||
        !Number.isFinite(dur) || dur < 0 || dur > 60 * 60 * 1000 ||
        !text || text.length > MAX_CUE_TEXT_CHARS) return null;
    totalChars += text.length;
    if (totalChars > MAX_CUE_TOTAL_CHARS) return null;
    const cue = { start, dur, text };
    if (Array.isArray(raw && raw.parts) && raw.parts.length <= MAX_CUE_PARTS) {
      const parts = [];
      for (const rawPart of raw.parts) {
        const partText = typeof (rawPart && rawPart.text) === "string"
          ? rawPart.text.replace(/\s+/g, " ").trim().slice(0, MAX_CUE_TEXT_CHARS) : "";
        if (!partText) continue;
        const part = { text: partText };
        const offsetMs = strictFiniteNumber(rawPart && rawPart.offsetMs);
        if (Number.isFinite(offsetMs) && offsetMs >= 0 && offsetMs <= dur) {
          part.offsetMs = offsetMs;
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
  return out;
}

function setOriginal(text) {
  if (!ensureOverlay()) return;
  origEl.textContent = text || "";
  updateEmptyState();
}

function setTranslation(text, forSource, displayState) {
  if (!ensureOverlay()) return;
  const previous = transEl.textContent;
  transEl.textContent = text || "";
  transEl.classList.toggle("ytds-translation-pending", displayState === "pending");
  transEl.classList.toggle("ytds-translation-error",
    displayState === "error" || displayState === "error-retrying");
  transEl.classList.toggle("ytds-translation-retrying", displayState === "error-retrying");
  updateEmptyState();
  if (previous !== transEl.textContent) {
    emitDebug("translation-painted", {
      cueIdx: captionSession.activeCueIdx,
      groupIdx: captionSession.activeGroupIdx,
      source: forSource || "",
      previousTranslation: previous,
      translation: transEl.textContent
    });
  }
}

// ---- auto-enable YouTube's caption track ---------------------------------
// The overlay needs the player to actually FETCH a timedtext track (that is
// how inject.js gets the pot-bearing URL). So when the extension is on we turn
// YouTube's CC on for the user by clicking the native button; turning the
// extension off restores it — but only if WE were the ones who turned it on.
function captionReadinessDebugState(reason) {
  const video = getVideo();
  return {
    reason: String(reason || "unspecified"),
    documentReadyState: String(document.readyState || ""),
    playerPresent: !!getPlayer(),
    videoPresent: !!video,
    videoReadyState: video ? Number(video.readyState) : -1,
    videoNetworkState: video ? Number(video.networkState) : -1,
    videoPaused: video ? !!video.paused : true,
    videoTimeMs: video ? Math.round((Number(video.currentTime) || 0) * 1000) : 0,
    captionButton: captionButtonDebugState()
  };
}

const MAX_NO_TRACK_RECOVERY_ATTEMPTS = 8;

function stopCaptionEnableRetries() {
  if (captionSession.captionEnableTimer) {
    clearTimeout(captionSession.captionEnableTimer);
    captionSession.captionEnableTimer = null;
  }
}

function ensureCaptionsOn(retries, reason) {
  stopCaptionEnableRetries();
  if (!settings.enabled || !captionSession.currentVideoId || captionSession.cueList) return;
  const sessionToken = typeof captureCaptionSession === "function" ? captureCaptionSession() : null;
  const videoId = captionSession.currentVideoId;
  const scheduleRetry = () => {
    if (retries <= 0) return;
    captionSession.captionEnableTimer = setTimeout(() => {
      captionSession.captionEnableTimer = null;
      if (typeof extensionContextAlive === "function" && !extensionContextAlive()) return;
      if (sessionToken && typeof isCaptionSessionCurrent === "function" && !isCaptionSessionCurrent(sessionToken)) return;
      if (!settings.enabled || captionSession.currentVideoId !== videoId || captionSession.cueList) return;
      ensureCaptionsOn(retries - 1, reason);
    }, 600);
  };
  const cc = document.querySelector(".ytp-subtitles-button");
  if (!cc || cc.getAttribute("aria-pressed") === null) {
    scheduleRetry();
    return;                                   // button / state not ready yet
  }
  if (cc.getAttribute("aria-disabled") === "true") {
    // Disabled is often TRANSIENT: on a cold page load YouTube keeps the CC
    // button disabled until the video's track list arrives, several seconds
    // after the button exists. Keep retrying within the window; a video with
    // genuinely no track lets the retries lapse without clicking.
    scheduleRetry();
    return;
  }
  if (cc.getAttribute("aria-pressed") !== "true") {
    emitDebug("caption-enable-requested", captionReadinessDebugState(reason));
    cc.click();
    captionSession.weEnabledCC = true;
  }
}

function restoreCaptionsIfWeEnabled() {
  stopCaptionEnableRetries();
  if (!captionSession.weEnabledCC) return;
  captionSession.weEnabledCC = false;
  const cc = document.querySelector(".ytp-subtitles-button");
  if (cc && cc.getAttribute("aria-pressed") === "true") cc.click();
}

function syncCaptions(reason) {
  // 20 × 600ms ≈ 12s window: covers slow cold loads where the CC button
  // stays aria-disabled for several seconds while the track list loads.
  if (settings.enabled && captionSession.currentVideoId) ensureCaptionsOn(20, reason || "sync");
  else restoreCaptionsIfWeEnabled();
}

function captionButtonDebugState() {
  const cc = document.querySelector(".ytp-subtitles-button");
  if (!cc) return { present: false, pressed: "", disabled: "" };
  return {
    present: true,
    pressed: String(cc.getAttribute("aria-pressed") || ""),
    disabled: String(cc.getAttribute("aria-disabled") || "")
  };
}

function clearForceReloadTimers() {
  if (!Array.isArray(captionSession.forceReloadTimers)) {
    captionSession.forceReloadTimers = [];
    return;
  }
  for (const timer of captionSession.forceReloadTimers) clearTimeout(timer);
  captionSession.forceReloadTimers = [];
}

function stopCueRecovery() {
  if (typeof stopCaptionEnableRetries === "function") stopCaptionEnableRetries();
  else if (captionSession.captionEnableTimer) {
    clearTimeout(captionSession.captionEnableTimer);
    captionSession.captionEnableTimer = null;
  }
  clearForceReloadTimers();
  if (captionSession.cueRecoveryTimer) { clearTimeout(captionSession.cueRecoveryTimer); captionSession.cueRecoveryTimer = null; }
  captionSession.cueRecoveryAttempt = 0;
}

function forceCaptionReload(reason) {
  if (typeof clearForceReloadTimers === "function") {
    clearForceReloadTimers();
  } else if (Array.isArray(captionSession.forceReloadTimers)) {
    for (const timer of captionSession.forceReloadTimers) clearTimeout(timer);
    captionSession.forceReloadTimers = [];
  }
  const trackTimer = (fn, ms) => {
    const id = setTimeout(() => {
      if (Array.isArray(captionSession.forceReloadTimers)) {
        const idx = captionSession.forceReloadTimers.indexOf(id);
        if (idx >= 0) captionSession.forceReloadTimers.splice(idx, 1);
      }
      fn();
    }, ms);
    if (Array.isArray(captionSession.forceReloadTimers)) captionSession.forceReloadTimers.push(id);
  };
  const cc = document.querySelector(".ytp-subtitles-button");
  emitDebug("caption-reload-requested", captionReadinessDebugState(reason || "recovery"));
  if (!cc) { ensureCaptionsOn(6, reason || "recovery"); return; }
  const sessionToken = captureCaptionSession();
  const videoId = captionSession.currentVideoId;
  const initiallyEnabled = cc.getAttribute("aria-pressed") === "true";
  const ownershipAfterReload = captionSession.weEnabledCC || !initiallyEnabled;
  const cycleEnabledTrack = () => {
    if (!isCaptionSessionCurrent(sessionToken) ||
        captionSession.currentVideoId !== videoId || captionSession.cueList) return;
    const active = document.querySelector(".ytp-subtitles-button");
    if (!active || active.getAttribute("aria-pressed") !== "true") return;
    try { active.click(); } catch (_e) { return; }
    trackTimer(() => {
      // Once we clicked CC off, always restore it for this video even if an
      // incidental session rotation occurred during the 300 ms toggle window.
      if ((typeof extensionContextAlive === "function" && !extensionContextAlive()) ||
          (typeof settings === "object" && settings && !settings.enabled) ||
          captionSession.currentVideoId !== videoId || captionSession.cueList) return;
      const fresh = document.querySelector(".ytp-subtitles-button");
      if (fresh && fresh.getAttribute("aria-pressed") !== "true" &&
          fresh.getAttribute("aria-disabled") !== "true") {
        try { fresh.click(); } catch (_e) { /* ignore */ }
      }
      // A recovery cycle must not claim ownership of CC if the user had
      // already enabled it before the extension intervened.
      captionSession.weEnabledCC = ownershipAfterReload;
      emitDebug("caption-reload-completed",
        captionReadinessDebugState(reason || "recovery"));
    }, 300);
  };

  if (initiallyEnabled) {
    cycleEnabledTrack();
  } else {
    if (cc.getAttribute("aria-disabled") === "true") {
      ensureCaptionsOn(8, reason || "recovery");
      return;
    }
    try { cc.click(); } catch (_e) { return; }
    captionSession.weEnabledCC = true;
    // Turning CC on is not itself a reload when the failed request left the
    // button off: YouTube can reuse the same stale URL. Once the state settles,
    // perform the actual off/on cycle that rotates the track credentials.
    trackTimer(cycleEnabledTrack, 180);
  }
}

function scheduleCueRecovery(delayOverride) {
  if (captionSession.cueRecoveryTimer || !settings.enabled || captionSession.cueList || !captionSession.currentVideoId) return;
  const btn = captionButtonDebugState();
  const hasTracks = Array.isArray(captionSession.availableCaptionTracks) &&
    captionSession.availableCaptionTracks.length > 0;
  const maxNoTrackAttempts = typeof MAX_NO_TRACK_RECOVERY_ATTEMPTS === "number"
    ? MAX_NO_TRACK_RECOVERY_ATTEMPTS : 8;
  if (!hasTracks && (!btn.present || btn.disabled === "true") &&
      captionSession.cueRecoveryAttempt >= maxNoTrackAttempts) {
    return;
  }
  const requestedDelay = Number(delayOverride);
  const delay = Number.isFinite(requestedDelay) && requestedDelay > 0
    ? Math.round(requestedDelay)
    : Math.min(15000, 2500 + captionSession.cueRecoveryAttempt * 1500);
  emitDebug("cue-recovery-scheduled", {
    attempt: captionSession.cueRecoveryAttempt + 1,
    delayMs: delay,
    captionButton: btn
  });
  captionSession.cueRecoveryTimer = setTimeout(() => {
    captionSession.cueRecoveryTimer = null;
    if (!settings.enabled || captionSession.cueList || !captionSession.currentVideoId) { stopCueRecovery(); return; }
    captionSession.cueRecoveryAttempt++;
    emitDebug("cue-recovery-attempt", {
      attempt: captionSession.cueRecoveryAttempt,
      captionButton: captionButtonDebugState()
    });
    ensureCaptionsOn(6, "scheduled-recovery");
    // Recovery runs only while no cue list exists, so always ask the MAIN
    // bridge to retry the current video/config.
    // Reuse the current nonce: a lost bridge message is safely replayed, while
    // an already-running slow cue fetch is not invalidated by the watchdog.
    sendConfig("recovery", true);
    // Every second failed attempt, force YouTube to issue a fresh timedtext
    // request with a new pot instead of remaining stuck on a stale URL.
    if (captionSession.cueRecoveryAttempt % 2 === 0) {
      forceCaptionReload("scheduled-recovery");
    }
    scheduleCueRecovery();
  }, delay);
}
