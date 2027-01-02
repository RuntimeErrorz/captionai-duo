// Local AI configuration profiles and endpoint-specific secrets/options.

import {
  AI_DEFAULT_BASE_URL,
  AI_DEFAULT_MODEL,
  DEFAULTS,
  aiCredentialScope,
  aiRequestProfileScope,
  inferAiProviderType,
  normalizeAiBaseUrl,
  normalizeAiContextCount,
  normalizeAiMaxConcurrency,
  normalizeAiPrefetchBatches,
  normalizeAiProviderType,
  normalizeAiRateLimitRpm,
  normalizeAiRequestItems,
  normalizeTargetLang,
  parseAiExtraBody
} from "../shared/core.ts";
import type { AiExtraBodyResult } from "../shared/types.ts";
import {
  $,
  AI_CONFIG_PROFILE_STORE_KEY,
  popupState,
  setKey,
  t,
  writeSyncSerialized
} from "./state.ts";
import type { AiConfigProfile, AiConfigProfileStore } from "./state.ts";
import { paintAiConfigProfileManager } from "./profile-menu.ts";
import { AI_TUNING_FIELDS, clearAiSessionStatus, refreshEngineStatus } from "./ai-controls.ts";
import { bindUI } from "./index.ts";

export { AI_CONFIG_PROFILE_STORE_KEY };

export function newAiConfigProfileId(): string {
  try { return crypto.randomUUID(); }
  catch (_e) { return `profile-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`; }
}

export function aiConfigProfileFallbackName(profile: Partial<AiConfigProfile> | null | undefined, index: number): string {
  const baseUrl = normalizeAiBaseUrl(profile && profile.baseUrl);
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    if (host === "api.deepseek.com") return "DeepSeek";
    if (host === "generativelanguage.googleapis.com") return "Gemini";
    if (host === "api.anthropic.com") return "Claude";
    if (host === "api.openai.com") return "OpenAI";
  } catch (_e) { /* incomplete profile */ }
  return String((profile && profile.model) || "").trim() ||
    `${t("aiProfileDefaultName", "配置")} ${index + 1}`;
}

export function normalizeAiConfigProfile(value: unknown, index: number): AiConfigProfile {
  const raw = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const state = popupState.settings;
  const parsedExtra = parseAiExtraBody(raw.extraBody || "");
  const rawBaseUrl = String(raw.baseUrl == null ? "" : raw.baseUrl).trim();
  const normalizedBaseUrl = normalizeAiBaseUrl(rawBaseUrl);
  const rejectedBaseUrl = !!rawBaseUrl && !normalizedBaseUrl;
  const profileBaseUrl = normalizedBaseUrl || AI_DEFAULT_BASE_URL;
  const profileModel = (String(raw.model == null ? "" : raw.model).trim() || AI_DEFAULT_MODEL).slice(0, 160);
  const inferredProvider = inferAiProviderType(profileBaseUrl);
  const profileProvider = normalizeAiProviderType(raw.providerType, inferredProvider);
  const profile: AiConfigProfile = {
    id: String(raw.id || "").trim() || newAiConfigProfileId(),
    name: String(raw.name || "").trim().slice(0, 60),
    targetLang: normalizeTargetLang(raw.targetLang || state.targetLang),
    providerType: profileProvider,
    baseUrl: profileBaseUrl,
    model: profileModel,
    apiKey: rejectedBaseUrl ? "" : String(raw.apiKey || "").trim(),
    extraBody: rejectedBaseUrl ? "{}" : (parsedExtra.ok ? parsedExtra.canonical : "{}"),
    contextPast: normalizeAiContextCount(raw.contextPast, state.aiContextPast),
    contextFuture: normalizeAiContextCount(raw.contextFuture, state.aiContextFuture),
    prefetchBatches: normalizeAiPrefetchBatches(
      raw.prefetchBatches == null ? state.aiPrefetchBatches : raw.prefetchBatches
    ),
    requestItems: normalizeAiRequestItems(
      raw.requestItems == null ? state.aiRequestItems : raw.requestItems,
      state.aiRequestItems
    ),
    rateLimitRpm: normalizeAiRateLimitRpm(
      raw.rateLimitRpm,
      state.aiRateLimitRpm == null ? 0 : state.aiRateLimitRpm
    ),
    maxConcurrency: normalizeAiMaxConcurrency(
      raw.maxConcurrency,
      state.aiMaxConcurrency == null ? DEFAULTS.aiMaxConcurrency : state.aiMaxConcurrency
    )
  };
  if (!profile.name) profile.name = aiConfigProfileFallbackName(profile, index);
  return profile;
}

export function activeAiConfigProfile(): AiConfigProfile | null {
  return popupState.aiConfigProfileStore.profiles.find(
    (profile) => profile.id === popupState.aiConfigProfileStore.activeId
  ) || popupState.aiConfigProfileStore.profiles[0] || null;
}

