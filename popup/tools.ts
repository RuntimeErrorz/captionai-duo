// popup/tools.ts — Tools workspace: diagnostics, token usage, translation
// cache clear, SRT/JSON3 export, and configuration backup export/import.

import {
  $,
  flushSyncPatch,
  getActiveTab,
  popupState,
  sendToTab,
  setKey,
  t
} from "./state.ts";
import {
  flushAiExtraBodySave,
  initializeAiConfigProfiles,
  loadCurrentAiApiKey,
  loadCurrentAiExtraBody,
  serializeAiProfileMutation
} from "./ai-profiles.ts";
import { setAiProfileMenuOpen } from "./profile-menu.ts";
import {
  CONFIG_BACKUP_MAX_BYTES,
  applyConfigBackup,
  parseConfigBackupText,
  readCurrentConfigBackup
} from "./config-transfer.ts";
import { clearAiSessionStatus, refreshEngineStatus } from "./ai-controls.ts";
import { loadChannelGlossaries } from "./channel-glossary.ts";
import { bindUI, paintExportSeg } from "./index.ts";

function sendRuntime<T = Record<string, unknown>>(msg: unknown): Promise<T | null> {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (resp: T) => {
        if (chrome.runtime.lastError) { resolve(null); return; }
        resolve(resp ?? null);
      });
    } catch (_e) { resolve(null); }
  });
}

function showStatusMsg(id: string, text: string, kind: string | null): void {
  const el = $(id);
  if (!el) return;
  el.textContent = text || "";
  el.classList.remove("ok", "err");
  if (kind) el.classList.add(kind);
  el.hidden = !text;
}

function showDebugMsg(text: string, kind: string | null): void { showStatusMsg("debugMsg", text, kind); }
function showCacheMsg(text: string, kind: string | null): void { showStatusMsg("cacheMsg", text, kind); }
function showExportMsg(text: string, kind: string | null): void { showStatusMsg("exportMsg", text, kind); }
function showConfigMsg(text: string, kind: string | null): void { showStatusMsg("configMsg", text, kind); }

