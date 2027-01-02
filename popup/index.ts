// popup/index.ts
// Loads/saves settings to chrome.storage.sync; content modules apply them live.

import {
  DEFAULTS,
  inferAiProviderType,
  normalizeAiBaseUrl,
  normalizeAiContextCount,
  normalizeAiMaxConcurrency,
  normalizeAiPrefetchBatches,
  normalizeAiProviderType,
  normalizeAiRateLimitRpm,
  normalizeAiRequestItems,
  normalizeTargetLang
} from "../shared/core.ts";
import {
  AI_CHANNEL_GLOSSARY_REVISION_KEY,
  AI_CHANNEL_GLOSSARY_STORE_KEY,
  AI_GLOSSARY_DISTILLED_VIDEOS_KEY,
  AI_TOPIC_GLOSSARY_STORE_KEY,
  AI_VIDEO_TOPICS_CACHE_KEY
} from "../shared/context-metadata.ts";
import {
  $,
  AI_CONFIG_PROFILE_STORE_KEY,
  POPUP_LIVE_STYLE_KEYS,
  cancelPendingSyncPatch,
  flushSyncPatch,
  getActiveTab,
  popupState,
  sendToTab,
  setKey,
  t,
  writeSyncSerialized
} from "./state.ts";
import {
  allocateNextAiRevision,
  cancelPendingAiExtraBodySave,
  flushPendingPopupEditsSync,
  initializeAiConfigProfiles,
  loadCurrentAiApiKey,
  loadCurrentAiExtraBody,
  rehydratePopupUi,
  serializeAiProfileMutation
} from "./ai-profiles.ts";
import {
  paintAiConfigProfileManager,
  setAiProfileMenuOpen,
  wireAiConfigProfileManager
} from "./profile-menu.ts";
import { normalizeBackupSettings } from "./config-transfer.ts";
import {
  clearAiSessionStatus,
  refreshEngineStatus,
  updateProviderPlaceholders,
  wireAiConnectionControls
} from "./ai-controls.ts";
import {
  bindChannelGlossaryUI,
  loadChannelGlossaries,
  updateActiveTabChannel,
  wireChannelGlossaryControls
} from "./channel-glossary.ts";
import {
  onExportClick,
  paintAiTokenUsage,
  refreshAiTokenUsage,
  wireToolsControls
} from "./tools.ts";

let captionTrackRefreshSerial = 0;
let captionTrackRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let captionTrackRefreshActive = false;
let captionTrackRefreshInFlight = false;
let lastOriginalTrackOptionsKey = "";
let lastTranslationTrackOptionsKey = "";
let lastCaptionTrackPaintKey = "";
let captionTrackRefreshIntervalMs = 350;
const CAPTION_TRACK_REFRESH_FAST_MS = 350;
const CAPTION_TRACK_REFRESH_IDLE_MS = 2500;

// Walk the DOM once and fill every data-i18n* attribute. Only overwrite when
// the looked-up message is non-empty, so a missing key leaves the hardcoded
// fallback text in place.
function applyI18n(): void {
  // Keep the document language in sync with the actual UI locale so screen
  // readers / hyphenation match the rendered text (default_locale is "en").
  try {
    const ui = chrome.i18n && chrome.i18n.getUILanguage();
    if (ui) document.documentElement.lang = ui;
  } catch (_e) { /* ignore */ }
  document.querySelectorAll("[data-i18n]").forEach((node) => {
    const el = node as HTMLElement;
    const m = t(el.dataset.i18n || "", "");
    if (m) el.textContent = m;
  });
  document.querySelectorAll("[data-i18n-title]").forEach((node) => {
    const el = node as HTMLElement;
    const m = t(el.getAttribute("data-i18n-title") || "", "");
    if (m) el.title = m;
  });
  document.querySelectorAll("[data-i18n-aria]").forEach((node) => {
    const el = node as HTMLElement;
    const m = t(el.getAttribute("data-i18n-aria") || "", "");
    if (m) el.setAttribute("aria-label", m);
  });
  document.querySelectorAll("[data-i18n-placeholder]").forEach((node) => {
    const el = node as HTMLInputElement;
    const m = t(el.getAttribute("data-i18n-placeholder") || "", "");
    if (m) el.placeholder = m;
  });
}

