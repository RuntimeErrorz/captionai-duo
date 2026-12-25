// AI connection controls, host-permission requests, and engine status.
"use strict";

const AI_STATUS_FRESH_MS = 10 * 60 * 1000;
let engineStatusGeneration = 0;

// Numeric AI tuning fields: input id / sync key, normalizer, profile field.
const AI_TUNING_FIELDS = Object.freeze([
  ["aiContextPast", (value) => YTDS_SHARED.normalizeAiContextCount(value, state.aiContextPast), "contextPast"],
  ["aiContextFuture", (value) => YTDS_SHARED.normalizeAiContextCount(value, state.aiContextFuture), "contextFuture"],
  ["aiPrefetchBatches", (value) => YTDS_SHARED.normalizeAiPrefetchBatches(value, state.aiPrefetchBatches), "prefetchBatches"],
  ["aiRequestItems", (value) => YTDS_SHARED.normalizeAiRequestItems(value, state.aiRequestItems), "requestItems"],
  ["aiRateLimitRpm", (value) => YTDS_SHARED.normalizeAiRateLimitRpm(value, state.aiRateLimitRpm), "rateLimitRpm"],
  ["aiMaxConcurrency", (value) => YTDS_SHARED.normalizeAiMaxConcurrency(value, state.aiMaxConcurrency), "maxConcurrency"]
]);

function aiHostPermissionOrigins(baseUrl) {
  const pattern = YTDS_SHARED.aiHostPermissionPattern(baseUrl);
  return pattern ? [pattern] : [];
}

async function hasAiHostPermission(baseUrl) {
  const origins = aiHostPermissionOrigins(baseUrl);
  if (!origins.length) return false;
  if (!chrome.permissions || typeof chrome.permissions.contains !== "function") return true;
  try { return await chrome.permissions.contains({ origins }); }
  catch (_e) { return false; }
}

// Must run inside the click/change gesture. Chrome may close the popup while
// its prompt is open; the background then sees permissions.onAdded and bumps
// the request revision, so open video tabs still retry after a grant.
async function requestAiHostPermission(baseUrl) {
  const origins = aiHostPermissionOrigins(baseUrl);
  if (!origins.length || !chrome.permissions ||
      typeof chrome.permissions.request !== "function") return false;
  try { return await chrome.permissions.request({ origins }); }
  catch (_e) { return false; }
}

function showEngineWarning(el, text, canGrant) {
  el.textContent = text;
  el.classList.add("warn");
  el.hidden = false;
  const grant = $("aiGrantPermission");
  if (grant) grant.hidden = !canGrant;
}

function aiStatusSummary(kind) {
  const messages = {
    timeout: t("aiStatusTimeout", "AI 请求超时，扩展已自动重试。"),
    limited: t("aiStatusLimited", "AI 请求过多，已暂时放慢。"),
    partial: t("aiStatusPartial", "部分字幕翻译失败，请查看译文中的错误码。"),
    key: t("aiStatusKey", "API Key 无效，请重新填写。"),
    permission: t("aiPermissionMissing", "需要授权扩展访问这个 API 地址。"),
    error: t("aiStatusError", "AI 请求失败，请查看译文中的错误码。")
  };
  return messages[kind] || messages.error;
}

async function refreshEngineStatus() {
  const el = $("aiStatus");
  if (!el) return;
  const gen = ++engineStatusGeneration;
  el.hidden = true;
  el.classList.remove("warn");
  const grant = $("aiGrantPermission");
  if (grant) grant.hidden = true;

  const baseInput = $("aiBaseUrl");
  const modelInput = $("aiModel");
  const baseUrl = YTDS_SHARED.normalizeAiBaseUrl(state.aiBaseUrl);
  const inputBaseInvalid = baseInput && !YTDS_SHARED.normalizeAiBaseUrl(baseInput.value.trim());
  const inputModelInvalid = modelInput && !String(modelInput.value || "").trim();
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
    const status = got && got.ytdsAiStatus;
    if (!status || Date.now() - Number(status.ts || 0) >= AI_STATUS_FRESH_MS) return;
    const code = status.errorCode ? YTDS_SHARED.aiErrorDescriptor(status).code : "";
    if (code === "AI_CANCELLED") return;
    const summary = aiStatusSummary(status.kind);
    showEngineWarning(el, code ? `${summary} [${code}]` : summary, false);
  } catch (_e) { /* session status unavailable */ }
}

async function clearAiSessionStatus() {
  if (chrome.storage.session) {
    await chrome.storage.session.remove(["ytdsAiStatus"]).catch(() => {});
  }
}

function activateAiConfigTab(tab) {
  const next = tab === "advanced" ? "advanced" : "basic";
  const basic = $("aiConfigBasic");
  const advanced = $("aiConfigAdvanced");
  if (basic) basic.hidden = next !== "basic";
  if (advanced) advanced.hidden = next !== "advanced";
  document.querySelectorAll("#aiConfigTabs .tab").forEach((button) => {
    const on = button.dataset.aiTab === next;
    button.classList.toggle("on", on);
    button.setAttribute("aria-selected", String(on));
    button.tabIndex = on ? 0 : -1;
  });
}

