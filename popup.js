// popup.js
// Loads/saves settings to chrome.storage.sync; content modules apply them live.
"use strict";

// ---- shared settings model (MUST match shared/core.js DEFAULTS) ----------
const DEFAULTS = YTDS_SHARED.DEFAULTS;

const $ = (id) => document.getElementById(id);
let state = { ...DEFAULTS };

let activeLine = "trans";        // which line the tab editor is bound to
let activeWorkspace = "translation"; // translation | display | tools
let exportVariant = "bi";        // export content: "bi" | "orig" | "trans" | "timed" (local, not stored)
let captionTrackRefreshSerial = 0;
let captionTrackRefreshTimer = null;
let captionTrackRefreshActive = false;
let captionTrackRefreshInFlight = false;
let lastOriginalTrackOptionsKey = "";
let lastTranslationTrackOptionsKey = "";
let lastCaptionTrackPaintKey = "";
const CAPTION_TRACK_REFRESH_INTERVAL_MS = 350;
const POPUP_LIVE_STYLE_KEYS = new Set([
  "order", "rowGap", "position", "posMode", "posXpct", "posYpct",
  "showOriginal", "origFont", "origSize", "origFullscreenSize", "origColor", "origBg",
  "origBgOpacity", "origStroke", "origStrokeOpacity", "origStrokeWidth",
  "showTranslation", "transFont", "transSize", "transFullscreenSize", "transColor", "transBg",
  "transBgOpacity", "transStroke", "transStrokeOpacity", "transStrokeWidth"
]);

// ---- i18n ----------------------------------------------------------------
// Safe wrapper: returns the localized message, or the fallback if the key is
// missing/empty so the hardcoded markup keeps working in any environment.
function t(key, fallback, substitutions) {
  try {
    const m = chrome.i18n && (substitutions === undefined
      ? chrome.i18n.getMessage(key) : chrome.i18n.getMessage(key, substitutions));
    if (m) return m;
  } catch (_e) { /* ignore */ }
  return fallback;
}

// Walk the DOM once and fill every data-i18n* attribute. Only overwrite when
// the looked-up message is non-empty, so a missing key leaves the hardcoded
// fallback text in place.
function applyI18n() {
  // Keep the document language in sync with the actual UI locale so screen
  // readers / hyphenation match the rendered text (default_locale is "en").
  try {
    const ui = chrome.i18n && chrome.i18n.getUILanguage();
    if (ui) document.documentElement.lang = ui;
  } catch (_e) { /* ignore */ }
  document.querySelectorAll("[data-i18n]").forEach((el) => {
    const m = t(el.dataset.i18n, "");
    if (m) el.textContent = m;
  });
  document.querySelectorAll("[data-i18n-title]").forEach((el) => {
    const m = t(el.getAttribute("data-i18n-title"), "");
    if (m) el.title = m;
  });
  document.querySelectorAll("[data-i18n-aria]").forEach((el) => {
    const m = t(el.getAttribute("data-i18n-aria"), "");
    if (m) el.setAttribute("aria-label", m);
  });
}

// per-line key prefixing so one set of controls edits either line.
// The per-tab "show this line" label is resolved live via t() in
// bindLineControls so it follows the active locale.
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
};

// ---- persistence ---------------------------------------------------------
let pendingSyncPatch = {};
let syncSaveTimer = null;
let pendingLivePatch = {};
let livePatchTimer = null;

function cancelPendingSyncPatch() {
  if (syncSaveTimer) { clearTimeout(syncSaveTimer); syncSaveTimer = null; }
  pendingSyncPatch = {};
  if (livePatchTimer) { clearTimeout(livePatchTimer); livePatchTimer = null; }
  pendingLivePatch = {};
}

function flushSyncPatch() {
  if (syncSaveTimer) { clearTimeout(syncSaveTimer); syncSaveTimer = null; }
  const patch = pendingSyncPatch;
  pendingSyncPatch = {};
  return Object.keys(patch).length
    ? chrome.storage.sync.set(patch)
    : Promise.resolve();
}