// per-line key prefixing so one set of controls edits either line.
const LINE = {
  trans: {
    show: "showTranslation", font: "transFont", size: "transSize", fullscreenSize: "transFullscreenSize",
    color: "transColor", bg: "transBg", bgOpacity: "transBgOpacity",
    stroke: "transStroke", strokeOpacity: "transStrokeOpacity", strokeWidth: "transStrokeWidth"
  },
  orig: {
    show: "showOriginal", font: "origFont", size: "origSize", fullscreenSize: "origFullscreenSize",
    color: "origColor", bg: "origBg", bgOpacity: "origBgOpacity",
    stroke: "origStroke", strokeOpacity: "origStrokeOpacity", strokeWidth: "origStrokeWidth"
  }
} as const;

// ---- segmented controls --------------------------------------------------
function paintSegs(): void {
  document.querySelectorAll("#order button").forEach((node) => {
    const b = node as HTMLElement;
    const on = b.dataset.val === popupState.settings.order;
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", String(on)); // expose state to screen readers
  });
}

// ---- export (SRT download) -----------------------------------------------
// The export variant is a transient choice (not persisted, so it stays out of
// the shared DEFAULTS contract between popup and content scripts).
export function paintExportSeg(): void {
  document.querySelectorAll("#exportVariant button").forEach((node) => {
    const b = node as HTMLElement;
    const on = b.dataset.val === popupState.exportVariant;
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", String(on));
  });
  const button = $<HTMLButtonElement>("exportBtn");
  if (button && !button.disabled) {
    button.textContent = popupState.exportVariant === "timed"
      ? t("exportJson3", "下载逐词时间字幕（JSON3）") : t("exportSrt", "下载 SRT 字幕");
  }
}

function normalizedLanguageCode(value: unknown): string {
  return String(value || "").trim().replace(/_/g, "-").toLowerCase();
}

function isLanguageCodeLabel(label: string, languageCode: string): boolean {
  const left = normalizedLanguageCode(label);
  const right = normalizedLanguageCode(languageCode);
  if (!left || !right || !/^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,2}$/.test(left) ||
      !/^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,2}$/.test(right)) return false;
  return left === right || left.split("-")[0] === right.split("-")[0];
}

function displayLanguageName(languageCode: string): string {
  let locale = "en";
  try {
    locale = chrome.i18n && typeof chrome.i18n.getUILanguage === "function"
      ? chrome.i18n.getUILanguage() || locale : locale;
  } catch (_e) { /* use the stable English fallback */ }
  try {
    if (typeof Intl !== "undefined" && typeof Intl.DisplayNames === "function") {
      const display = new Intl.DisplayNames([locale], { type: "language" }).of(languageCode);
      if (display) return display;
    }
  } catch (_e) { /* use the language code when the runtime lacks DisplayNames */ }
  return languageCode;
}

function fallbackCaptionTrackLabel(languageCode: string, kind: "asr" | "manual"): string {
  const language = displayLanguageName(languageCode);
  return kind === "asr"
    ? t("captionTrackAutoGenerated", `${language} (auto-generated)`, [language])
    : language;
}

interface SafeCaptionTrack {
  id: string;
  languageCode: string;
  label: string;
  kind: "asr" | "manual";
}

export function safeCaptionTrack(value: unknown): SafeCaptionTrack | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const id = String(raw.id || "").trim().slice(0, 160);
  const languageCode = String(raw.languageCode || "").trim().slice(0, 24);
  const kind: "asr" | "manual" = raw.kind === "asr" ? "asr" : "manual";
  const rawLabel = String(raw.label || "").replace(/\s+/g, " ").trim().slice(0, 120);
  const label = rawLabel && !isLanguageCodeLabel(rawLabel, languageCode)
    ? rawLabel : fallbackCaptionTrackLabel(languageCode, kind);
  if (!id || !/^[A-Za-z0-9._:-]+$/.test(id) ||
      !/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$/.test(languageCode) || !label) return null;
  return { id, languageCode, label, kind };
}