export function persistAiConfigProfileStore(): Promise<unknown> {
  const snapshot: AiConfigProfileStore = {
    activeId: popupState.aiConfigProfileStore.activeId,
    profiles: popupState.aiConfigProfileStore.profiles.map((profile) => ({ ...profile }))
  };
  popupState.aiConfigProfilePersist = popupState.aiConfigProfilePersist.catch(() => {}).then(() =>
    chrome.storage.local.set({ [AI_CONFIG_PROFILE_STORE_KEY]: snapshot })
  );
  return popupState.aiConfigProfilePersist;
}

export function updateActiveAiConfigProfile(
  patch: Partial<AiConfigProfile> | null | undefined,
  expectedProfileId?: string
): Promise<boolean> {
  const profile = activeAiConfigProfile();
  if (!profile || !patch || typeof patch !== "object") return Promise.resolve(false);
  if (expectedProfileId && profile.id !== expectedProfileId) return Promise.resolve(false);
  Object.assign(profile, patch);
  const normalized = normalizeAiConfigProfile(profile, 0);
  Object.assign(profile, normalized, { id: profile.id });
  if (typeof paintAiConfigProfileManager === "function") paintAiConfigProfileManager();
  else paintAiProfileRenameMode();
  return persistAiConfigProfileStore().then(() => true);
}

export async function allocateNextAiRevision(): Promise<number> {
  const state = popupState.settings;
  let storedRev = 0;
  try {
    const got = await chrome.storage.sync.get({ aiExtraBodyRevision: 0 });
    storedRev = Math.max(0, Number(got && got.aiExtraBodyRevision) || 0);
  } catch (_e) { /* use in-memory counter */ }
  state.aiExtraBodyRevision = Math.max(
    Math.max(0, Number(state.aiExtraBodyRevision) || 0),
    storedRev
  ) + 1;
  return state.aiExtraBodyRevision;
}

export async function readAiCredentialState(): Promise<Record<string, string>> {
  const stored = await chrome.storage.local.get({ aiApiKeys: {} });
  const keys = stored.aiApiKeys && typeof stored.aiApiKeys === "object"
    ? { ...(stored.aiApiKeys as Record<string, string>) } : {};
  popupState.cachedAiApiKeys = { ...keys };
  return keys;
}

export async function loadCurrentAiApiKey(): Promise<string> {
  const keys = await readAiCredentialState();
  const scope = aiCredentialScope(popupState.settings.aiBaseUrl);
  const input = $<HTMLInputElement>("aiApiKey");
  if (input) input.value = scope ? String(keys[scope] || "") : "";
  return String((scope && keys[scope]) || "").trim();
}

export function saveCurrentAiApiKey(value: unknown): Promise<boolean> {
  const baseInput = $<HTMLInputElement>("aiBaseUrl");
  if (baseInput && !normalizeAiBaseUrl(baseInput.value)) return Promise.resolve(false);
  const profile = activeAiConfigProfile();
  const expectedProfileId = profile ? profile.id : "";
  const key = String(value || "").trim();
  return serializeAiProfileMutation(async () => {
    const scope = aiCredentialScope(popupState.settings.aiBaseUrl);
    if (!scope) return false;
    const keys = await readAiCredentialState();
    const previousKey = String(keys[scope] || "").trim();
    const currentProfile = activeAiConfigProfile();
    if (expectedProfileId && currentProfile && currentProfile.id !== expectedProfileId) return false;
    if (previousKey === key && (!currentProfile || currentProfile.apiKey === key)) return false;
    if (key) keys[scope] = key;
    else delete keys[scope];
    popupState.cachedAiApiKeys = { ...keys };
    await chrome.storage.local.set({ aiApiKeys: keys });
    await updateActiveAiConfigProfile({ apiKey: key }, expectedProfileId);
    const rev = await allocateNextAiRevision();
    setKey("aiExtraBodyRevision", rev);
    return true;
  });
}

export async function readAiExtraBodyProfiles(): Promise<Record<string, string>> {
  const stored = await chrome.storage.local.get({ aiExtraBodyProfiles: {} });
  const profiles = stored.aiExtraBodyProfiles && typeof stored.aiExtraBodyProfiles === "object"
    ? { ...(stored.aiExtraBodyProfiles as Record<string, string>) } : {};
  popupState.cachedAiExtraBodyProfiles = { ...profiles };
  return profiles;
}

function aiExtraBodyErrorMessage(parsed: AiExtraBodyResult | null | undefined): string {
  if (parsed && parsed.error === "reservedKey") {
    return t("aiExtraBodyReserved", "额外参数不能覆盖字幕协议的核心字段。");
  }
  if (parsed && parsed.error === "forbiddenKey") {
    return t("aiExtraBodyUnsafe", "参数包含不安全的对象字段。");
  }
  if (parsed && ["tooLarge", "tooDeep", "tooManyKeys"].includes(parsed.error)) {
    return t("aiExtraBodyTooComplex", "参数过大或嵌套过深，请精简后重试。");
  }
  return t("aiExtraBodyInvalid", "请输入有效的 JSON 对象。");
}