function pushLivePatch(key, val) {
  pendingLivePatch[key] = val;
  if (livePatchTimer) return;
  livePatchTimer = setTimeout(async () => {
    livePatchTimer = null;
    const patch = pendingLivePatch;
    pendingLivePatch = {};
    const tab = await getActiveTab();
    if (tab && tab.id != null) await sendToTab(tab.id, { type: "settingsPatch", patch });
  }, 0);
}

function setKey(key, val, continuous) {
  state[key] = val;
  if (POPUP_LIVE_STYLE_KEYS.has(key)) pushLivePatch(key, val);
  if (continuous) {
    pendingSyncPatch[key] = val;
    if (syncSaveTimer) clearTimeout(syncSaveTimer);
    syncSaveTimer = setTimeout(flushSyncPatch, 180);
  } else {
    pendingSyncPatch[key] = val;
    flushSyncPatch();
  }
}

// ---- segmented controls --------------------------------------------------
function paintSegs() {
  document.querySelectorAll("#order button").forEach((b) => {
    const on = b.dataset.val === state.order;
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", String(on)); // expose state to screen readers
  });
}

// ---- export (SRT download) -----------------------------------------------
// The export variant is a transient choice (not persisted, so it stays out of
// the shared DEFAULTS contract between popup and content scripts).
function paintExportSeg() {
  document.querySelectorAll("#exportVariant button").forEach((b) => {
    const on = b.dataset.val === exportVariant;
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", String(on));
  });
  const button = $("exportBtn");
  if (button && !button.disabled) {
    button.textContent = exportVariant === "timed"
      ? t("exportJson3", "下载逐词时间字幕（JSON3）") : t("exportSrt", "下载 SRT 字幕");
  }
}

// Active tab id only — the tab id needs no "tabs" permission. We avoid reading
// tab.url (which would) and instead detect a non-YouTube page by a null reply
// from sendToTab (no content script there to answer).
function getActiveTab() {
  return new Promise((resolve) => {
    try {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (chrome.runtime.lastError) { resolve(null); return; }
        resolve(tabs && tabs[0]);
      });
    } catch (_e) { resolve(null); }
  });
}

function sendToTab(tabId, msg) {
  return new Promise((resolve) => {
    try {
      chrome.tabs.sendMessage(tabId, msg, (resp) => {
        if (chrome.runtime.lastError) { resolve(null); return; }   // no content script
        resolve(resp);
      });
    } catch (_e) { resolve(null); }
  });
}

function normalizedLanguageCode(value) {
  return String(value || "").trim().replace(/_/g, "-").toLowerCase();
}

function isLanguageCodeLabel(label, languageCode) {
  const left = normalizedLanguageCode(label);
  const right = normalizedLanguageCode(languageCode);
  if (!left || !right || !/^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,2}$/.test(left) ||
      !/^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,2}$/.test(right)) return false;
  return left === right || left.split("-")[0] === right.split("-")[0];
}

