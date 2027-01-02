// AI connection controls, host-permission requests, and engine status.

import {
  AI_DEFAULT_BASE_URL,
  aiErrorDescriptor,
  aiHostPermissionPattern,
  aiRequestProfileScope,
  normalizeAiBaseUrl,
  normalizeAiContextCount,
  normalizeAiMaxConcurrency,
  normalizeAiPrefetchBatches,
  normalizeAiProviderType,
  normalizeAiRateLimitRpm,
  normalizeAiRequestItems,
  normalizeTargetLang
} from "../shared/core.ts";
import type { AiProviderType } from "../shared/types.ts";
import { $, popupState, setKey, t } from "./state.ts";
import {
  activeAiConfigProfile,
  flushAiExtraBodySave,
  loadCurrentAiApiKey,
  loadCurrentAiExtraBody,
  saveCurrentAiApiKey,
  scheduleAiExtraBodySave,
  serializeAiProfileMutation,
  updateActiveAiConfigProfile
} from "./ai-profiles.ts";

const AI_STATUS_FRESH_MS = 10 * 60 * 1000;
let engineStatusGeneration = 0;

export const PROVIDER_DEFAULT_URLS: Readonly<Record<AiProviderType, string>> = Object.freeze({
  openai: AI_DEFAULT_BASE_URL,
  anthropic: "https://api.anthropic.com",
  gemini: "https://generativelanguage.googleapis.com",
  "openai-responses": "https://api.openai.com/v1"
});

export const PROVIDER_MODEL_HINTS: Readonly<Record<AiProviderType, string>> = Object.freeze({
  openai: "deepseek-chat",
  anthropic: "claude-haiku-4-5",
  gemini: "gemini-2.5-flash",
  "openai-responses": "gpt-4.1-mini"
});

const KNOWN_PROVIDER_DEFAULT_URLS = new Set<string>([
  ...Object.values(PROVIDER_DEFAULT_URLS),
  "https://generativelanguage.googleapis.com/v1beta/openai",
  "https://api.openai.com"
]);

export function updateProviderPlaceholders(providerValue: unknown): void {
  const provider = normalizeAiProviderType(providerValue, "openai");
  const baseInput = $<HTMLInputElement>("aiBaseUrl");
  if (baseInput) baseInput.placeholder = PROVIDER_DEFAULT_URLS[provider];
  const modelInput = $<HTMLInputElement>("aiModel");
  if (modelInput) modelInput.placeholder = PROVIDER_MODEL_HINTS[provider];
}

export type AiTuningFieldSpec = readonly [string, (value: unknown) => number, string];

// Numeric AI tuning fields: input id / sync key, normalizer, profile field.
export const AI_TUNING_FIELDS: readonly AiTuningFieldSpec[] = Object.freeze([
  ["aiContextPast", (value) => normalizeAiContextCount(value, popupState.settings.aiContextPast), "contextPast"],
  ["aiContextFuture", (value) => normalizeAiContextCount(value, popupState.settings.aiContextFuture), "contextFuture"],
  ["aiPrefetchBatches", (value) => normalizeAiPrefetchBatches(value, popupState.settings.aiPrefetchBatches), "prefetchBatches"],
  ["aiRequestItems", (value) => normalizeAiRequestItems(value, popupState.settings.aiRequestItems), "requestItems"],
  ["aiRateLimitRpm", (value) => normalizeAiRateLimitRpm(value, popupState.settings.aiRateLimitRpm), "rateLimitRpm"],
  ["aiMaxConcurrency", (value) => normalizeAiMaxConcurrency(value, popupState.settings.aiMaxConcurrency), "maxConcurrency"]
]);

function aiHostPermissionOrigins(baseUrl: string): string[] {
  const pattern = aiHostPermissionPattern(baseUrl);
  return pattern ? [pattern] : [];
}

export async function hasAiHostPermission(baseUrl: string): Promise<boolean> {
  const origins = aiHostPermissionOrigins(baseUrl);
  if (!origins.length) return false;
  if (!chrome.permissions || typeof chrome.permissions.contains !== "function") return true;
  try { return await chrome.permissions.contains({ origins }); }
  catch (_e) { return false; }
}

// Must run inside the click/change gesture. Chrome may close the popup while
// its prompt is open; the background then sees permissions.onAdded and bumps
// the request revision, so open video tabs still retry after a grant.
export async function requestAiHostPermission(baseUrl: string): Promise<boolean> {
  const origins = aiHostPermissionOrigins(baseUrl);
  if (!origins.length || !chrome.permissions ||
      typeof chrome.permissions.request !== "function") return false;
  try { return await chrome.permissions.request({ origins }); }
  catch (_e) { return false; }
}