function setAiExtraBodyMessage(text: string, kind: string): void {
  const el = $("aiExtraBodyMsg");
  if (!el) return;
  el.textContent = text || "";
  el.classList.toggle("warn", kind === "warn");
  el.hidden = !text;
}

function prettyAiExtraBody(canonical: string): string {
  try { return JSON.stringify(JSON.parse(canonical || "{}"), null, 2); }
  catch (_e) { return String(canonical || "{}"); }
}

export async function loadCurrentAiExtraBody(): Promise<string> {
  const state = popupState.settings;
  const scope = aiRequestProfileScope(state.aiBaseUrl, state.aiModel, state.aiProviderType);
  const legacyScope = aiRequestProfileScope(state.aiBaseUrl, state.aiModel);
  const profiles = await readAiExtraBodyProfiles();
  if (scope !== aiRequestProfileScope(state.aiBaseUrl, state.aiModel, state.aiProviderType)) return "{}";
  const raw = scope
    ? String(profiles[scope] || (legacyScope && legacyScope !== scope ? profiles[legacyScope] : "") || "")
    : "";
  const parsed = parseAiExtraBody(raw);
  const input = $<HTMLTextAreaElement>("aiExtraBody");
  if (input) {
    input.value = parsed.ok ? prettyAiExtraBody(parsed.canonical) : raw;
    input.setAttribute("aria-invalid", String(!parsed.ok));
  }
  setAiExtraBodyMessage(
    parsed.ok ? "" : aiExtraBodyErrorMessage(parsed),
    parsed.ok ? "" : "warn"
  );
  return parsed.ok ? parsed.canonical : "{}";
}

interface PersistExtraBodyOptions {
  suppressRevision?: boolean;
  scope?: string;
  profileId?: string;
}

export async function persistCurrentAiExtraBody(value: string, options?: PersistExtraBodyOptions): Promise<boolean> {
  const generation = popupState.aiExtraBodySaveGeneration;
  const suppressRevision = !!(options && options.suppressRevision);
  const input = $<HTMLTextAreaElement>("aiExtraBody");
  const state = popupState.settings;
  const scope = (options && options.scope) ||
    aiRequestProfileScope(state.aiBaseUrl, state.aiModel, state.aiProviderType);
  const activeProfile = activeAiConfigProfile();
  const expectedProfileId = (options && options.profileId) || (activeProfile && activeProfile.id) || "";
  const parsed = parseAiExtraBody(value);
  if (!scope || !parsed.ok) {
    if (input) input.setAttribute("aria-invalid", "true");
    setAiExtraBodyMessage(
      scope ? aiExtraBodyErrorMessage(parsed)
        : t("aiBaseMissing", "请输入有效的 API Base URL 和模型名。"),
      "warn"
    );
    return false;
  }
  try {
    const profiles = await readAiExtraBodyProfiles();
    if (generation !== popupState.aiExtraBodySaveGeneration) return false;
    const previous = parseAiExtraBody(profiles[scope] || "");
    if (parsed.canonical === "{}") delete profiles[scope];
    else profiles[scope] = parsed.canonical;
    popupState.cachedAiExtraBodyProfiles = { ...profiles };
    await chrome.storage.local.set({ aiExtraBodyProfiles: profiles });
    if (generation !== popupState.aiExtraBodySaveGeneration) return false;
    await updateActiveAiConfigProfile({ extraBody: parsed.canonical }, expectedProfileId);
    if (generation !== popupState.aiExtraBodySaveGeneration) return false;
    const activeEl = typeof document === "object" && document ? document.activeElement : null;
    if (input && popupState.aiExtraBodyQueuedValue == null && activeEl !== input && input.value === value) {
      input.value = prettyAiExtraBody(parsed.canonical);
    }
    if (input) input.setAttribute("aria-invalid", "false");
    if (!suppressRevision && (!previous.ok || previous.canonical !== parsed.canonical)) {
      const rev = await allocateNextAiRevision();
      setKey("aiExtraBodyRevision", rev);
    }
    setAiExtraBodyMessage("", "");
    return true;
  } catch (_e) {
    if (generation === popupState.aiExtraBodySaveGeneration) {
      setAiExtraBodyMessage(t("aiExtraBodySaveFailed", "参数保存失败，请重试。"), "warn");
    }
    return false;
  }
}