function displayLanguageName(languageCode) {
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

function fallbackCaptionTrackLabel(languageCode, kind) {
  const language = displayLanguageName(languageCode);
  return kind === "asr"
    ? t("captionTrackAutoGenerated", `${language} (auto-generated)`, [language])
    : language;
}

function safeCaptionTrack(value) {
  if (!value || typeof value !== "object") return null;
  const id = String(value.id || "").trim().slice(0, 160);
  const languageCode = String(value.languageCode || "").trim().slice(0, 24);
  const kind = value.kind === "asr" ? "asr" : "manual";
  const rawLabel = String(value.label || "").replace(/\s+/g, " ").trim().slice(0, 120);
  const label = rawLabel && !isLanguageCodeLabel(rawLabel, languageCode)
    ? rawLabel : fallbackCaptionTrackLabel(languageCode, kind);
  if (!id || !/^[A-Za-z0-9._:-]+$/.test(id) ||
      !/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$/.test(languageCode) || !label) return null;
  return { id, languageCode, label, kind };
}

function paintCaptionTrackOptions(response) {
  const select = $("captionTrackSelect");
  const translationSelect = $("translationTrackSelect");
  const hint = $("captionTrackHint");
  if (!select || !translationSelect || !hint) return;
  const tracks = Array.isArray(response && response.tracks)
    ? response.tracks.map(safeCaptionTrack).filter(Boolean).slice(0, 100) : [];
  const notYoutube = Boolean(response && response.notYoutube) && tracks.length === 0;
  const wanted = String(response && response.selectedTrackId || "auto");
  const preferredTrackId = String(response && response.preferredTrackId || "");
  const displayedTrackId = wanted === "auto" ? preferredTrackId : wanted;
  const wantedTranslation = String(response && response.selectedTranslationTrackId || "ai");
  const optionsKey = JSON.stringify([tracks.map((track) => [track.id, track.label]), notYoutube]);
  const paintKey = JSON.stringify([optionsKey, displayedTrackId, wantedTranslation]);
  if (paintKey === lastCaptionTrackPaintKey) return;
  lastCaptionTrackPaintKey = paintKey;
  if (optionsKey !== lastOriginalTrackOptionsKey) {
    lastOriginalTrackOptionsKey = optionsKey;
    const originalOptions = [];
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
    const translationOptions = [ai];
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

function stopCaptionTrackRefresh() {
  captionTrackRefreshActive = false;
  captionTrackRefreshSerial++;
  if (captionTrackRefreshTimer) {
    clearTimeout(captionTrackRefreshTimer);
    captionTrackRefreshTimer = null;
  }
}

function scheduleCaptionTrackRefresh() {
  if (!captionTrackRefreshActive || captionTrackRefreshTimer) return;
  captionTrackRefreshTimer = setTimeout(() => {
    captionTrackRefreshTimer = null;
    refreshCaptionTracks();
  }, CAPTION_TRACK_REFRESH_INTERVAL_MS);
}

function startCaptionTrackRefresh() {
  captionTrackRefreshActive = true;
  if (!captionTrackRefreshInFlight && !captionTrackRefreshTimer) refreshCaptionTracks();
}

async function refreshCaptionTracks() {
  if (!captionTrackRefreshActive || captionTrackRefreshInFlight) return;
  const serial = ++captionTrackRefreshSerial;
  captionTrackRefreshInFlight = true;
  try {
    const tab = await getActiveTab();
    const response = tab && tab.id != null
      ? await sendToTab(tab.id, { type: "getCaptionTracks" }) : null;
    if (serial !== captionTrackRefreshSerial || !captionTrackRefreshActive) return;
    if (response && response.ok) {
      paintCaptionTrackOptions(response);
    } else {
      paintCaptionTrackOptions({ tracks: [], selectedTrackId: "auto", notYoutube: true });
    }
  } finally {
    captionTrackRefreshInFlight = false;
    if (captionTrackRefreshActive) scheduleCaptionTrackRefresh();
  }
}

function activateWorkspace(workspace, scrollToTop) {
  const allowed = new Set(["translation", "display", "tools"]);
  activeWorkspace = allowed.has(workspace) ? workspace : "translation";
  document.querySelectorAll("[data-workspace-panel]").forEach((panel) => {
    panel.hidden = panel.dataset.workspacePanel !== activeWorkspace;
  });
  document.querySelectorAll(".workspace-tab").forEach((button) => {
    const on = button.dataset.workspace === activeWorkspace;
    button.classList.toggle("on", on);
    button.setAttribute("aria-pressed", String(on));
  });
  const footer = $("toolsFooter");
  if (footer) footer.hidden = activeWorkspace !== "tools";
  if (scrollToTop) {
    document.documentElement.scrollTop = 0;
    document.body.scrollTop = 0;
  }
}

function sendRuntime(msg) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (resp) => {
        if (chrome.runtime.lastError) { resolve(null); return; }
        resolve(resp);
      });
    } catch (_e) { resolve(null); }
  });
}

function showDebugMsg(text, kind) { showStatusMsg("debugMsg", text, kind); }

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (_e) {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch (_e2) { return false; }
  }
}

async function onCopyDebug() {
  showDebugMsg(t("debugLoading", "正在读取诊断日志…"), null);
  const resp = await sendRuntime({ type: "getDebugLogs" });
  if (!resp || !resp.ok || !resp.logs) {
    showDebugMsg(t("debugEmpty", "暂无诊断日志，请先启用并复现问题。"), "err");
    return;
  }
  const ok = await copyText(resp.logs);
  showDebugMsg(ok ? "" : t("debugCopyFailed", "复制失败，请重试。"), ok ? null : "err");
}