function showEngineWarning(el: HTMLElement, text: string, canGrant: boolean): void {
  el.textContent = text;
  el.classList.add("warn");
  el.hidden = false;
  const grant = $("aiGrantPermission");
  if (grant) grant.hidden = !canGrant;
}

function aiStatusSummary(kind: string): string {
  const messages: Record<string, string> = {
    timeout: t("aiStatusTimeout", "AI 请求超时，扩展已自动重试。"),
    limited: t("aiStatusLimited", "AI 请求过多，已暂时放慢。"),
    partial: t("aiStatusPartial", "部分字幕翻译失败，请查看译文中的错误码。"),
    key: t("aiStatusKey", "API Key 无效，请重新填写。"),
    permission: t("aiPermissionMissing", "需要授权扩展访问这个 API 地址。"),
    error: t("aiStatusError", "AI 请求失败，请查看译文中的错误码。")
  };
  return messages[kind] || messages.error;
}

export async function refreshEngineStatus(): Promise<void> {
  const el = $("aiStatus");
  if (!el) return;
  const state = popupState.settings;
  const gen = ++engineStatusGeneration;
  el.hidden = true;
  el.classList.remove("warn");
  const grant = $("aiGrantPermission");
  if (grant) grant.hidden = true;

  const baseInput = $<HTMLInputElement>("aiBaseUrl");
  const modelInput = $<HTMLInputElement>("aiModel");
  const baseUrl = normalizeAiBaseUrl(state.aiBaseUrl);
  const inputBaseInvalid = !!(baseInput && !normalizeAiBaseUrl(baseInput.value.trim()));
  const inputModelInvalid = !!(modelInput && !String(modelInput.value || "").trim());
  if (!baseUrl || !String(state.aiModel || "").trim() || inputBaseInvalid || inputModelInvalid) {
    showEngineWarning(el, t("aiBaseMissing", "请输入有效的 API Base URL 和模型名。"), false);
    return;
  }
  const permitted = await hasAiHostPermission(baseUrl);
  if (gen !== engineStatusGeneration) return;
  if (!permitted) {
    showEngineWarning(el, t("aiPermissionMissing", "需要授权扩展访问这个 API 地址。"), true);
    return;
  }
  try {
    if (!chrome.storage.session) return;
    const got = await chrome.storage.session.get(["ytdsAiStatus"]);
    if (gen !== engineStatusGeneration) return;
    const status = got && (got.ytdsAiStatus as { ts?: unknown; errorCode?: unknown; kind?: string } | undefined);
    if (!status || Date.now() - Number(status.ts || 0) >= AI_STATUS_FRESH_MS) return;
    const code = status.errorCode ? aiErrorDescriptor(status).code : "";
    if (code === "AI_CANCELLED") return;
    const summary = aiStatusSummary(String(status.kind || "error"));
    showEngineWarning(el, code ? `${summary} [${code}]` : summary, false);
  } catch (_e) { /* session status unavailable */ }
}

export async function clearAiSessionStatus(): Promise<void> {
  if (chrome.storage.session) {
    await chrome.storage.session.remove(["ytdsAiStatus"]).catch(() => {});
  }
}

export function activateAiConfigTab(tab: string): void {
  const next = tab === "advanced" ? "advanced" : "basic";
  const basic = $("aiConfigBasic");
  const advanced = $("aiConfigAdvanced");
  if (basic) basic.hidden = next !== "basic";
  if (advanced) advanced.hidden = next !== "advanced";
  document.querySelectorAll("#aiConfigTabs .tab").forEach((node) => {
    const button = node as HTMLElement;
    const on = button.dataset.aiTab === next;
    button.classList.toggle("on", on);
    button.setAttribute("aria-selected", String(on));
    button.tabIndex = on ? 0 : -1;
  });
}

export function wireAiConfigTabs(): void {
  const tabs = $("aiConfigTabs");
  if (!tabs) return;
  tabs.addEventListener("click", (e: MouseEvent) => {
    const target = e.target as HTMLElement | null;
    const button = target && target.closest ? (target.closest(".tab") as HTMLElement | null) : null;
    if (!button || !button.dataset.aiTab) return;
    activateAiConfigTab(button.dataset.aiTab);
  });
  tabs.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    const buttons = Array.from(tabs.querySelectorAll(".tab")) as HTMLElement[];
    const index = buttons.indexOf(document.activeElement as HTMLElement);
    if (index < 0 || buttons.length < 2) return;
    e.preventDefault();
    const target = buttons[(index + (e.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length];
    target.focus();
    if (target.dataset.aiTab) activateAiConfigTab(target.dataset.aiTab);
  });
  activateAiConfigTab("basic");
}