export function saveCurrentAiExtraBody(value: string, options?: PersistExtraBodyOptions): Promise<boolean> {
  const state = popupState.settings;
  const activeProfile = activeAiConfigProfile();
  // Capture target scope and profileId synchronously so a subsequent
  // aiBaseUrl/profile switch cannot redirect this save onto the new scope.
  const capturedOptions: PersistExtraBodyOptions = {
    ...(options && typeof options === "object" ? options : {}),
    scope: (options && options.scope) ||
      aiRequestProfileScope(state.aiBaseUrl, state.aiModel, state.aiProviderType),
    profileId: (options && options.profileId) || (activeProfile && activeProfile.id) || ""
  };
  popupState.aiExtraBodySavePending = popupState.aiExtraBodySavePending
    .catch(() => false)
    .then(() => persistCurrentAiExtraBody(value, capturedOptions));
  return popupState.aiExtraBodySavePending;
}

export function scheduleAiExtraBodySave(value: unknown, delay = 360): void {
  popupState.aiExtraBodyQueuedValue = String(value == null ? "" : value);
  if (popupState.aiExtraBodySaveTimer) clearTimeout(popupState.aiExtraBodySaveTimer);
  popupState.aiExtraBodySaveTimer = setTimeout(() => { void flushAiExtraBodySave(); }, delay);
}

export function cancelPendingAiExtraBodySave(): void {
  popupState.aiExtraBodySaveGeneration++;
  if (popupState.aiExtraBodySaveTimer) clearTimeout(popupState.aiExtraBodySaveTimer);
  popupState.aiExtraBodySaveTimer = null;
  popupState.aiExtraBodyQueuedValue = null;
}

export function flushAiExtraBodySave(options?: PersistExtraBodyOptions): Promise<boolean> {
  if (popupState.aiExtraBodySaveTimer) clearTimeout(popupState.aiExtraBodySaveTimer);
  popupState.aiExtraBodySaveTimer = null;
  if (popupState.aiExtraBodyQueuedValue == null) return popupState.aiExtraBodySavePending;
  const value = popupState.aiExtraBodyQueuedValue;
  popupState.aiExtraBodyQueuedValue = null;
  return saveCurrentAiExtraBody(value, options);
}