// ---- configuration backup -----------------------------------------------
function setConfigTransferBusy(busy) {
  $("exportConfig").disabled = busy;
  $("importConfig").disabled = busy;
}

async function onExportConfig() {
  setConfigTransferBusy(true);
  showConfigMsg("", null);
  try {
    await flushSyncPatch();
    await flushAiExtraBodySave();
    const backup = await readCurrentConfigBackup();
    const json = JSON.stringify(backup, null, 2) + "\n";
    const blobUrl = URL.createObjectURL(new Blob([json], { type: "application/json" }));
    const link = document.createElement("a");
    const date = backup.exportedAt.slice(0, 10);
    link.href = blobUrl;
    link.download = `captionai-duo-settings-${date}.json`;
    link.click();
    // Revoking in the same task can cancel the download before it starts.
    setTimeout(() => URL.revokeObjectURL(blobUrl), 2000);
    showConfigMsg(t("configExported", "配置已导出。"), "ok");
  } catch (_e) {
    showConfigMsg(t("configExportFailed", "配置导出失败，请重试。"), "err");
  } finally {
    setConfigTransferBusy(false);
  }
}

async function onImportConfigFile(event) {
  const input = event.currentTarget;
  const file = input.files && input.files[0];
  input.value = "";
  if (!file) return;
  setConfigTransferBusy(true);
  showConfigMsg("", null);
  try {
    if (file.size > CONFIG_BACKUP_MAX_BYTES) throw new Error("invalid-size");
    const backup = parseConfigBackupText(await file.text());
    if (!confirm(t(
      "configImportConfirm",
      "导入会替换当前全部设置、配置方案和 API 密钥。确定继续吗？"
    ))) return;
    const restored = await restoreConfigBackup(backup);
    aiProfileRenameActive = false;
    setAiProfileMenuOpen(false);
    state = { ...restored.settings };
    aiConfigProfileReady = false;
    await initializeAiConfigProfiles(restored.local);
    if (typeof clearAiSessionStatus === "function") await clearAiSessionStatus();
    bindUI();
    await Promise.all([loadCurrentAiApiKey(), loadCurrentAiExtraBody()]);
    const apiKeyInput = $("aiApiKey");
    if (apiKeyInput) apiKeyInput.type = "password";
    const toggleApiKey = $("toggleApiKey");
    if (toggleApiKey) toggleApiKey.textContent = t("showApiKey", "显示");
    refreshEngineStatus();
    showConfigMsg(t("configImported", "配置已导入。"), "ok");
  } catch (_e) {
    showConfigMsg(t("configImportFailed", "无法导入：文件不是有效的 CaptionAI Duo 配置备份。"), "err");
  } finally {
    setConfigTransferBusy(false);
  }
}

async function onClearDebug() {
  const resp = await sendRuntime({ type: "clearDebugLogs" });
  showDebugMsg(resp && resp.ok ? "" :
    t("debugClearFailed", "诊断日志清空失败，请重试。"), resp && resp.ok ? null : "err");
}

function showCacheMsg(text, kind) { showStatusMsg("cacheMsg", text, kind); }

function setCacheClearBusy(busy) {
  const videoBtn = $("clearVideoCache");
  const allBtn = $("clearAllCache");
  if (videoBtn) videoBtn.disabled = busy;
  if (allBtn) allBtn.disabled = busy;
}

async function onClearTranslationCache(scope) {
  setCacheClearBusy(true);
  showCacheMsg(t("cacheClearing", "正在清理缓存…"), null);
  try {
    let videoId = "";
    if (scope === "video") {
      const tab = await getActiveTab();
      const tracks = tab && tab.id != null
        ? await sendToTab(tab.id, { type: "getCaptionTracks" }) : null;
      videoId = tracks && tracks.ok ? String(tracks.videoId || "").trim() : "";
      if (!videoId) {
        showCacheMsg(t("cacheNotYoutube", "请在 YouTube 视频页面清理当前视频缓存。"), "err");
        return;
      }
    }
    const resp = await sendRuntime({
      type: "clearTranslationCache",
      scope: scope === "video" ? "video" : "all",
      ...(videoId ? { videoId } : {})
    });
    if (!resp || !resp.ok) {
      showCacheMsg(t("cacheClearFailed", "清理缓存失败，请重试。"), "err");
      return;
    }
    refreshEngineStatus();
    showCacheMsg(
      scope === "video"
        ? t("cacheClearedVideo", "已清理当前视频缓存，正在重新翻译。")
        : t("cacheClearedAll", "已清理全部翻译缓存。"),
      "ok"
    );
  } catch (_e) {
    showCacheMsg(t("cacheClearFailed", "清理缓存失败，请重试。"), "err");
  } finally {
    setCacheClearBusy(false);
  }
}