interface CaptionTrackResponse {
  ok?: boolean;
  tracks?: unknown[];
  selectedTrackId?: string;
  preferredTrackId?: string;
  selectedTranslationTrackId?: string;
  channelId?: string;
  channelName?: string;
  videoTitle?: string;
  notYoutube?: boolean;
}

export function paintCaptionTrackOptions(response: CaptionTrackResponse | null | undefined): void {
  const select = $<HTMLSelectElement>("captionTrackSelect");
  const translationSelect = $<HTMLSelectElement>("translationTrackSelect");
  const hint = $("captionTrackHint");
  if (!select || !translationSelect || !hint) return;
  const tracks = Array.isArray(response && response.tracks)
    ? response!.tracks!.map(safeCaptionTrack).filter((v): v is SafeCaptionTrack => v !== null).slice(0, 100)
    : [];
  const notYoutube = Boolean(response && response.notYoutube) && tracks.length === 0;
  const wanted = String((response && response.selectedTrackId) || "auto");
  const preferredTrackId = String((response && response.preferredTrackId) || "");
  const displayedTrackId = wanted === "auto" ? preferredTrackId : wanted;
  const wantedTranslation = String((response && response.selectedTranslationTrackId) || "ai");
  const optionsKey = JSON.stringify([tracks.map((track) => [track.id, track.label]), notYoutube]);
  const paintKey = JSON.stringify([optionsKey, displayedTrackId, wantedTranslation]);
  if (paintKey === lastCaptionTrackPaintKey) return;
  lastCaptionTrackPaintKey = paintKey;
  if (optionsKey !== lastOriginalTrackOptionsKey) {
    lastOriginalTrackOptionsKey = optionsKey;
    const originalOptions: HTMLOptionElement[] = [];
    for (const track of tracks) {
      const originalOption = document.createElement("option");
      originalOption.value = track.id;
      originalOption.textContent = track.label;
      originalOptions.push(originalOption);
    }
    if (originalOptions.length) {
      select.replaceChildren(...originalOptions);
    } else {
      const placeholder = document.createElement("option");
      placeholder.value = "";
      placeholder.textContent = notYoutube
        ? t("captionTrackUnavailable", "未检测到视频")
        : t("captionTrackLoadingShort", "读取中…");
      placeholder.disabled = true;
      placeholder.selected = true;
      select.replaceChildren(placeholder);
    }
  }
  if (optionsKey !== lastTranslationTrackOptionsKey) {
    lastTranslationTrackOptionsKey = optionsKey;
    const ai = document.createElement("option");
    ai.value = "ai";
    ai.textContent = t("translationTrackAi", "AI 翻译");
    const translationOptions: HTMLOptionElement[] = [ai];
    for (const track of tracks) {
      const translationOption = document.createElement("option");
      translationOption.value = track.id;
      translationOption.textContent = track.label;
      translationOptions.push(translationOption);
    }
    translationSelect.replaceChildren(...translationOptions);
  }
  select.disabled = tracks.length === 0;
  translationSelect.disabled = notYoutube;
  const fallbackTrackId = tracks.length ? tracks[0].id : "";
  select.value = tracks.some((track) => track.id === displayedTrackId)
    ? displayedTrackId : fallbackTrackId;
  translationSelect.value = wantedTranslation === "ai" ||
      tracks.some((track) => track.id === wantedTranslation)
    ? wantedTranslation : "ai";
  if (tracks.length) {
    hint.textContent = "";
    hint.hidden = true;
  } else {
    hint.textContent = notYoutube
      ? t("captionTrackNotYoutube", "仅在 YouTube 视频页可用")
      : t("captionTrackLoading", "正在读取字幕轨…");
    hint.hidden = false;
  }
  hint.classList.remove("warn");
}