export function flushPendingPopupEditsSync(): void {
  if (!popupState.aiConfigProfileReady || popupState.aiDomHydrating) return;
  const profile = activeAiConfigProfile();
  if (!profile) return;
  const state = popupState.settings;
  const localPatch: Record<string, unknown> = {};
  const syncPatch: Record<string, unknown> = {};
  let profileDirty = false;
  let needRevision = false;

  // Flush pending debounced #aiExtraBody synchronously from in-memory mirror.
  if (popupState.aiExtraBodySaveTimer) {
    clearTimeout(popupState.aiExtraBodySaveTimer);
    popupState.aiExtraBodySaveTimer = null;
  }
  if (popupState.aiExtraBodyQueuedValue != null) {
    const rawExtra = popupState.aiExtraBodyQueuedValue;
    popupState.aiExtraBodyQueuedValue = null;
    const scope = aiRequestProfileScope(state.aiBaseUrl, state.aiModel, state.aiProviderType);
    const parsed = parseAiExtraBody(rawExtra);
    if (scope && parsed.ok) {
      const prev = parseAiExtraBody(popupState.cachedAiExtraBodyProfiles[scope] || "");
      if (!prev.ok || prev.canonical !== parsed.canonical) {
        if (parsed.canonical === "{}") delete popupState.cachedAiExtraBodyProfiles[scope];
        else popupState.cachedAiExtraBodyProfiles[scope] = parsed.canonical;
        localPatch.aiExtraBodyProfiles = { ...popupState.cachedAiExtraBodyProfiles };
        profile.extraBody = parsed.canonical;
        profileDirty = true;
        needRevision = true;
      }
    }
  }

  // Flush dirty API key input synchronously if user closed popup before blur/change.
  // Never overwrite saved credentials when #aiBaseUrl currently holds an invalid URL.
  const keyInput = $<HTMLInputElement>("aiApiKey");
  const baseUrlGuardInput = $<HTMLInputElement>("aiBaseUrl");
  const baseUrlInputValid = !baseUrlGuardInput || !!normalizeAiBaseUrl(baseUrlGuardInput.value);
  const keyScope = aiCredentialScope(state.aiBaseUrl);
  if (keyInput && keyScope && baseUrlInputValid) {
    const trimmedKey = String(keyInput.value || "").trim();
    const savedKey = String(popupState.cachedAiApiKeys[keyScope] || "").trim();
    if (trimmedKey !== savedKey) {
      if (trimmedKey) popupState.cachedAiApiKeys[keyScope] = trimmedKey;
      else delete popupState.cachedAiApiKeys[keyScope];
      localPatch.aiApiKeys = { ...popupState.cachedAiApiKeys };
      profile.apiKey = trimmedKey;
      profileDirty = true;
      needRevision = true;
    }
  }

  // Flush dirty target language synchronously.
  const targetLangInput = $<HTMLSelectElement>("targetLang");
  if (targetLangInput) {
    const nextLang = normalizeTargetLang(targetLangInput.value);
    if (nextLang !== state.targetLang) {
      state.targetLang = nextLang;
      profile.targetLang = nextLang;
      syncPatch.targetLang = nextLang;
      profileDirty = true;
    }
  }

  // Flush dirty provider protocol synchronously.
  let endpointChanged = false;
  const providerInput = $<HTMLSelectElement>("aiProviderType");
  if (providerInput) {
    const nextProvider = normalizeAiProviderType(providerInput.value, state.aiProviderType);
    if (nextProvider !== state.aiProviderType) {
      state.aiProviderType = nextProvider;
      profile.providerType = nextProvider;
      syncPatch.aiProviderType = nextProvider;
      profileDirty = true;
      endpointChanged = true;
    }
  }

  // Flush dirty API Base URL synchronously (e.g. if popup closes during
  // optional host-permission prompt or before blur).
  const baseUrlInput = $<HTMLInputElement>("aiBaseUrl");
  if (baseUrlInput) {
    const normalizedUrl = normalizeAiBaseUrl(baseUrlInput.value);
    if (normalizedUrl && normalizedUrl !== state.aiBaseUrl) {
      state.aiBaseUrl = normalizedUrl;
      profile.baseUrl = normalizedUrl;
      syncPatch.aiBaseUrl = normalizedUrl;
      const newKeyScope = aiCredentialScope(normalizedUrl);
      profile.apiKey = newKeyScope ? String(popupState.cachedAiApiKeys[newKeyScope] || "").trim() : "";
      profileDirty = true;
      endpointChanged = true;
    }
  }

  // Flush dirty model input synchronously.
  const modelInput = $<HTMLInputElement>("aiModel");
  if (modelInput) {
    const trimmedModel = String(modelInput.value || "").trim().slice(0, 160);
    if (trimmedModel && trimmedModel !== state.aiModel) {
      state.aiModel = trimmedModel;
      profile.model = trimmedModel;
      syncPatch.aiModel = trimmedModel;
      profileDirty = true;
      endpointChanged = true;
    }
  }
  if (endpointChanged) {
    const nextScope = aiRequestProfileScope(state.aiBaseUrl, state.aiModel, state.aiProviderType);
    const parsedScopeExtra = parseAiExtraBody(
      nextScope ? String(popupState.cachedAiExtraBodyProfiles[nextScope] || "") : ""
    );
    profile.extraBody = parsedScopeExtra.ok ? parsedScopeExtra.canonical : "{}";
  }

  if (Array.isArray(AI_TUNING_FIELDS)) {
    for (const [id, normalize, profileField] of AI_TUNING_FIELDS) {
      const input = $<HTMLInputElement>(id);
      if (!input) continue;
      const value = normalize(input.value);
      if (value !== state[id]) {
        state[id] = value;
        profile[profileField] = value;
        syncPatch[id] = value;
        profileDirty = true;
      }
    }
  }

  if (profileDirty) {
    localPatch[AI_CONFIG_PROFILE_STORE_KEY] = {
      activeId: popupState.aiConfigProfileStore.activeId,
      profiles: popupState.aiConfigProfileStore.profiles.map((entry) => ({ ...entry }))
    };
  }
  if (needRevision) {
    state.aiExtraBodyRevision = Math.max(0, Number(state.aiExtraBodyRevision) || 0) + 1;
    syncPatch.aiExtraBodyRevision = state.aiExtraBodyRevision;
  }
  if (Object.keys(localPatch).length) {
    try { void chrome.storage.local.set(localPatch); } catch (_e) { /* closing */ }
  }
  if (Object.keys(syncPatch).length) {
    try { void chrome.storage.sync.set(syncPatch); } catch (_e) { /* closing */ }
  }
}

export function paintAiProfileRenameMode(): void {
  const select = $("aiProfileSelect");
  const editor = $<HTMLInputElement>("aiProfileNameEditor");
  const create = $("newAiProfile");
  const rename = $("renameAiProfile");
  const cancel = $("cancelRenameAiProfile");
  const remove = $("deleteAiProfile");
  if (!select || !editor) return;
  const row = select.closest && select.closest(".ai-profile-switch-row");
  if (row && row.classList) row.classList.toggle("renaming", popupState.aiProfileRenameActive);
  select.hidden = popupState.aiProfileRenameActive;
  editor.hidden = !popupState.aiProfileRenameActive;
  if (create) create.hidden = popupState.aiProfileRenameActive;
  if (cancel) cancel.hidden = !popupState.aiProfileRenameActive;
  if (remove) remove.hidden = popupState.aiProfileRenameActive;
  if (rename) {
    rename.textContent = popupState.aiProfileRenameActive
      ? t("aiProfileSaveName", "保存")
      : t("aiProfileRename", "重命名");
  }
}

export function reorderAiConfigProfiles(profileId: string, targetId: string): boolean {
  const from = popupState.aiConfigProfileStore.profiles.findIndex((profile) => profile.id === profileId);
  const to = popupState.aiConfigProfileStore.profiles.findIndex((profile) => profile.id === targetId);
  if (from < 0 || to < 0 || from === to) return false;
  const [profile] = popupState.aiConfigProfileStore.profiles.splice(from, 1);
  popupState.aiConfigProfileStore.profiles.splice(to, 0, profile);
  return true;
}