function wireAiTuningField([id, normalize, profileField]: AiTuningFieldSpec): void {
  const el = $<HTMLInputElement>(id);
  if (!el) return;
  el.addEventListener("change", (e: Event) => {
    const input = e.target as HTMLInputElement;
    const value = normalize(input.value);
    input.value = String(value);
    if (value === popupState.settings[id]) return;
    const active = activeAiConfigProfile();
    const profileId = active ? active.id : "";
    void serializeAiProfileMutation(async () => {
      if (!(await updateActiveAiConfigProfile({ [profileField]: value }, profileId))) return;
      setKey(id, value);
    });
  });
}

export function wireAiConnectionControls(): void {
  $<HTMLSelectElement>("targetLang")?.addEventListener("change", (e: Event) => {
    const select = e.target as HTMLSelectElement;
    const value = normalizeTargetLang(select.value);
    if (value === popupState.settings.targetLang) return;
    const active = activeAiConfigProfile();
    const profileId = active ? active.id : "";
    void serializeAiProfileMutation(async () => {
      if (!(await updateActiveAiConfigProfile({ targetLang: value }, profileId))) return;
      setKey("targetLang", value);
    });
  });

  $<HTMLSelectElement>("aiProviderType")?.addEventListener("change", (e: Event) => {
    const select = e.target as HTMLSelectElement;
    const nextProvider = normalizeAiProviderType(select.value, popupState.settings.aiProviderType);
    updateProviderPlaceholders(nextProvider);
    if (nextProvider === popupState.settings.aiProviderType) return;
    const active = activeAiConfigProfile();
    const profileId = active ? active.id : "";
    const prevScope = aiRequestProfileScope(
      popupState.settings.aiBaseUrl,
      popupState.settings.aiModel,
      popupState.settings.aiProviderType
    );
    const baseInput = $<HTMLInputElement>("aiBaseUrl");
    const currentUrl = normalizeAiBaseUrl(baseInput ? baseInput.value : popupState.settings.aiBaseUrl);
    const shouldAutofillBaseUrl = !currentUrl || KNOWN_PROVIDER_DEFAULT_URLS.has(currentUrl);
    const nextBaseUrl = shouldAutofillBaseUrl ? PROVIDER_DEFAULT_URLS[nextProvider] : currentUrl;
    void serializeAiProfileMutation(async () => {
      const currentProfile = activeAiConfigProfile();
      if (profileId && currentProfile && currentProfile.id !== profileId) return;
      await flushAiExtraBodySave({ suppressRevision: true, scope: prevScope, profileId });
      popupState.settings.aiProviderType = nextProvider;
      const baseChanged = !!(nextBaseUrl && nextBaseUrl !== popupState.settings.aiBaseUrl);
      if (baseChanged) {
        popupState.settings.aiBaseUrl = nextBaseUrl;
        if (baseInput) {
          baseInput.value = nextBaseUrl;
          if (typeof baseInput.setAttribute === "function") baseInput.setAttribute("aria-invalid", "false");
        }
      }
      const [apiKey, extraBody] = await Promise.all([
        loadCurrentAiApiKey(), loadCurrentAiExtraBody()
      ]);
      if (!(await updateActiveAiConfigProfile({
        providerType: nextProvider,
        ...(baseChanged ? { baseUrl: nextBaseUrl } : {}),
        apiKey,
        extraBody
      }, profileId))) return;
      setKey("aiProviderType", nextProvider);
      if (baseChanged) setKey("aiBaseUrl", nextBaseUrl);
      await clearAiSessionStatus();
      void refreshEngineStatus();
    });
  });

  $<HTMLInputElement>("aiBaseUrl")?.addEventListener("change", (e: Event) => {
    const input = e.target as HTMLInputElement;
    const value = input.value.trim();
    const normalized = normalizeAiBaseUrl(value);
    if (!normalized) {
      if (typeof input.setAttribute === "function") input.setAttribute("aria-invalid", "true");
      const el = $("aiStatus");
      if (el) showEngineWarning(el, t("aiBaseMissing", "请输入有效的 API Base URL 和模型名。"), false);
      return;
    }
    if (typeof input.setAttribute === "function") input.setAttribute("aria-invalid", "false");
    // For optional local http:// origins, request permission synchronously
    // inside the change gesture before any await can expire transient activation.
    const needsLocalPrompt = normalized.startsWith("http://");
    const permissionRequest = needsLocalPrompt
      ? requestAiHostPermission(normalized) : hasAiHostPermission(normalized);
    const active = activeAiConfigProfile();
    const profileId = active ? active.id : "";
    const prevScope = aiRequestProfileScope(
      popupState.settings.aiBaseUrl,
      popupState.settings.aiModel,
      popupState.settings.aiProviderType
    );
    void serializeAiProfileMutation(async () => {
      const currentProfile = activeAiConfigProfile();
      if (profileId && currentProfile && currentProfile.id !== profileId) return;
      await flushAiExtraBodySave({ suppressRevision: true, scope: prevScope, profileId });
      // Persist the new endpoint into local profile before updating sync so
      // closing the popup during a permission prompt never reverts the URL.
      popupState.settings.aiBaseUrl = normalized;
      input.value = popupState.settings.aiBaseUrl;
      const [apiKey, extraBody] = await Promise.all([
        loadCurrentAiApiKey(), loadCurrentAiExtraBody()
      ]);
      if (!(await updateActiveAiConfigProfile({
        baseUrl: popupState.settings.aiBaseUrl, apiKey, extraBody
      }, profileId))) return;
      setKey("aiBaseUrl", normalized);
      await clearAiSessionStatus();
      await permissionRequest;
      void refreshEngineStatus();
    });
  });

  $("aiGrantPermission")?.addEventListener("click", async () => {
    if (await requestAiHostPermission(popupState.settings.aiBaseUrl)) await clearAiSessionStatus();
    void refreshEngineStatus();
  });

  $<HTMLInputElement>("aiModel")?.addEventListener("change", (e: Event) => {
    const input = e.target as HTMLInputElement;
    const model = input.value.trim().slice(0, 160);
    if (!model) {
      if (typeof input.setAttribute === "function") input.setAttribute("aria-invalid", "true");
      const el = $("aiStatus");
      if (el) showEngineWarning(el, t("aiBaseMissing", "请输入有效的 API Base URL 和模型名。"), false);
      return;
    }
    if (typeof input.setAttribute === "function") input.setAttribute("aria-invalid", "false");
    if (model === popupState.settings.aiModel) {
      input.value = model;
      void refreshEngineStatus();
      return;
    }
    const active = activeAiConfigProfile();
    const profileId = active ? active.id : "";
    const prevScope = aiRequestProfileScope(
      popupState.settings.aiBaseUrl,
      popupState.settings.aiModel,
      popupState.settings.aiProviderType
    );
    void serializeAiProfileMutation(async () => {
      const currentProfile = activeAiConfigProfile();
      if (profileId && currentProfile && currentProfile.id !== profileId) return;
      await flushAiExtraBodySave({ suppressRevision: true, scope: prevScope, profileId });
      popupState.settings.aiModel = model;
      input.value = popupState.settings.aiModel;
      const extraBody = await loadCurrentAiExtraBody();
      if (!(await updateActiveAiConfigProfile({ model: popupState.settings.aiModel, extraBody }, profileId))) return;
      setKey("aiModel", model);
      await clearAiSessionStatus();
      void refreshEngineStatus();
    });
  });

  $<HTMLInputElement>("aiApiKey")?.addEventListener("change", async (e: Event) => {
    const input = e.target as HTMLInputElement;
    if (await saveCurrentAiApiKey(input.value)) {
      await clearAiSessionStatus();
      void refreshEngineStatus();
    }
  });

  $("toggleApiKey")?.addEventListener("click", () => {
    const input = $<HTMLInputElement>("aiApiKey");
    const toggle = $("toggleApiKey");
    if (!input || !toggle) return;
    const showing = input.type === "text";
    input.type = showing ? "password" : "text";
    toggle.textContent = showing
      ? t("showApiKey", "显示") : t("hideApiKey", "隐藏");
  });

  $("clearApiKey")?.addEventListener("click", async () => {
    const cleared = await saveCurrentAiApiKey("");
    if (cleared) {
      await clearAiSessionStatus();
      const input = $<HTMLInputElement>("aiApiKey");
      if (input) {
        input.value = "";
        input.type = "password";
      }
      const toggle = $("toggleApiKey");
      if (toggle) toggle.textContent = t("showApiKey", "显示");
    }
    void refreshEngineStatus();
  });

  const extraBodyEl = $<HTMLTextAreaElement>("aiExtraBody");
  if (extraBodyEl) {
    extraBodyEl.addEventListener("input", (e: Event) =>
      scheduleAiExtraBodySave((e.currentTarget as HTMLTextAreaElement).value));
    extraBodyEl.addEventListener("change", () => { void flushAiExtraBodySave(); });
    extraBodyEl.addEventListener("keydown", (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        e.preventDefault();
        void flushAiExtraBodySave();
      }
    });
  }
  AI_TUNING_FIELDS.forEach(wireAiTuningField);
  wireAiConfigTabs();
}