export function stopCaptionTrackRefresh(): void {
  captionTrackRefreshActive = false;
  captionTrackRefreshSerial++;
  if (captionTrackRefreshTimer) {
    clearTimeout(captionTrackRefreshTimer);
    captionTrackRefreshTimer = null;
  }
}

function scheduleCaptionTrackRefresh(): void {
  if (!captionTrackRefreshActive || captionTrackRefreshTimer) return;
  captionTrackRefreshTimer = setTimeout(() => {
    captionTrackRefreshTimer = null;
    void refreshCaptionTracks();
  }, captionTrackRefreshIntervalMs);
}

export function startCaptionTrackRefresh(): void {
  captionTrackRefreshActive = true;
  captionTrackRefreshIntervalMs = CAPTION_TRACK_REFRESH_FAST_MS;
  if (!captionTrackRefreshInFlight && !captionTrackRefreshTimer) void refreshCaptionTracks();
}

export async function refreshCaptionTracks(): Promise<void> {
  if (!captionTrackRefreshActive || captionTrackRefreshInFlight) return;
  const serial = ++captionTrackRefreshSerial;
  captionTrackRefreshInFlight = true;
  try {
    const tab = await getActiveTab();
    const response = tab && tab.id != null
      ? await sendToTab<CaptionTrackResponse>(tab.id, { type: "getCaptionTracks" }) : null;
    if (serial !== captionTrackRefreshSerial || !captionTrackRefreshActive) return;
    if (response && response.ok) {
      paintCaptionTrackOptions(response);
      updateActiveTabChannel(response.channelId, response.channelName);
      const hasTracks = Array.isArray(response.tracks) && response.tracks.length > 0;
      captionTrackRefreshIntervalMs = hasTracks
        ? CAPTION_TRACK_REFRESH_IDLE_MS : CAPTION_TRACK_REFRESH_FAST_MS;
    } else {
      paintCaptionTrackOptions({ tracks: [], selectedTrackId: "auto", notYoutube: true });
      updateActiveTabChannel("", "");
      captionTrackRefreshIntervalMs = CAPTION_TRACK_REFRESH_IDLE_MS;
    }
  } finally {
    captionTrackRefreshInFlight = false;
    if (captionTrackRefreshActive) scheduleCaptionTrackRefresh();
  }
}

function activateWorkspace(workspace: string, scrollToTop: boolean): void {
  const allowed = new Set(["translation", "display", "tools"]);
  popupState.activeWorkspace = (allowed.has(workspace) ? workspace : "translation") as "translation" | "display" | "tools";
  document.querySelectorAll("[data-workspace-panel]").forEach((node) => {
    const panel = node as HTMLElement;
    panel.hidden = panel.dataset.workspacePanel !== popupState.activeWorkspace;
  });
  document.querySelectorAll(".workspace-tab").forEach((node) => {
    const button = node as HTMLElement;
    const on = button.dataset.workspace === popupState.activeWorkspace;
    button.classList.toggle("on", on);
    button.setAttribute("aria-pressed", String(on));
  });
  const footer = $("toolsFooter");
  if (footer) footer.hidden = popupState.activeWorkspace !== "tools";
  if (popupState.activeWorkspace === "tools") {
    void refreshAiTokenUsage();
  }
  if (scrollToTop) {
    document.documentElement.scrollTop = 0;
    document.body.scrollTop = 0;
  }
}

if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "session" && changes.ytdsAiTokenUsageV1) {
      paintAiTokenUsage(changes.ytdsAiTokenUsageV1.newValue);
    }
    if (area === "session" && changes.ytdsAiStatus) {
      void refreshEngineStatus();
    }
    if (area === "sync" && changes.aiExtraBodyRevision) {
      const rawRev = changes.aiExtraBodyRevision.newValue;
      const nextRev = typeof rawRev === "number" || (typeof rawRev === "string" && rawRev.trim() !== "")
        ? Number(rawRev) : NaN;
      if (Number.isFinite(nextRev) && nextRev > (Number(popupState.settings.aiExtraBodyRevision) || 0)) {
        popupState.settings.aiExtraBodyRevision = Math.floor(nextRev);
      }
    }
  });
}