export async function materializeAiConfigProfile(profile: AiConfigProfile | null, forceRevision?: boolean): Promise<void> {
  if (!profile) return;
  const state = popupState.settings;
  const providerType = normalizeAiProviderType(profile.providerType, inferAiProviderType(profile.baseUrl));
  const [keys, extras] = await Promise.all([
    readAiCredentialState(), readAiExtraBodyProfiles()
  ]);
  const credentialScope = aiCredentialScope(profile.baseUrl);
  const requestScope = aiRequestProfileScope(profile.baseUrl, profile.model, providerType);
  const previousKey = credentialScope ? String(keys[credentialScope] || "").trim() : "";
  const previousExtra = parseAiExtraBody(requestScope ? extras[requestScope] || "" : "");
  const hadKey = credentialScope ? Object.prototype.hasOwnProperty.call(keys, credentialScope) : false;
  const hadExtra = requestScope ? Object.prototype.hasOwnProperty.call(extras, requestScope) : false;
  if (credentialScope) {
    if (profile.apiKey) keys[credentialScope] = profile.apiKey;
    else delete keys[credentialScope];
  }
  if (requestScope) {
    if (profile.extraBody && profile.extraBody !== "{}") extras[requestScope] = profile.extraBody;
    else delete extras[requestScope];
  }
  const keyWriteNeeded = !!credentialScope &&
    (profile.apiKey ? previousKey !== profile.apiKey || !hadKey : hadKey);
  const extraWriteNeeded = !!requestScope &&
    (profile.extraBody && profile.extraBody !== "{}"
      ? !previousExtra.ok || previousExtra.canonical !== profile.extraBody || !hadExtra
      : hadExtra);
  if (keyWriteNeeded || extraWriteNeeded || forceRevision) {
    popupState.cachedAiApiKeys = { ...keys };
    popupState.cachedAiExtraBodyProfiles = { ...extras };
    await chrome.storage.local.set({ aiApiKeys: keys, aiExtraBodyProfiles: extras });
  }

  const changed = state.targetLang !== profile.targetLang ||
    state.aiProviderType !== providerType ||
    state.aiBaseUrl !== profile.baseUrl ||
    state.aiModel !== profile.model ||
    state.aiContextPast !== profile.contextPast ||
    state.aiContextFuture !== profile.contextFuture ||
    state.aiPrefetchBatches !== profile.prefetchBatches ||
    state.aiRequestItems !== profile.requestItems ||
    state.aiRateLimitRpm !== profile.rateLimitRpm ||
    state.aiMaxConcurrency !== profile.maxConcurrency;
  const materialChanged = previousKey !== profile.apiKey || !previousExtra.ok ||
    previousExtra.canonical !== profile.extraBody;
  state.targetLang = profile.targetLang;
  state.aiProviderType = providerType;
  state.aiBaseUrl = profile.baseUrl;
  state.aiModel = profile.model;
  state.aiContextPast = profile.contextPast;
  state.aiContextFuture = profile.contextFuture;
  state.aiPrefetchBatches = profile.prefetchBatches;
  state.aiRequestItems = profile.requestItems;
  state.aiRateLimitRpm = profile.rateLimitRpm;
  state.aiMaxConcurrency = profile.maxConcurrency;
  if (changed || materialChanged || forceRevision) {
    await allocateNextAiRevision();
    await writeSyncSerialized({
      targetLang: state.targetLang,
      aiProviderType: state.aiProviderType,
      aiBaseUrl: state.aiBaseUrl,
      aiModel: state.aiModel,
      aiContextPast: state.aiContextPast,
      aiContextFuture: state.aiContextFuture,
      aiPrefetchBatches: state.aiPrefetchBatches,
      aiRequestItems: state.aiRequestItems,
      aiRateLimitRpm: state.aiRateLimitRpm,
      aiMaxConcurrency: state.aiMaxConcurrency,
      aiExtraBodyRevision: state.aiExtraBodyRevision
    });
  }
}

