// Subtitle overlay DOM creation, vertical drag-and-drop, positioning, and styling.

import { FONT_STACKS, parseFiniteNumber } from "../shared/core.ts";
import { emitDebug } from "./diagnostics.ts";
import { observeSemanticLayout } from "./display.ts";
import { contentHooks } from "./dom-hooks.ts";
import { captionSession } from "./session-state.ts";
import {
  extensionContextAlive,
  getPlayer,
  isPlayerFullscreen,
  settings,
  stopForInvalidatedExtensionContext,
  uiDom
} from "./state-ui.ts";

export { FONT_STACKS };

export function fontStack(key: string): string {
  return FONT_STACKS[key] || FONT_STACKS.system;
}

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

export function rgba(hex: unknown, alpha: unknown): string {
  const { r, g, b } = hexToRgb(hex);
  let a = parseFiniteNumber(alpha);
  if (!Number.isFinite(a)) a = 1;
  a = Math.max(0, Math.min(1, a));
  return `rgba(${r},${g},${b},${a})`;
}

export function outlineStyle(strokeHex: unknown, strokeOpacity: unknown, strokeWidth: unknown): string {
  const a = parseFiniteNumber(strokeOpacity);
  const w = parseFiniteNumber(strokeWidth);
  if (!Number.isFinite(a) || a <= 0 || !Number.isFinite(w) || w <= 0) return "0px transparent";
  return `${Math.max(0, Math.min(8, w))}px ${rgba(strokeHex, a)}`;
}

export function clampPct(v: unknown): number {
  let n = parseFiniteNumber(v);
  if (!Number.isFinite(n)) n = 50;
  return Math.max(2, Math.min(98, n));
}

// Drag bookkeeping (listeners live on panelEl, so they die with overlay).
let dragging = false;
let dragPointerId: number | null = null;
let dragTargetEl: HTMLElement | null = null;
let dragMoved = false;
let dragGrabDy = 0;
let dragStartY = 0;
let dragSaveTimer: ReturnType<typeof setTimeout> | null = null;
let dragSuppressClickUntil = 0;
const DRAG_THRESHOLD = 3;

const PRESET_POSITIONS = new Set(["bottom", "center", "top"]);
const CUSTOM_ANCHOR_TOP_MAX_PCT = 40;
const CUSTOM_ANCHOR_BOTTOM_MIN_PCT = 60;
const customPositionAnchor = (yPct: number): "top" | "bottom" | "center" =>
  yPct < CUSTOM_ANCHOR_TOP_MAX_PCT ? "top" : yPct > CUSTOM_ANCHOR_BOTTOM_MIN_PCT ? "bottom" : "center";
const formatPct = (value: number): string => `${Math.round(value * 1000) / 1000}%`;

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
  dragMoved = false;
  dragSuppressClickUntil = 0;
  dragStartY = e.clientY;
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
  applyPosition();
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

export function applyPosition(): void {
  if (!uiDom.overlay) return;
  if (settings.posMode === "custom") {
    uiDom.overlay.classList.remove("ytds-pos-bottom", "ytds-pos-center", "ytds-pos-top");
    const y = clampPct(settings.posYpct);
    const anchor = customPositionAnchor(y);
    uiDom.overlay.style.left = "50%";
    uiDom.overlay.style.top = anchor === "bottom" ? "auto" : formatPct(y);
    uiDom.overlay.style.bottom = anchor === "bottom" ? formatPct(100 - y) : "auto";
    uiDom.overlay.style.transform = anchor === "center" ? "translate(-50%, -50%)" : "translateX(-50%)";
  } else {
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

  const rowGap = Math.max(0, Number(settings.rowGap) || 0);
  uiDom.panelEl.style.gap = rowGap + "px";
  if (settings.order === "trans-top") {
    uiDom.overlay.classList.add("ytds-trans-top");
    uiDom.overlay.classList.remove("ytds-orig-top");
  } else {
    uiDom.overlay.classList.add("ytds-orig-top");
    uiDom.overlay.classList.remove("ytds-trans-top");
  }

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
  if (uiDom.overlay) { uiDom.overlay.remove(); uiDom.overlay = null; }
  uiDom.panelEl = null;
  uiDom.origEl = null;
  uiDom.transEl = null;
}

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