// ---- per-line tab editor -------------------------------------------------
function bindLineControls(): void {
  const m = LINE[popupState.activeLine];
  const state = popupState.settings;
  const setVal = (id: string, val: unknown) => {
    const el = $<HTMLInputElement>(id);
    if (el) el.value = String(val);
  };
  const setText = (id: string, val: string) => {
    const el = $(id);
    if (el) el.textContent = val;
  };
  const lineShow = $<HTMLInputElement>("lineShow");
  if (lineShow) lineShow.checked = !!state[m.show];
  setVal("lineFont", state[m.font]);
  setVal("lineSize", state[m.size]);
  setText("lineSizeV", `${state[m.size]}px`);
  setVal("lineFullscreenSize", state[m.fullscreenSize]);
  setText("lineFullscreenSizeV", `${state[m.fullscreenSize]}px`);
  setVal("lineColor", state[m.color]);
  setVal("lineBg", state[m.bg]);
  setVal("lineStroke", state[m.stroke]);
  setVal("lineBgOpacity", state[m.bgOpacity]);
  setText("lineBgOpacityV", Math.round(Number(state[m.bgOpacity]) * 100) + "%");
  setVal("lineStrokeOpacity", state[m.strokeOpacity]);
  setText("lineStrokeOpacityV", Math.round(Number(state[m.strokeOpacity]) * 100) + "%");
  setVal("lineStrokeWidth", state[m.strokeWidth]);
  setText("lineStrokeWidthV", Number(state[m.strokeWidth]).toFixed(1) + "px");

  let activeTabId = "";
  document.querySelectorAll("#lineTabs .tab").forEach((node) => {
    const b = node as HTMLElement;
    const on = b.dataset.line === popupState.activeLine;
    b.classList.toggle("on", on);
    b.setAttribute("aria-selected", String(on)); // expose tab state to screen readers
    b.tabIndex = on ? 0 : -1;
    if (on) activeTabId = b.id;
  });
  // point the panel at whichever tab is now active
  const panel = $("lineEditor");
  if (panel && activeTabId) panel.setAttribute("aria-labelledby", activeTabId);
}

// ---- bind whole UI from state -------------------------------------------
export function bindUI(): void {
  const state = popupState.settings;
  const setVal = (id: string, val: unknown) => {
    const el = $<HTMLInputElement>(id);
    if (el) el.value = String(val);
  };
  const debugEl = $<HTMLInputElement>("debugEnabled");
  if (debugEl) debugEl.checked = !!state.debugEnabled;
  setVal("targetLang", state.targetLang);
  setVal("aiProviderType", state.aiProviderType);
  updateProviderPlaceholders(state.aiProviderType);
  setVal("aiBaseUrl", state.aiBaseUrl);
  $("aiBaseUrl")?.setAttribute("aria-invalid", "false");
  setVal("aiModel", state.aiModel);
  $("aiModel")?.setAttribute("aria-invalid", "false");
  setVal("aiContextPast", state.aiContextPast);
  setVal("aiContextFuture", state.aiContextFuture);
  setVal("aiPrefetchBatches", state.aiPrefetchBatches);
  setVal("aiRequestItems", state.aiRequestItems);
  setVal("aiRateLimitRpm", state.aiRateLimitRpm);
  setVal("aiMaxConcurrency", state.aiMaxConcurrency);
  setVal("rowGap", state.rowGap);
  const rowGapV = $("rowGapV");
  if (rowGapV) rowGapV.textContent = `${state.rowGap}px`;
  paintSegs();
  paintExportSeg();
  paintAiConfigProfileManager();
  bindChannelGlossaryUI();
  bindLineControls();
  activateWorkspace(popupState.activeWorkspace, false);
}