// ---- Token usage ---------------------------------------------------------
const tokenFormatter = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });
const compactTokenFormatter = new Intl.NumberFormat(undefined, {
  notation: "compact",
  compactDisplay: "short",
  maximumFractionDigits: 1
});

function normalizeTokenCount(value) {
  if (value == null || typeof value === "boolean") return 0;
  if (typeof value === "string" && value.trim() === "") return 0;
  const num = Number(value);
  return Number.isFinite(num) ? Math.max(0, Math.round(num)) : 0;
}

function paintTokenCount(id, value) {
  const count = normalizeTokenCount(value);
  const exact = tokenFormatter.format(count);
  const element = $(id);
  element.textContent = exact.length > 5 ? compactTokenFormatter.format(count) : exact;
  element.title = exact;
  element.setAttribute("aria-label", exact);
}

function paintAiTokenUsage(value) {
  const usage = value && typeof value === "object" ? value : {};
  paintTokenCount("tokenTotal", usage.totalTokens);
  paintTokenCount("tokenInput", usage.promptTokens);
  paintTokenCount("tokenOutput", usage.completionTokens);
  paintTokenCount("tokenCacheHit", usage.cacheHitTokens);
  paintTokenCount("tokenCacheMiss", usage.cacheMissTokens);
  paintTokenCount("tokenReasoning", usage.reasoningTokens);
  paintTokenCount("tokenRequests",
    normalizeTokenCount(usage.reportedRequests) + normalizeTokenCount(usage.unreportedRequests)
  );
}

async function refreshAiTokenUsage() {
  const resp = await sendRuntime({ type: "getAiTokenUsage" });
  if (resp && resp.ok) paintAiTokenUsage(resp.usage);
}

async function onResetTokenUsage() {
  const resp = await sendRuntime({ type: "resetAiTokenUsage" });
  if (resp && resp.ok) paintAiTokenUsage(resp.usage);
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "session" && changes.ytdsAiTokenUsageV1) {
    paintAiTokenUsage(changes.ytdsAiTokenUsageV1.newValue);
  }
  if (area === "sync" && changes.aiExtraBodyRevision) {
    const nextRev = Number(changes.aiExtraBodyRevision.newValue);
    if (Number.isFinite(nextRev) && nextRev > (Number(state.aiExtraBodyRevision) || 0)) {
      state.aiExtraBodyRevision = Math.floor(nextRev);
    }
  }
});

// ---- AI service status line ----------------------------------------------
function showStatusMsg(id, text, kind) {
  const el = $(id);
  if (!el) return;
  el.textContent = text || "";
  el.classList.remove("ok", "err");
  if (kind) el.classList.add(kind);
  el.hidden = !text;
}

function showExportMsg(text, kind) { showStatusMsg("exportMsg", text, kind); }
function showConfigMsg(text, kind) { showStatusMsg("configMsg", text, kind); }