export async function initializeAiConfigProfiles(localValue?: Record<string, unknown> | null): Promise<void> {
  const local = localValue && typeof localValue === "object" ? localValue :
    await chrome.storage.local.get({
      [AI_CONFIG_PROFILE_STORE_KEY]: null, aiApiKeys: {}, aiExtraBodyProfiles: {}
    });
  const state = popupState.settings;
  const rawStore = local[AI_CONFIG_PROFILE_STORE_KEY] as Partial<AiConfigProfileStore> | null | undefined;
  popupState.cachedAiApiKeys = local.aiApiKeys && typeof local.aiApiKeys === "object"
    ? { ...(local.aiApiKeys as Record<string, string>) } : {};
  popupState.cachedAiExtraBodyProfiles = local.aiExtraBodyProfiles && typeof local.aiExtraBodyProfiles === "object"
    ? { ...(local.aiExtraBodyProfiles as Record<string, string>) } : {};
  const rawProfiles = rawStore && Array.isArray(rawStore.profiles) ? rawStore.profiles : [];
  const profiles = rawProfiles.map(normalizeAiConfigProfile);
  if (!profiles.length) {
    const keys = local.aiApiKeys && typeof local.aiApiKeys === "object"
      ? (local.aiApiKeys as Record<string, string>) : {};
    const extras = local.aiExtraBodyProfiles && typeof local.aiExtraBodyProfiles === "object"
      ? (local.aiExtraBodyProfiles as Record<string, string>) : {};
    const credentialScope = aiCredentialScope(state.aiBaseUrl);
    const requestScope = aiRequestProfileScope(state.aiBaseUrl, state.aiModel, state.aiProviderType);
    const legacyScope = aiRequestProfileScope(state.aiBaseUrl, state.aiModel);
    profiles.push(normalizeAiConfigProfile({
      name: "",
      targetLang: state.targetLang,
      providerType: state.aiProviderType,
      baseUrl: state.aiBaseUrl,
      model: state.aiModel,
      apiKey: keys[credentialScope] || "",
      extraBody: extras[requestScope] || extras[legacyScope] || "{}",
      contextPast: state.aiContextPast,
      contextFuture: state.aiContextFuture,
      prefetchBatches: state.aiPrefetchBatches,
      requestItems: state.aiRequestItems,
      rateLimitRpm: state.aiRateLimitRpm,
      maxConcurrency: state.aiMaxConcurrency
    }, 0));
  }
  const wanted = String((rawStore && rawStore.activeId) || "");
  popupState.aiConfigProfileStore = {
    activeId: profiles.some((profile) => profile.id === wanted) ? wanted : profiles[0].id,
    profiles
  };
  popupState.aiConfigProfileReady = true;
  if (JSON.stringify(rawStore || null) !== JSON.stringify(popupState.aiConfigProfileStore)) {
    await persistAiConfigProfileStore();
  }
  await materializeAiConfigProfile(activeAiConfigProfile(), false);
  if (typeof paintAiConfigProfileManager === "function") paintAiConfigProfileManager();
}

export function serializeAiProfileMutation<T>(task: () => Promise<T> | T): Promise<T> {
  const next = popupState.aiProfileMutationChain.catch(() => {}).then(task);
  popupState.aiProfileMutationChain = next;
  return next;
}

export async function refreshAfterAiProfileSwitch(): Promise<void> {
  if (typeof bindUI === "function") bindUI();
  if (typeof paintAiConfigProfileManager === "function") paintAiConfigProfileManager();
  const keyInput = $<HTMLInputElement>("aiApiKey");
  if (keyInput) keyInput.type = "password";
  const toggleBtn = $("toggleApiKey");
  if (toggleBtn) toggleBtn.textContent = t("showApiKey", "显示");
  await Promise.all([loadCurrentAiApiKey(), loadCurrentAiExtraBody()]);
  if (typeof refreshEngineStatus === "function") void refreshEngineStatus();
}

export function switchAiConfigProfile(id: string): Promise<void> {
  return serializeAiProfileMutation(async () => {
    const profile = popupState.aiConfigProfileStore.profiles.find((entry) => entry.id === id);
    if (!profile || profile.id === popupState.aiConfigProfileStore.activeId) return;
    popupState.aiDomHydrating = true;
    try {
      await flushAiExtraBodySave({ suppressRevision: true });
      popupState.aiConfigProfileStore.activeId = profile.id;
      await persistAiConfigProfileStore();
      await materializeAiConfigProfile(profile, true);
      if (typeof clearAiSessionStatus === "function") await clearAiSessionStatus();
      await refreshAfterAiProfileSwitch();
    } finally {
      popupState.aiDomHydrating = false;
    }
  });
}

export function createAiConfigProfile(): Promise<void> {
  return serializeAiProfileMutation(async () => {
    popupState.aiDomHydrating = true;
    try {
      await flushAiExtraBodySave({ suppressRevision: true });
      const source = activeAiConfigProfile();
      const baseName = t("aiProfileNewName", "新配置");
      let suffix = popupState.aiConfigProfileStore.profiles.length + 1;
      let name = `${baseName} ${suffix}`;
      const names = new Set(popupState.aiConfigProfileStore.profiles.map((profile) => profile.name));
      while (names.has(name)) name = `${baseName} ${++suffix}`;
      const profile = normalizeAiConfigProfile({ ...source, id: newAiConfigProfileId(), name }, 0);
      popupState.aiConfigProfileStore.profiles.push(profile);
      popupState.aiConfigProfileStore.activeId = profile.id;
      await persistAiConfigProfileStore();
      await materializeAiConfigProfile(profile, false);
      await refreshAfterAiProfileSwitch();
      startAiConfigProfileRename();
    } finally {
      popupState.aiDomHydrating = false;
    }
  });
}