// ---- wire events ---------------------------------------------------------
function wire(): void {
  wireAiConfigProfileManager();
  document.querySelectorAll(".workspace-tab").forEach((node) => {
    const button = node as HTMLElement;
    button.addEventListener("click", () => {
      activateWorkspace(button.dataset.workspace || "translation", true);
      if (button.dataset.workspace === "translation") startCaptionTrackRefresh();
      else stopCaptionTrackRefresh();
    });
  });
  wireAiConnectionControls();
  wireChannelGlossaryControls();
  wireToolsControls();

  // segmented: order
  document.querySelectorAll("#order button").forEach((node) => {
    const b = node as HTMLElement;
    b.addEventListener("click", () => { setKey("order", b.dataset.val); paintSegs(); });
  });

  $<HTMLSelectElement>("captionTrackSelect")?.addEventListener("change", async (e: Event) => {
    captionTrackRefreshSerial++;
    const select = e.target as HTMLSelectElement;
    const tab = await getActiveTab();
    if (tab && tab.id != null) {
      const resp = await sendToTab<CaptionTrackResponse>(tab.id, { type: "setCaptionTrack", trackId: select.value });
      if (resp && resp.ok) {
        paintCaptionTrackOptions(resp);
      } else {
        lastCaptionTrackPaintKey = "";
        void refreshCaptionTracks();
      }
    }
  });
  $<HTMLSelectElement>("translationTrackSelect")?.addEventListener("change", async (e: Event) => {
    captionTrackRefreshSerial++;
    const select = e.target as HTMLSelectElement;
    const tab = await getActiveTab();
    if (tab && tab.id != null) {
      const resp = await sendToTab<CaptionTrackResponse>(tab.id, { type: "setTranslationTrack", trackId: select.value });
      if (resp && resp.ok) {
        paintCaptionTrackOptions(resp);
      } else {
        lastCaptionTrackPaintKey = "";
        void refreshCaptionTracks();
      }
    }
  });

  // row gap
  $<HTMLInputElement>("rowGap")?.addEventListener("input", (e: Event) => {
    const input = e.target as HTMLInputElement;
    const label = $("rowGapV");
    if (label) label.textContent = input.value + "px";
    setKey("rowGap", +input.value, true);
  });

  // tabs
  const lineTabs = $("lineTabs");
  document.querySelectorAll("#lineTabs .tab").forEach((node) => {
    const b = node as HTMLElement;
    b.addEventListener("click", () => {
      popupState.activeLine = b.dataset.line === "orig" ? "orig" : "trans";
      bindLineControls();
    });
  });
  if (lineTabs) {
    lineTabs.addEventListener("keydown", (e: KeyboardEvent) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      const buttons = Array.from(lineTabs.querySelectorAll(".tab")) as HTMLElement[];
      const index = buttons.indexOf(document.activeElement as HTMLElement);
      if (index < 0 || buttons.length < 2) return;
      e.preventDefault();
      const target = buttons[(index + (e.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length];
      popupState.activeLine = target.dataset.line === "orig" ? "orig" : "trans";
      bindLineControls();
      target.focus();
    });
  }

  // per-line controls write to the ACTIVE line's keys
  $<HTMLInputElement>("lineShow")?.addEventListener("change", (e: Event) =>
    setKey(LINE[popupState.activeLine].show, (e.target as HTMLInputElement).checked));
  $<HTMLSelectElement>("lineFont")?.addEventListener("change", (e: Event) =>
    setKey(LINE[popupState.activeLine].font, (e.target as HTMLSelectElement).value));
  $<HTMLInputElement>("lineSize")?.addEventListener("input", (e: Event) => {
    const v = (e.target as HTMLInputElement).value;
    const el = $("lineSizeV");
    if (el) el.textContent = v + "px";
    setKey(LINE[popupState.activeLine].size, +v, true);
  });
  $<HTMLInputElement>("lineFullscreenSize")?.addEventListener("input", (e: Event) => {
    const v = (e.target as HTMLInputElement).value;
    const el = $("lineFullscreenSizeV");
    if (el) el.textContent = v + "px";
    setKey(LINE[popupState.activeLine].fullscreenSize, +v, true);
  });
  $<HTMLInputElement>("lineColor")?.addEventListener("input", (e: Event) =>
    setKey(LINE[popupState.activeLine].color, (e.target as HTMLInputElement).value, true));
  $<HTMLInputElement>("lineBg")?.addEventListener("input", (e: Event) =>
    setKey(LINE[popupState.activeLine].bg, (e.target as HTMLInputElement).value, true));
  $<HTMLInputElement>("lineStroke")?.addEventListener("input", (e: Event) =>
    setKey(LINE[popupState.activeLine].stroke, (e.target as HTMLInputElement).value, true));
  $<HTMLInputElement>("lineBgOpacity")?.addEventListener("input", (e: Event) => {
    const v = (e.target as HTMLInputElement).value;
    const el = $("lineBgOpacityV");
    if (el) el.textContent = Math.round(+v * 100) + "%";
    setKey(LINE[popupState.activeLine].bgOpacity, +v, true);
  });
  $<HTMLInputElement>("lineStrokeOpacity")?.addEventListener("input", (e: Event) => {
    const v = (e.target as HTMLInputElement).value;
    const el = $("lineStrokeOpacityV");
    if (el) el.textContent = Math.round(+v * 100) + "%";
    setKey(LINE[popupState.activeLine].strokeOpacity, +v, true);
  });
  $<HTMLInputElement>("lineStrokeWidth")?.addEventListener("input", (e: Event) => {
    const v = (e.target as HTMLInputElement).value;
    const el = $("lineStrokeWidthV");
    if (el) el.textContent = (+v).toFixed(1) + "px";
    setKey(LINE[popupState.activeLine].strokeWidth, +v, true);
  });

  ["rowGap", "lineSize", "lineFullscreenSize", "lineColor", "lineBg", "lineStroke",
    "lineBgOpacity", "lineStrokeOpacity", "lineStrokeWidth"].forEach((id) =>
    $(id)?.addEventListener("change", () => { flushSyncPatch().catch(() => {}); }));

  // export (SRT download)
  document.querySelectorAll("#exportVariant button").forEach((node) => {
    const b = node as HTMLElement;
    b.addEventListener("click", () => {
      popupState.exportVariant = (b.dataset.val || "bi") as "bi" | "orig" | "trans" | "timed";
      paintExportSeg();
    });
  });
  $("exportBtn")?.addEventListener("click", () => { void onExportClick(); });

  // reset all
  $("reset")?.addEventListener("click", () => {
    const resetBtn = $<HTMLButtonElement>("reset");
    if (resetBtn && resetBtn.disabled) return;
    if (!confirm(t("resetConfirm", "重置将恢复全部默认设置，并清除已保存的配置方案与 API 密钥。确定继续吗？"))) {
      return;
    }
    if (resetBtn) resetBtn.disabled = true;
    void serializeAiProfileMutation(async () => {
      popupState.aiDomHydrating = true;
      try {
        cancelPendingSyncPatch();
        cancelPendingAiExtraBodySave();
        await Promise.all([
          flushSyncPatch().catch(() => {}),
          popupState.aiExtraBodySavePending.catch(() => {}),
          popupState.aiConfigProfilePersist.catch(() => {})
        ]);
        popupState.aiProfileRenameActive = false;
        setAiProfileMenuOpen(false);
        const revision = await allocateNextAiRevision();
        popupState.settings = { ...DEFAULTS, aiExtraBodyRevision: revision };
        await chrome.storage.local.remove([
          "aiApiKeys", "aiExtraBodyProfiles", AI_CONFIG_PROFILE_STORE_KEY,
          AI_CHANNEL_GLOSSARY_STORE_KEY, AI_TOPIC_GLOSSARY_STORE_KEY,
          AI_GLOSSARY_DISTILLED_VIDEOS_KEY, AI_VIDEO_TOPICS_CACHE_KEY
        ]);
        try {
          const revGot = (await chrome.storage.local.get({ [AI_CHANNEL_GLOSSARY_REVISION_KEY]: null })) as Record<string, unknown>;
          const prev = revGot && revGot[AI_CHANNEL_GLOSSARY_REVISION_KEY] as { rev?: unknown } | null | undefined;
          const prevRev = Math.max(0, Number(prev && prev.rev) || 0);
          await chrome.storage.local.set({
            [AI_CHANNEL_GLOSSARY_REVISION_KEY]: { rev: prevRev + 1, channelId: "", source: "reset", at: Date.now() }
          });
        } catch (_e) { /* ignore */ }
        await writeSyncSerialized(popupState.settings);
        await clearAiSessionStatus();
        popupState.aiConfigProfileReady = false;
        await rehydratePopupUi(undefined, () => loadChannelGlossaries({}));
      } finally {
        popupState.aiDomHydrating = false;
        if (resetBtn) resetBtn.disabled = false;
      }
    });
  });
}

// ---- boot ----------------------------------------------------------------
export function bootPopup(): void {
  popupState.aiDomHydrating = true;
  applyI18n(); // localize static markup before first paint
  window.addEventListener("pagehide", () => {
    stopCaptionTrackRefresh();
    flushPendingPopupEditsSync();
    void flushSyncPatch();
  });
  chrome.storage.sync.get(null, (got) => {
    const raw = (chrome.runtime && chrome.runtime.lastError) || !got ? {} : got;
    const state = { ...DEFAULTS, ...raw };
    state.targetLang = normalizeTargetLang(state.targetLang);
    state.aiBaseUrl = normalizeAiBaseUrl(state.aiBaseUrl) || DEFAULTS.aiBaseUrl;
    state.aiProviderType = normalizeAiProviderType(
      raw.aiProviderType,
      inferAiProviderType(state.aiBaseUrl)
    );
    state.aiModel = String(state.aiModel || "").trim() || DEFAULTS.aiModel;
    state.aiContextPast = normalizeAiContextCount(state.aiContextPast, DEFAULTS.aiContextPast);
    state.aiContextFuture = normalizeAiContextCount(state.aiContextFuture, DEFAULTS.aiContextFuture);
    state.aiPrefetchBatches = normalizeAiPrefetchBatches(state.aiPrefetchBatches);
    state.aiRequestItems = normalizeAiRequestItems(state.aiRequestItems, DEFAULTS.aiRequestItems);
    state.aiRateLimitRpm = normalizeAiRateLimitRpm(state.aiRateLimitRpm, DEFAULTS.aiRateLimitRpm);
    state.aiMaxConcurrency = normalizeAiMaxConcurrency(state.aiMaxConcurrency, DEFAULTS.aiMaxConcurrency);
    const normalizedDisplay = normalizeBackupSettings(state);
    for (const key of POPUP_LIVE_STYLE_KEYS) state[key] = normalizedDisplay[key];
    popupState.settings = state;

    chrome.storage.local.get({
      aiApiKeys: {}, aiExtraBodyProfiles: {},
      [AI_CONFIG_PROFILE_STORE_KEY]: null,
      [AI_CHANNEL_GLOSSARY_STORE_KEY]: {},
      [AI_TOPIC_GLOSSARY_STORE_KEY]: {}
    }, async (localGot) => {
      try {
        const local = (chrome.runtime && chrome.runtime.lastError) || !localGot ? {} : localGot;
        await initializeAiConfigProfiles(local);
        await loadChannelGlossaries(local);
        bindUI();
        await Promise.all([loadCurrentAiApiKey(), loadCurrentAiExtraBody()]);
      } finally {
        popupState.aiDomHydrating = false;
      }
      wire();
      startCaptionTrackRefresh();
      void refreshEngineStatus();
      void refreshAiTokenUsage();
    });
  });
}

if (typeof document !== "undefined" && typeof chrome !== "undefined" && chrome.storage && chrome.storage.sync) {
  bootPopup();
}