async function copyText(text: string): Promise<boolean> {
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

async function onCopyDebug(): Promise<void> {
  showDebugMsg(t("debugLoading", "正在读取诊断日志…"), null);
  const resp = await sendRuntime<{ ok?: boolean; logs?: string }>({ type: "getDebugLogs" });
  if (!resp || !resp.ok || !resp.logs) {
    showDebugMsg(t("debugEmpty", "暂无诊断日志，请先启用并复现问题。"), "err");
    return;
  }
  const ok = await copyText(resp.logs);
  showDebugMsg(ok ? "" : t("debugCopyFailed", "复制失败，请重试。"), ok ? null : "err");
}

async function onClearDebug(): Promise<void> {
  const resp = await sendRuntime<{ ok?: boolean }>({ type: "clearDebugLogs" });
  showDebugMsg(resp && resp.ok ? "" :
    t("debugClearFailed", "诊断日志清空失败，请重试。"), resp && resp.ok ? null : "err");
}

// ---- configuration backup export/import ----------------------------------
function setConfigTransferBusy(busy: boolean): void {
  const exp = $<HTMLButtonElement>("exportConfig");
  const imp = $<HTMLButtonElement>("importConfig");
  if (exp) exp.disabled = busy;
  if (imp) imp.disabled = busy;
}

async function onExportConfig(): Promise<void> {
  setConfigTransferBusy(true);
  showConfigMsg("", null);
  try {
    const backup = await serializeAiProfileMutation(async () => {
      await flushSyncPatch();
      await flushAiExtraBodySave();
      return readCurrentConfigBackup();
    });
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

export async function onImportConfigFile(event: Event): Promise<void> {
  const input = event.currentTarget as HTMLInputElement;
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
    await serializeAiProfileMutation(async () => {
      const restored = await applyConfigBackup(backup);
      popupState.aiProfileRenameActive = false;
      setAiProfileMenuOpen(false);
      popupState.settings = { ...restored.settings };
      popupState.aiConfigProfileReady = false;
      await initializeAiConfigProfiles(restored.local);
      if (typeof loadChannelGlossaries === "function") {
        await loadChannelGlossaries(restored.local);
      }
      await clearAiSessionStatus();
      bindUI();
      await Promise.all([loadCurrentAiApiKey(), loadCurrentAiExtraBody()]);
      const apiKeyInput = $<HTMLInputElement>("aiApiKey");
      if (apiKeyInput) apiKeyInput.type = "password";
      const toggleApiKey = $("toggleApiKey");
      if (toggleApiKey) toggleApiKey.textContent = t("showApiKey", "显示");
      void refreshEngineStatus();
    });
    showConfigMsg(t("configImported", "配置已导入。"), "ok");
  } catch (_e) {
    showConfigMsg(t("configImportFailed", "无法导入：文件不是有效的 CaptionAI Duo 配置备份。"), "err");
  } finally {
    setConfigTransferBusy(false);
  }
}

// ---- translation cache clear ---------------------------------------------
function setCacheClearBusy(busy: boolean): void {
  const videoBtn = $<HTMLButtonElement>("clearVideoCache");
  const allBtn = $<HTMLButtonElement>("clearAllCache");
  if (videoBtn) videoBtn.disabled = busy;
  if (allBtn) allBtn.disabled = busy;
}

async function onClearTranslationCache(scope: "video" | "all"): Promise<void> {
  setCacheClearBusy(true);
  showCacheMsg(t("cacheClearing", "正在清理缓存…"), null);
  try {
    let videoId = "";
    if (scope === "video") {
      const tab = await getActiveTab();
      const tracks = tab && tab.id != null
        ? await sendToTab<{ ok?: boolean; videoId?: string }>(tab.id, { type: "getCaptionTracks" }) : null;
      videoId = tracks && tracks.ok ? String(tracks.videoId || "").trim() : "";
      if (!videoId) {
        showCacheMsg(t("cacheNotYoutube", "请在 YouTube 视频页面清理当前视频缓存。"), "err");
        return;
      }
    }
    const resp = await sendRuntime<{ ok?: boolean }>({
      type: "clearTranslationCache",
      scope: scope === "video" ? "video" : "all",
      ...(videoId ? { videoId } : {})
    });
    if (!resp || !resp.ok) {
      showCacheMsg(t("cacheClearFailed", "清理缓存失败，请重试。"), "err");
      return;
    }
    void refreshEngineStatus();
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

function normalizeTokenCount(value: unknown): number {
  if (value == null || typeof value === "boolean") return 0;
  if (typeof value === "string" && value.trim() === "") return 0;
  const num = Number(value);
  return Number.isFinite(num) ? Math.max(0, Math.round(num)) : 0;
}

function paintTokenCount(id: string, value: unknown): void {
  const count = normalizeTokenCount(value);
  const exact = tokenFormatter.format(count);
  const element = $(id);
  if (!element) return;
  element.textContent = exact.length > 5 ? compactTokenFormatter.format(count) : exact;
  element.title = exact;
  element.setAttribute("aria-label", exact);
}

export function paintAiTokenUsage(value: unknown): void {
  const usage = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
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

export async function refreshAiTokenUsage(): Promise<void> {
  const resp = await sendRuntime<{ ok?: boolean; usage?: unknown }>({ type: "getAiTokenUsage" });
  if (resp && resp.ok) paintAiTokenUsage(resp.usage);
}

async function onResetTokenUsage(): Promise<void> {
  const resp = await sendRuntime<{ ok?: boolean; usage?: unknown }>({ type: "resetAiTokenUsage" });
  if (resp && resp.ok) paintAiTokenUsage(resp.usage);
}

// ---- SRT / JSON3 export --------------------------------------------------
export async function onExportClick(): Promise<void> {
  const btn = $<HTMLButtonElement>("exportBtn");
  if (!btn) return;
  showExportMsg("", null);
  btn.disabled = true;
  btn.textContent = t("exportWorking", "正在生成…");
  try {
    const tab = await getActiveTab();
    if (!tab || tab.id == null) {
      showExportMsg(t("exportNotYoutube", "请在 YouTube 视频页面使用导出。"), "err");
      return;
    }
    const resp = await sendToTab<{ ok?: boolean; source?: string; count?: number; reason?: string }>(
      tab.id,
      { type: "exportSrt", variant: popupState.exportVariant }
    );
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

export function wireToolsControls(): void {
  $<HTMLInputElement>("debugEnabled")?.addEventListener("change", (e: Event) => {
    const checked = (e.target as HTMLInputElement).checked;
    setKey("debugEnabled", checked);
    showDebugMsg(checked
      ? t("debugStarted", "诊断日志已启用，请刷新视频页面并复现问题。")
      : t("debugStopped", "诊断日志已停止，现有诊断日志仍可复制。"), "ok");
  });
  $("copyDebug")?.addEventListener("click", () => { void onCopyDebug(); });
  $("clearDebug")?.addEventListener("click", () => { void onClearDebug(); });
  $("clearVideoCache")?.addEventListener("click", () => { void onClearTranslationCache("video"); });
  $("clearAllCache")?.addEventListener("click", () => { void onClearTranslationCache("all"); });
  $("resetTokenUsage")?.addEventListener("click", () => { void onResetTokenUsage(); });
  $("exportConfig")?.addEventListener("click", () => { void onExportConfig(); });
  $("importConfig")?.addEventListener("click", () => $("configFileInput")?.click());
  $("configFileInput")?.addEventListener("change", (e) => { void onImportConfigFile(e); });
}