function wireAiConfigTabs() {
  const tabs = $("aiConfigTabs");
  if (!tabs) return;
  tabs.addEventListener("click", (e) => {
    const button = e.target && e.target.closest ? e.target.closest(".tab") : null;
    if (!button || !button.dataset.aiTab) return;
    activateAiConfigTab(button.dataset.aiTab);
  });
  tabs.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    const buttons = Array.from(tabs.querySelectorAll(".tab"));
    const index = buttons.indexOf(document.activeElement);
    if (index < 0 || buttons.length < 2) return;
    e.preventDefault();
    const target = buttons[(index + (e.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length];
    target.focus();
    activateAiConfigTab(target.dataset.aiTab);
  });
  activateAiConfigTab("basic");
}

function wireAiTuningField([id, normalize, profileField]) {
  $(id).addEventListener("change", (e) => {
    const value = normalize(e.target.value);
    e.target.value = String(value);
    if (value === state[id]) return;
    const profileId = activeAiConfigProfile() && activeAiConfigProfile().id;
    serializeAiProfileMutation(async () => {
      await updateActiveAiConfigProfile({ [profileField]: value }, profileId);
      setKey(id, value);
    });
  });
}

function wireAiConnectionControls() {
  $("targetLang").addEventListener("change", (e) => {
    const value = YTDS_SHARED.normalizeTargetLang(e.target.value);
    if (value === state.targetLang) return;
    const profileId = activeAiConfigProfile() && activeAiConfigProfile().id;
    serializeAiProfileMutation(async () => {
      await updateActiveAiConfigProfile({ targetLang: value }, profileId);
      setKey("targetLang", value);
    });
  });

  $("aiBaseUrl").addEventListener("change", (e) => {
    const input = e.target;
    const value = input.value.trim();
    const normalized = YTDS_SHARED.normalizeAiBaseUrl(value);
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
    const profileId = activeAiConfigProfile() && activeAiConfigProfile().id;
    const extraFlush = flushAiExtraBodySave({ suppressRevision: true });
    serializeAiProfileMutation(async () => {
      await extraFlush;
      // Persist the new endpoint into local profile before updating sync so
      // closing the popup during a permission prompt never reverts the URL.
      state.aiBaseUrl = normalized;
      input.value = state.aiBaseUrl;
      const [apiKey, extraBody] = await Promise.all([
        loadCurrentAiApiKey(), loadCurrentAiExtraBody()
      ]);
      await updateActiveAiConfigProfile({
        baseUrl: state.aiBaseUrl, apiKey, extraBody
      }, profileId);
      setKey("aiBaseUrl", normalized);
      await clearAiSessionStatus();
      await permissionRequest;
      refreshEngineStatus();
    });
  });
  $("aiGrantPermission").addEventListener("click", async () => {
    if (await requestAiHostPermission(state.aiBaseUrl)) await clearAiSessionStatus();
    refreshEngineStatus();
  });
  $("aiModel").addEventListener("change", (e) => {
    const input = e.target;
    const model = input.value.trim().slice(0, 160);
    if (!model) {
      if (typeof input.setAttribute === "function") input.setAttribute("aria-invalid", "true");
      const el = $("aiStatus");
      if (el) showEngineWarning(el, t("aiBaseMissing", "请输入有效的 API Base URL 和模型名。"), false);
      return;
    }
    if (typeof input.setAttribute === "function") input.setAttribute("aria-invalid", "false");
    if (model === state.aiModel) { input.value = model; return; }
    const profileId = activeAiConfigProfile() && activeAiConfigProfile().id;
    const extraFlush = flushAiExtraBodySave({ suppressRevision: true });
    serializeAiProfileMutation(async () => {
      await extraFlush;
      state.aiModel = model;
      input.value = state.aiModel;
      const extraBody = await loadCurrentAiExtraBody();
      await updateActiveAiConfigProfile({ model: state.aiModel, extraBody }, profileId);
      setKey("aiModel", model);
      await clearAiSessionStatus();
      refreshEngineStatus();
    });
  });
  $("aiApiKey").addEventListener("change", async (e) => {
    if (await saveCurrentAiApiKey(e.target.value)) {
      await clearAiSessionStatus();
      refreshEngineStatus();
    }
  });
  $("toggleApiKey").addEventListener("click", () => {
    const input = $("aiApiKey");
    const showing = input.type === "text";
    input.type = showing ? "password" : "text";
    $("toggleApiKey").textContent = showing
      ? t("showApiKey", "显示") : t("hideApiKey", "隐藏");
  });
  $("clearApiKey").addEventListener("click", async () => {
    await saveCurrentAiApiKey("");
    await clearAiSessionStatus();
    $("aiApiKey").value = "";
    $("aiApiKey").type = "password";
    $("toggleApiKey").textContent = t("showApiKey", "显示");
    refreshEngineStatus();
  });
  $("aiExtraBody").addEventListener("input", (e) =>
    scheduleAiExtraBodySave(e.currentTarget.value));
  $("aiExtraBody").addEventListener("change", flushAiExtraBodySave);
  $("aiExtraBody").addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      flushAiExtraBodySave();
    }
  });
  AI_TUNING_FIELDS.forEach(wireAiTuningField);
  wireAiConfigTabs();
}