async function onExportClick() {
  const btn = $("exportBtn");
  const label = btn.textContent;
  showExportMsg("", null);
  btn.disabled = true;
  btn.textContent = t("exportWorking", "正在生成…");
  try {
    const tab = await getActiveTab();
    if (!tab || tab.id == null) {
      showExportMsg(t("exportNotYoutube", "请在 YouTube 视频页面使用导出。"), "err");
      return;
    }
    const resp = await sendToTab(tab.id, { type: "exportSrt", variant: exportVariant });
    if (resp == null) {
      showExportMsg(t("exportNotYoutube", "请在 YouTube 视频页面使用导出。"), "err");
    } else if (resp.ok) {
      const source = resp.source === "ai"
        ? t("exportSourceAi", "AI 译文") : "";
      showExportMsg(t("exportDone", "已下载字幕") + " (" + (resp.count || 0) + ")" +
        (source ? " · " + source : ""), "ok");
    } else if (resp.reason === "notrans") {
      showExportMsg(t("exportNoTrans", "AI 译文尚未完整缓存，请播放或预加载完整视频后再试。"), "err");
    } else {
      showExportMsg(t("exportNoCues", "没有可下载的字幕，先播放几秒让字幕加载，再试一次。"), "err");
    }
  } catch (_e) {
    showExportMsg(t("exportFailed", "导出失败，刷新页面后重试。"), "err");
  } finally {
    btn.disabled = false;
    paintExportSeg();
  }
}