export function startAiConfigProfileRename(): void {
  const profile = activeAiConfigProfile();
  if (!profile) return;
  popupState.aiProfileRenameActive = true;
  const editor = $<HTMLInputElement>("aiProfileNameEditor");
  if (!editor) return;
  editor.value = profile.name;
  paintAiProfileRenameMode();
  editor.focus();
  editor.select();
}

export async function finishAiConfigProfileRename(save: boolean): Promise<void> {
  const profile = activeAiConfigProfile();
  if (!popupState.aiProfileRenameActive || !profile) return;
  const editor = $<HTMLInputElement>("aiProfileNameEditor");
  const name = String(editor ? editor.value : "").trim().slice(0, 60) ||
    aiConfigProfileFallbackName(profile, 0);
  popupState.aiProfileRenameActive = false;
  if (save) await updateActiveAiConfigProfile({ name }, profile.id);
  else if (typeof paintAiConfigProfileManager === "function") paintAiConfigProfileManager();
  else paintAiProfileRenameMode();
  const trigger = $("aiProfileSelectButton");
  if (trigger && typeof trigger.focus === "function") trigger.focus();
}

async function pruneOrphanedAiProfileScopes(): Promise<void> {
  const activeKeyScopes = new Set(
    popupState.aiConfigProfileStore.profiles
      .map((profile) => aiCredentialScope(profile.baseUrl))
      .filter(Boolean)
  );
  const activeRequestScopes = new Set<string>();
  for (const profile of popupState.aiConfigProfileStore.profiles) {
    const scoped = aiRequestProfileScope(profile.baseUrl, profile.model, profile.providerType);
    if (scoped) activeRequestScopes.add(scoped);
  }
  const [keys, extras] = await Promise.all([readAiCredentialState(), readAiExtraBodyProfiles()]);
  let changed = false;
  for (const scope of Object.keys(keys)) {
    if (!activeKeyScopes.has(scope)) { delete keys[scope]; changed = true; }
  }
  for (const scope of Object.keys(extras)) {
    if (!activeRequestScopes.has(scope)) { delete extras[scope]; changed = true; }
  }
  if (changed) {
    popupState.cachedAiApiKeys = { ...keys };
    popupState.cachedAiExtraBodyProfiles = { ...extras };
    await chrome.storage.local.set({ aiApiKeys: keys, aiExtraBodyProfiles: extras });
  }
}

export function deleteActiveAiConfigProfile(): Promise<void> {
  const btn = $<HTMLButtonElement>("deleteAiProfile");
  if (btn && btn.disabled) return Promise.resolve();
  return serializeAiProfileMutation(async () => {
    if (popupState.aiConfigProfileStore.profiles.length <= 1) return;
    if (!confirm(t("aiProfileDeleteConfirm", "确定删除当前配置吗？"))) return;
    if (btn) btn.disabled = true;
    popupState.aiDomHydrating = true;
    try {
      cancelPendingAiExtraBodySave();
      await popupState.aiExtraBodySavePending.catch(() => {});
      const index = popupState.aiConfigProfileStore.profiles.findIndex(
        (profile) => profile.id === popupState.aiConfigProfileStore.activeId
      );
      const safeIndex = Math.max(0, index);
      popupState.aiConfigProfileStore.profiles.splice(safeIndex, 1);
      const next = popupState.aiConfigProfileStore.profiles[
        Math.min(safeIndex, popupState.aiConfigProfileStore.profiles.length - 1)
      ];
      popupState.aiConfigProfileStore.activeId = next.id;
      await persistAiConfigProfileStore();
      await pruneOrphanedAiProfileScopes();
      await materializeAiConfigProfile(next, true);
      if (typeof clearAiSessionStatus === "function") await clearAiSessionStatus();
      await refreshAfterAiProfileSwitch();
    } finally {
      popupState.aiDomHydrating = false;
      if (btn) btn.disabled = popupState.aiConfigProfileStore.profiles.length <= 1;
    }
  });
}

export async function rehydratePopupUi(
  profileLocal?: Record<string, unknown>,
  onLoadGlossaries?: () => Promise<void> | void
): Promise<void> {
  await initializeAiConfigProfiles(profileLocal);
  if (typeof onLoadGlossaries === "function") {
    await onLoadGlossaries();
  }
  if (typeof bindUI === "function") bindUI();
  await Promise.all([loadCurrentAiApiKey(), loadCurrentAiExtraBody()]);
  const apiKeyInput = $<HTMLInputElement>("aiApiKey");
  if (apiKeyInput) apiKeyInput.type = "password";
  const toggleApiKey = $("toggleApiKey");
  if (toggleApiKey) toggleApiKey.textContent = t("showApiKey", "显示");
  if (typeof refreshEngineStatus === "function") void refreshEngineStatus();
}