// ---- per-line tab editor -------------------------------------------------
function bindLineControls() {
  const m = LINE[activeLine];
  $("lineShow").checked = !!state[m.show];
  $("lineFont").value = state[m.font];
  $("lineSize").value = state[m.size];
  $("lineSizeV").textContent = state[m.size] + "px";
  $("lineFullscreenSize").value = state[m.fullscreenSize];
  $("lineFullscreenSizeV").textContent = state[m.fullscreenSize] + "px";
  $("lineColor").value = state[m.color];
  $("lineBg").value = state[m.bg];
  $("lineStroke").value = state[m.stroke];
  $("lineBgOpacity").value = state[m.bgOpacity];
  $("lineBgOpacityV").textContent = Math.round(state[m.bgOpacity] * 100) + "%";
  $("lineStrokeOpacity").value = state[m.strokeOpacity];
  $("lineStrokeOpacityV").textContent = Math.round(state[m.strokeOpacity] * 100) + "%";
  $("lineStrokeWidth").value = state[m.strokeWidth];
  $("lineStrokeWidthV").textContent = Number(state[m.strokeWidth]).toFixed(1) + "px";

  let activeTabId = "";
  document.querySelectorAll("#lineTabs .tab").forEach((b) => {
    const on = b.dataset.line === activeLine;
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
function bindUI() {
  $("debugEnabled").checked = !!state.debugEnabled;
  $("targetLang").value = state.targetLang;
  $("aiBaseUrl").value = state.aiBaseUrl;
  $("aiModel").value = state.aiModel;
  $("aiContextPast").value = String(state.aiContextPast);
  $("aiContextFuture").value = String(state.aiContextFuture);
  $("aiPrefetchBatches").value = String(state.aiPrefetchBatches);
  $("aiRequestItems").value = String(state.aiRequestItems);
  $("aiRateLimitRpm").value = String(state.aiRateLimitRpm);
  $("aiMaxConcurrency").value = String(state.aiMaxConcurrency);
  $("rowGap").value = state.rowGap;
  $("rowGapV").textContent = state.rowGap + "px";
  paintSegs();
  paintExportSeg();
  paintAiConfigProfileManager();
  bindLineControls();
  activateWorkspace(activeWorkspace, false);
}

// ---- wire events ---------------------------------------------------------
function wire() {
  wireAiConfigProfileManager();
  document.querySelectorAll(".workspace-tab").forEach((button) => {
    button.addEventListener("click", () => {
      activateWorkspace(button.dataset.workspace, true);
      if (button.dataset.workspace === "translation") startCaptionTrackRefresh();
      else stopCaptionTrackRefresh();
    });
  });
  wireAiConnectionControls();

  $("debugEnabled").addEventListener("change", (e) => {
    setKey("debugEnabled", e.target.checked);
    showDebugMsg(e.target.checked
      ? t("debugStarted", "诊断日志已启用，请刷新视频页面并复现问题。")
      : t("debugStopped", "诊断日志已停止，现有诊断日志仍可复制。"), "ok");
  });
  $("copyDebug").addEventListener("click", onCopyDebug);
  $("clearDebug").addEventListener("click", onClearDebug);
  $("clearVideoCache").addEventListener("click", () => onClearTranslationCache("video"));
  $("clearAllCache").addEventListener("click", () => onClearTranslationCache("all"));
  $("resetTokenUsage").addEventListener("click", onResetTokenUsage);
  $("exportConfig").addEventListener("click", onExportConfig);
  $("importConfig").addEventListener("click", () => $("configFileInput").click());
  $("configFileInput").addEventListener("change", onImportConfigFile);

  // segmented: order
  document.querySelectorAll("#order button").forEach((b) =>
    b.addEventListener("click", () => { setKey("order", b.dataset.val); paintSegs(); }));

  $("captionTrackSelect").addEventListener("change", async (e) => {
    captionTrackRefreshSerial++;
    const tab = await getActiveTab();
    if (tab && tab.id != null) {
      const resp = await sendToTab(tab.id, { type: "setCaptionTrack", trackId: e.target.value });
      if (resp && resp.ok) paintCaptionTrackOptions(resp);
    }
  });
  $("translationTrackSelect").addEventListener("change", async (e) => {
    captionTrackRefreshSerial++;
    const tab = await getActiveTab();
    if (tab && tab.id != null) {
      const resp = await sendToTab(tab.id, { type: "setTranslationTrack", trackId: e.target.value });
      if (resp && resp.ok) paintCaptionTrackOptions(resp);
    }
  });

  // row gap
  $("rowGap").addEventListener("input", (e) => {
    $("rowGapV").textContent = e.target.value + "px";
    setKey("rowGap", +e.target.value, true);
  });

  // tabs
  const lineTabs = $("lineTabs");
  document.querySelectorAll("#lineTabs .tab").forEach((b) =>
    b.addEventListener("click", () => { activeLine = b.dataset.line; bindLineControls(); }));
  if (lineTabs) {
    lineTabs.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      const buttons = Array.from(lineTabs.querySelectorAll(".tab"));
      const index = buttons.indexOf(document.activeElement);
      if (index < 0 || buttons.length < 2) return;
      e.preventDefault();
      const target = buttons[(index + (e.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length];
      activeLine = target.dataset.line;
      bindLineControls();
      target.focus();
    });
  }

  // per-line controls write to the ACTIVE line's keys
  $("lineShow").addEventListener("change", (e) => setKey(LINE[activeLine].show, e.target.checked));
  $("lineFont").addEventListener("change", (e) => setKey(LINE[activeLine].font, e.target.value));
  $("lineSize").addEventListener("input", (e) => {
    $("lineSizeV").textContent = e.target.value + "px";
    setKey(LINE[activeLine].size, +e.target.value, true);
  });
  $("lineFullscreenSize").addEventListener("input", (e) => {
    $("lineFullscreenSizeV").textContent = e.target.value + "px";
    setKey(LINE[activeLine].fullscreenSize, +e.target.value, true);
  });
  $("lineColor").addEventListener("input", (e) => setKey(LINE[activeLine].color, e.target.value, true));
  $("lineBg").addEventListener("input", (e) => setKey(LINE[activeLine].bg, e.target.value, true));
  $("lineStroke").addEventListener("input", (e) => setKey(LINE[activeLine].stroke, e.target.value, true));
  $("lineBgOpacity").addEventListener("input", (e) => {
    $("lineBgOpacityV").textContent = Math.round(+e.target.value * 100) + "%";
    setKey(LINE[activeLine].bgOpacity, +e.target.value, true);
  });
  $("lineStrokeOpacity").addEventListener("input", (e) => {
    $("lineStrokeOpacityV").textContent = Math.round(+e.target.value * 100) + "%";
    setKey(LINE[activeLine].strokeOpacity, +e.target.value, true);
  });
  $("lineStrokeWidth").addEventListener("input", (e) => {
    $("lineStrokeWidthV").textContent = (+e.target.value).toFixed(1) + "px";
    setKey(LINE[activeLine].strokeWidth, +e.target.value, true);
  });

  ["rowGap", "lineSize", "lineFullscreenSize", "lineColor", "lineBg", "lineStroke",
   "lineBgOpacity", "lineStrokeOpacity", "lineStrokeWidth"].forEach((id) =>
    $(id).addEventListener("change", flushSyncPatch));

  // export (SRT download)
  document.querySelectorAll("#exportVariant button").forEach((b) =>
    b.addEventListener("click", () => { exportVariant = b.dataset.val; paintExportSeg(); }));
  $("exportBtn").addEventListener("click", onExportClick);

  // reset all
  $("reset").addEventListener("click", () => {
    const resetBtn = $("reset");
    if (resetBtn && resetBtn.disabled) return;
    if (!confirm(t("resetConfirm", "重置将恢复全部默认设置，并清除已保存的配置方案与 API 密钥。确定继续吗？"))) {
      return;
    }
    if (resetBtn) resetBtn.disabled = true;
    serializeAiProfileMutation(async () => {
      try {
        cancelPendingSyncPatch();
        cancelPendingAiExtraBodySave();
        await Promise.all([
          aiExtraBodySavePending.catch(() => {}),
          aiConfigProfilePersist.catch(() => {})
        ]);
        aiProfileRenameActive = false;
        setAiProfileMenuOpen(false);
        const revision = await allocateNextAiRevision();
        state = { ...DEFAULTS, aiExtraBodyRevision: revision };
        await chrome.storage.local.remove(["aiApiKeys", "aiExtraBodyProfiles", AI_CONFIG_PROFILE_STORE_KEY]);
        await chrome.storage.sync.set(state);
        if (typeof clearAiSessionStatus === "function") await clearAiSessionStatus();
        aiConfigProfileReady = false;
        await initializeAiConfigProfiles();
        bindUI();
        await Promise.all([loadCurrentAiApiKey(), loadCurrentAiExtraBody()]);
        const apiKeyInput = $("aiApiKey");
        if (apiKeyInput) apiKeyInput.type = "password";
        const toggleApiKey = $("toggleApiKey");
        if (toggleApiKey) toggleApiKey.textContent = t("showApiKey", "显示");
        refreshEngineStatus();
      } finally {
        if (resetBtn) resetBtn.disabled = false;
      }
    });
  });
}

// ---- boot ----------------------------------------------------------------
applyI18n();                       // localize static markup before first paint
window.addEventListener("pagehide", () => {
  stopCaptionTrackRefresh();
  if (typeof flushPendingPopupEditsSync === "function") flushPendingPopupEditsSync();
  flushSyncPatch();
});
chrome.storage.sync.get(null, (got) => {
  if (chrome.runtime && chrome.runtime.lastError) got = {};
  got = got || {};
  state = { ...DEFAULTS, ...got };
  state.targetLang = YTDS_SHARED.normalizeTargetLang(state.targetLang);
  state.aiBaseUrl = YTDS_SHARED.normalizeAiBaseUrl(state.aiBaseUrl) || DEFAULTS.aiBaseUrl;
  state.aiModel = String(state.aiModel || "").trim() || DEFAULTS.aiModel;
  state.aiContextPast =
    YTDS_SHARED.normalizeAiContextCount(state.aiContextPast, DEFAULTS.aiContextPast);
  state.aiContextFuture =
    YTDS_SHARED.normalizeAiContextCount(state.aiContextFuture, DEFAULTS.aiContextFuture);
  state.aiPrefetchBatches =
    YTDS_SHARED.normalizeAiPrefetchBatches(state.aiPrefetchBatches);
  state.aiRequestItems =
    YTDS_SHARED.normalizeAiRequestItems(state.aiRequestItems, DEFAULTS.aiRequestItems);
  state.aiRateLimitRpm =
    YTDS_SHARED.normalizeAiRateLimitRpm(state.aiRateLimitRpm, DEFAULTS.aiRateLimitRpm);
  state.aiMaxConcurrency =
    YTDS_SHARED.normalizeAiMaxConcurrency(state.aiMaxConcurrency, DEFAULTS.aiMaxConcurrency);
  chrome.storage.local.get({
    aiApiKeys: {}, aiExtraBodyProfiles: {},
    [AI_CONFIG_PROFILE_STORE_KEY]: null
  }, async (local) => {
    if (chrome.runtime && chrome.runtime.lastError) local = {};
    await initializeAiConfigProfiles(local);
    bindUI();
    await Promise.all([loadCurrentAiApiKey(), loadCurrentAiExtraBody()]);
    wire();
    startCaptionTrackRefresh();
    refreshEngineStatus();
    refreshAiTokenUsage();
  });
});
