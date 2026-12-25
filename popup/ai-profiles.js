// Local AI configuration profiles and endpoint-specific secrets/options.
"use strict";

const AI_CONFIG_PROFILE_STORE_KEY = "aiConfigProfileStoreV1";
let aiConfigProfileStore = { activeId: "", profiles: [] };
let aiConfigProfileReady = false;
let aiConfigProfilePersist = Promise.resolve();
let aiExtraBodySavePending = Promise.resolve(false);
let aiExtraBodySaveTimer = null;
let aiExtraBodyQueuedValue = null;
let aiExtraBodySaveGeneration = 0;
let aiProfileMutationChain = Promise.resolve();
let aiProfileRenameActive = false;
let aiProfileMenuOpen = false;
let aiProfileDrag = null;
let aiProfileSuppressClick = false;
// In-memory mirrors of local credential & extraBody maps so pagehide can
// dispatch storage.local.set synchronously without a preceding await.
let cachedAiApiKeys = {};
let cachedAiExtraBodyProfiles = {};

function newAiConfigProfileId() {
  try { return crypto.randomUUID(); }
  catch (_e) { return `profile-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`; }
}

function aiConfigProfileFallbackName(profile, index) {
  const baseUrl = YTDS_SHARED.normalizeAiBaseUrl(profile && profile.baseUrl);
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    if (host === "api.deepseek.com") return "DeepSeek";
    if (host === "generativelanguage.googleapis.com") return "Gemini";
  } catch (_e) { /* incomplete profile */ }
  return String(profile && profile.model || "").trim() ||
    `${t("aiProfileDefaultName", "配置")} ${index + 1}`;
}

function normalizeAiConfigProfile(value, index) {
  const raw = value && typeof value === "object" ? value : {};
  const parsedExtra = YTDS_SHARED.parseAiExtraBody(raw.extraBody || "");
  const profileBaseUrl = YTDS_SHARED.normalizeAiBaseUrl(raw.baseUrl) ||
    YTDS_SHARED.AI_DEFAULT_BASE_URL;
  const profileModel = (String(raw.model == null ? "" : raw.model).trim() ||
    YTDS_SHARED.AI_DEFAULT_MODEL).slice(0, 160);
  const profile = {
    id: String(raw.id || "").trim() || newAiConfigProfileId(),
    name: String(raw.name || "").trim().slice(0, 60),
    targetLang: YTDS_SHARED.normalizeTargetLang(raw.targetLang || state.targetLang),
    baseUrl: profileBaseUrl,
    model: profileModel,
    apiKey: String(raw.apiKey || "").trim(),
    extraBody: parsedExtra.ok ? parsedExtra.canonical : "{}",
    contextPast: YTDS_SHARED.normalizeAiContextCount(
      raw.contextPast, state.aiContextPast
    ),
    contextFuture: YTDS_SHARED.normalizeAiContextCount(
      raw.contextFuture, state.aiContextFuture
    ),
    prefetchBatches: YTDS_SHARED.normalizeAiPrefetchBatches(
      raw.prefetchBatches == null ? state.aiPrefetchBatches : raw.prefetchBatches
    ),
    requestItems: YTDS_SHARED.normalizeAiRequestItems(
      raw.requestItems == null ? state.aiRequestItems : raw.requestItems,
      state.aiRequestItems
    ),
    rateLimitRpm: YTDS_SHARED.normalizeAiRateLimitRpm(
      raw.rateLimitRpm,
      state.aiRateLimitRpm == null ? 0 : state.aiRateLimitRpm
    ),
    maxConcurrency: YTDS_SHARED.normalizeAiMaxConcurrency(
      raw.maxConcurrency,
      state.aiMaxConcurrency == null ? YTDS_SHARED.DEFAULTS.aiMaxConcurrency : state.aiMaxConcurrency
    )
  };
  if (!profile.name) profile.name = aiConfigProfileFallbackName(profile, index);
  return profile;
}

function activeAiConfigProfile() {
  return aiConfigProfileStore.profiles.find(
    (profile) => profile.id === aiConfigProfileStore.activeId
  ) || aiConfigProfileStore.profiles[0] || null;
}

function persistAiConfigProfileStore() {
  const snapshot = {
    activeId: aiConfigProfileStore.activeId,
    profiles: aiConfigProfileStore.profiles.map((profile) => ({ ...profile }))
  };
  aiConfigProfilePersist = aiConfigProfilePersist.catch(() => {}).then(() =>
    chrome.storage.local.set({ [AI_CONFIG_PROFILE_STORE_KEY]: snapshot })
  );
  return aiConfigProfilePersist;
}

function updateActiveAiConfigProfile(patch, expectedProfileId) {
  const profile = activeAiConfigProfile();
  if (!profile || !patch || typeof patch !== "object") return Promise.resolve();
  if (expectedProfileId && profile.id !== expectedProfileId) return Promise.resolve();
  Object.assign(profile, patch);
  const normalized = normalizeAiConfigProfile(profile, 0);
  Object.assign(profile, normalized, { id: profile.id });
  paintAiConfigProfileManager();
  return persistAiConfigProfileStore();
}

async function allocateNextAiRevision() {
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

async function readAiCredentialState() {
  const stored = await chrome.storage.local.get({ aiApiKeys: {} });
  const keys = stored.aiApiKeys && typeof stored.aiApiKeys === "object"
    ? { ...stored.aiApiKeys } : {};
  cachedAiApiKeys = { ...keys };
  return keys;
}

async function loadCurrentAiApiKey() {
  const keys = await readAiCredentialState();
  const scope = YTDS_SHARED.aiCredentialScope(state.aiBaseUrl);
  $("aiApiKey").value = scope ? String(keys[scope] || "") : "";
  return String(scope && keys[scope] || "").trim();
}

function saveCurrentAiApiKey(value) {
  const profile = activeAiConfigProfile();
  const expectedProfileId = profile ? profile.id : "";
  const scope = YTDS_SHARED.aiCredentialScope(state.aiBaseUrl);
  const key = String(value || "").trim();
  return serializeAiProfileMutation(async () => {
    if (!scope) return false;
    const keys = await readAiCredentialState();
    const previousKey = String(keys[scope] || "").trim();
    const currentProfile = activeAiConfigProfile();
    if (expectedProfileId && currentProfile && currentProfile.id !== expectedProfileId) return false;
    if (previousKey === key && (!currentProfile || currentProfile.apiKey === key)) return false;
    if (key) keys[scope] = key;
    else delete keys[scope];
    cachedAiApiKeys = { ...keys };
    await chrome.storage.local.set({ aiApiKeys: keys });
    await updateActiveAiConfigProfile({ apiKey: key }, expectedProfileId);
    const rev = await allocateNextAiRevision();
    setKey("aiExtraBodyRevision", rev);
    return true;
  });
}

async function readAiExtraBodyProfiles() {
  const stored = await chrome.storage.local.get({ aiExtraBodyProfiles: {} });
  const profiles = stored.aiExtraBodyProfiles && typeof stored.aiExtraBodyProfiles === "object"
    ? { ...stored.aiExtraBodyProfiles } : {};
  cachedAiExtraBodyProfiles = { ...profiles };
  return profiles;
}

function aiExtraBodyErrorMessage(parsed) {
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

function setAiExtraBodyMessage(text, kind) {
  const el = $("aiExtraBodyMsg");
  if (!el) return;
  el.textContent = text || "";
  el.classList.toggle("warn", kind === "warn");
  el.hidden = !text;
}

function prettyAiExtraBody(canonical) {
  try { return JSON.stringify(JSON.parse(canonical || "{}"), null, 2); }
  catch (_e) { return String(canonical || "{}"); }
}

async function loadCurrentAiExtraBody() {
  const scope = YTDS_SHARED.aiRequestProfileScope(state.aiBaseUrl, state.aiModel);
  const profiles = await readAiExtraBodyProfiles();
  if (scope !== YTDS_SHARED.aiRequestProfileScope(state.aiBaseUrl, state.aiModel)) return "{}";
  const raw = scope ? String(profiles[scope] || "") : "";
  const parsed = YTDS_SHARED.parseAiExtraBody(raw);
  const input = $("aiExtraBody");
  input.value = parsed.ok ? prettyAiExtraBody(parsed.canonical) : raw;
  input.setAttribute("aria-invalid", String(!parsed.ok));
  setAiExtraBodyMessage(
    parsed.ok ? "" : aiExtraBodyErrorMessage(parsed),
    parsed.ok ? "" : "warn"
  );
  return parsed.ok ? parsed.canonical : "{}";
}

async function persistCurrentAiExtraBody(value, options) {
  const generation = aiExtraBodySaveGeneration;
  const suppressRevision = !!(options && options.suppressRevision);
  const input = $("aiExtraBody");
  const scope = (options && options.scope) ||
    YTDS_SHARED.aiRequestProfileScope(state.aiBaseUrl, state.aiModel);
  const expectedProfileId = (options && options.profileId) ||
    (activeAiConfigProfile() && activeAiConfigProfile().id) || "";
  const parsed = YTDS_SHARED.parseAiExtraBody(value);
  if (!scope || !parsed.ok) {
    input.setAttribute("aria-invalid", "true");
    setAiExtraBodyMessage(
      scope ? aiExtraBodyErrorMessage(parsed)
        : t("aiBaseMissing", "请输入有效的 API Base URL 和模型名。"),
      "warn"
    );
    return false;
  }
  try {
    const profiles = await readAiExtraBodyProfiles();
    if (generation !== aiExtraBodySaveGeneration) return false;
    const previous = YTDS_SHARED.parseAiExtraBody(profiles[scope] || "");
    if (parsed.canonical === "{}") delete profiles[scope];
    else profiles[scope] = parsed.canonical;
    cachedAiExtraBodyProfiles = { ...profiles };
    await chrome.storage.local.set({ aiExtraBodyProfiles: profiles });
    if (generation !== aiExtraBodySaveGeneration) return false;
    await updateActiveAiConfigProfile({ extraBody: parsed.canonical }, expectedProfileId);
    if (generation !== aiExtraBodySaveGeneration) return false;
    const activeEl = typeof document === "object" && document ? document.activeElement : null;
    if (aiExtraBodyQueuedValue == null && activeEl !== input && input.value === value) {
      input.value = prettyAiExtraBody(parsed.canonical);
    }
    input.setAttribute("aria-invalid", "false");
    if (!suppressRevision && (!previous.ok || previous.canonical !== parsed.canonical)) {
      const rev = await allocateNextAiRevision();
      setKey("aiExtraBodyRevision", rev);
    }
    setAiExtraBodyMessage("", "");
    return true;
  } catch (_e) {
    if (generation === aiExtraBodySaveGeneration) {
      setAiExtraBodyMessage(t("aiExtraBodySaveFailed", "参数保存失败，请重试。"), "warn");
    }
    return false;
  }
}

function saveCurrentAiExtraBody(value, options) {
  // Capture target scope and profileId synchronously so a subsequent
  // aiBaseUrl/profile switch cannot redirect this save onto the new scope.
  const capturedOptions = {
    ...(options && typeof options === "object" ? options : {}),
    scope: (options && options.scope) || YTDS_SHARED.aiRequestProfileScope(state.aiBaseUrl, state.aiModel),
    profileId: (options && options.profileId) || (activeAiConfigProfile() && activeAiConfigProfile().id) || ""
  };
  aiExtraBodySavePending = aiExtraBodySavePending
    .catch(() => false)
    .then(() => persistCurrentAiExtraBody(value, capturedOptions));
  return aiExtraBodySavePending;
}

function scheduleAiExtraBodySave(value, delay = 360) {
  aiExtraBodyQueuedValue = String(value == null ? "" : value);
  if (aiExtraBodySaveTimer) clearTimeout(aiExtraBodySaveTimer);
  aiExtraBodySaveTimer = setTimeout(flushAiExtraBodySave, delay);
}

function cancelPendingAiExtraBodySave() {
  aiExtraBodySaveGeneration++;
  if (aiExtraBodySaveTimer) clearTimeout(aiExtraBodySaveTimer);
  aiExtraBodySaveTimer = null;
  aiExtraBodyQueuedValue = null;
}

function flushAiExtraBodySave(options) {
  if (aiExtraBodySaveTimer) clearTimeout(aiExtraBodySaveTimer);
  aiExtraBodySaveTimer = null;
  if (aiExtraBodyQueuedValue == null) return aiExtraBodySavePending;
  const value = aiExtraBodyQueuedValue;
  aiExtraBodyQueuedValue = null;
  return saveCurrentAiExtraBody(value, options);
}

function flushPendingPopupEditsSync() {
  if (!aiConfigProfileReady) return;
  const profile = activeAiConfigProfile();
  if (!profile) return;
  const localPatch = {};
  const syncPatch = {};
  let profileDirty = false;
  let needRevision = false;

  // Flush pending debounced #aiExtraBody synchronously from in-memory mirror.
  if (aiExtraBodySaveTimer) { clearTimeout(aiExtraBodySaveTimer); aiExtraBodySaveTimer = null; }
  if (aiExtraBodyQueuedValue != null) {
    const rawExtra = aiExtraBodyQueuedValue;
    aiExtraBodyQueuedValue = null;
    const scope = YTDS_SHARED.aiRequestProfileScope(state.aiBaseUrl, state.aiModel);
    const parsed = YTDS_SHARED.parseAiExtraBody(rawExtra);
    if (scope && parsed.ok) {
      const prev = YTDS_SHARED.parseAiExtraBody(cachedAiExtraBodyProfiles[scope] || "");
      if (!prev.ok || prev.canonical !== parsed.canonical) {
        if (parsed.canonical === "{}") delete cachedAiExtraBodyProfiles[scope];
        else cachedAiExtraBodyProfiles[scope] = parsed.canonical;
        localPatch.aiExtraBodyProfiles = { ...cachedAiExtraBodyProfiles };
        profile.extraBody = parsed.canonical;
        profileDirty = true;
        needRevision = true;
      }
    }
  }

  // Flush dirty API key input synchronously if user closed popup before blur/change.
  const keyInput = $("aiApiKey");
  const keyScope = YTDS_SHARED.aiCredentialScope(state.aiBaseUrl);
  if (keyInput && keyScope) {
    const trimmedKey = String(keyInput.value || "").trim();
    const savedKey = String(cachedAiApiKeys[keyScope] || "").trim();
    if (trimmedKey !== savedKey) {
      if (trimmedKey) cachedAiApiKeys[keyScope] = trimmedKey;
      else delete cachedAiApiKeys[keyScope];
      localPatch.aiApiKeys = { ...cachedAiApiKeys };
      profile.apiKey = trimmedKey;
      profileDirty = true;
      needRevision = true;
    }
  }

  // Flush dirty model input synchronously.
  const modelInput = $("aiModel");
  if (modelInput) {
    const trimmedModel = String(modelInput.value || "").trim().slice(0, 160);
    if (trimmedModel && trimmedModel !== state.aiModel) {
      state.aiModel = trimmedModel;
      profile.model = trimmedModel;
      syncPatch.aiModel = trimmedModel;
      profileDirty = true;
    }
  }

  if (typeof AI_TUNING_FIELDS !== "undefined") {
    for (const [id, normalize, profileField] of AI_TUNING_FIELDS) {
      const input = $(id);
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
      activeId: aiConfigProfileStore.activeId,
      profiles: aiConfigProfileStore.profiles.map((entry) => ({ ...entry }))
    };
  }
  if (needRevision) {
    state.aiExtraBodyRevision = Math.max(0, Number(state.aiExtraBodyRevision) || 0) + 1;
    syncPatch.aiExtraBodyRevision = state.aiExtraBodyRevision;
  }
  if (Object.keys(localPatch).length) {
    try { chrome.storage.local.set(localPatch); } catch (_e) { /* closing */ }
  }
  if (Object.keys(syncPatch).length) {
    try { chrome.storage.sync.set(syncPatch); } catch (_e) { /* closing */ }
  }
}

function paintAiProfileRenameMode() {
  const select = $("aiProfileSelect");
  const editor = $("aiProfileNameEditor");
  const create = $("newAiProfile");
  const rename = $("renameAiProfile");
  const cancel = $("cancelRenameAiProfile");
  const remove = $("deleteAiProfile");
  if (!select || !editor) return;
  const row = select.closest && select.closest(".ai-profile-switch-row");
  if (row && row.classList) row.classList.toggle("renaming", aiProfileRenameActive);
  select.hidden = aiProfileRenameActive;
  editor.hidden = !aiProfileRenameActive;
  create.hidden = aiProfileRenameActive;
  cancel.hidden = !aiProfileRenameActive;
  remove.hidden = aiProfileRenameActive;
  rename.textContent = aiProfileRenameActive
    ? t("aiProfileSaveName", "保存")
    : t("aiProfileRename", "重命名");
}

function createAiProfileOption(profile) {
  const option = document.createElement("button");
  option.type = "button";
  option.className = "ai-profile-option";
  option.dataset.profileId = profile.id;
  option.setAttribute("role", "option");
  option.setAttribute("aria-selected", String(profile.id === aiConfigProfileStore.activeId));
  option.tabIndex = -1;
  option.textContent = profile.name;
  return option;
}

function setAiProfileMenuOpen(open, focusSelected = false) {
  const trigger = $("aiProfileSelectButton");
  const menu = $("aiProfileMenu");
  aiProfileMenuOpen = Boolean(open);
  if (!aiProfileMenuOpen) cancelAiProfileDrag();
  if (trigger) trigger.setAttribute("aria-expanded", String(aiProfileMenuOpen));
  if (menu) menu.hidden = !aiProfileMenuOpen;
  if (aiProfileMenuOpen && focusSelected && menu) {
    const selected = Array.from(menu.children).find(
      (option) => option.dataset.profileId === aiConfigProfileStore.activeId
    );
    if (selected) selected.focus();
  }
}

function paintAiConfigProfileManager() {
  const select = $("aiProfileSelect");
  if (!select || !aiConfigProfileReady) return;
  const active = activeAiConfigProfile();
  $("aiProfileSelectValue").textContent = active ? active.name : "";
  $("aiProfileMenu").replaceChildren(
    ...aiConfigProfileStore.profiles.map(createAiProfileOption)
  );
  $("deleteAiProfile").disabled = aiConfigProfileStore.profiles.length <= 1;
  paintAiProfileRenameMode();
}

function reorderAiConfigProfiles(profileId, targetId) {
  const from = aiConfigProfileStore.profiles.findIndex((profile) => profile.id === profileId);
  const to = aiConfigProfileStore.profiles.findIndex((profile) => profile.id === targetId);
  if (from < 0 || to < 0 || from === to) return false;
  const [profile] = aiConfigProfileStore.profiles.splice(from, 1);
  aiConfigProfileStore.profiles.splice(to, 0, profile);
  return true;
}

function cancelAiProfileDragTimer() {
  if (aiProfileDrag && aiProfileDrag.timer) clearTimeout(aiProfileDrag.timer);
  if (aiProfileDrag) aiProfileDrag.timer = null;
}

function cancelAiProfileDrag() {
  cancelAiProfileDragTimer();
  if (aiProfileDrag && aiProfileDrag.item) aiProfileDrag.item.classList.remove("dragging");
  aiProfileDrag = null;
  aiProfileSuppressClick = false;
}

function finishAiProfileDrag(event) {
  if (!aiProfileDrag || event.pointerId !== aiProfileDrag.pointerId) return;
  cancelAiProfileDragTimer();
  const wasActive = aiProfileDrag.active;
  const item = aiProfileDrag.item;
  item.classList.remove("dragging");
  aiProfileDrag = null;
  if (wasActive) {
    persistAiConfigProfileStore();
    setTimeout(() => { aiProfileSuppressClick = false; }, 0);
  }
}

function wireAiProfileDrag(menu) {
  menu.addEventListener("pointerdown", (event) => {
    const item = event.target.closest(".ai-profile-option");
    if (!item || event.button !== 0) return;
    cancelAiProfileDragTimer();
    aiProfileDrag = {
      active: false,
      item,
      pointerId: event.pointerId,
      profileId: item.dataset.profileId,
      startX: event.clientX,
      startY: event.clientY,
      timer: null
    };
    aiProfileDrag.timer = setTimeout(() => {
      if (!aiProfileDrag || aiProfileDrag.item !== item) return;
      if (item.setPointerCapture) {
        try {
          item.setPointerCapture(event.pointerId);
        } catch (_e) {
          cancelAiProfileDrag();
          return;
        }
      }
      aiProfileDrag.active = true;
      aiProfileSuppressClick = true;
      item.classList.add("dragging");
    }, 350);
  });
  menu.addEventListener("pointermove", (event) => {
    if (!aiProfileDrag || event.pointerId !== aiProfileDrag.pointerId) return;
    if (!aiProfileDrag.active) {
      if (Math.hypot(
        event.clientX - aiProfileDrag.startX,
        event.clientY - aiProfileDrag.startY
      ) > 7) {
        cancelAiProfileDragTimer();
      }
      return;
    }
    event.preventDefault();
    const hovered = document.elementFromPoint(event.clientX, event.clientY);
    const target = hovered && hovered.closest(".ai-profile-option");
    if (!target || target === aiProfileDrag.item || !menu.contains(target)) return;
    if (!reorderAiConfigProfiles(aiProfileDrag.profileId, target.dataset.profileId)) return;
    for (const profile of aiConfigProfileStore.profiles) {
      const option = Array.from(menu.children).find(
        (entry) => entry.dataset.profileId === profile.id
      );
      if (option) menu.appendChild(option);
    }
  });
  const releaseTarget = typeof window !== "undefined" && typeof window.addEventListener === "function"
    ? window : menu;
  releaseTarget.addEventListener("pointerup", finishAiProfileDrag);
  releaseTarget.addEventListener("pointercancel", finishAiProfileDrag);
}

async function materializeAiConfigProfile(profile, forceRevision) {
  const [keys, extras] = await Promise.all([
    readAiCredentialState(), readAiExtraBodyProfiles()
  ]);
  const credentialScope = YTDS_SHARED.aiCredentialScope(profile.baseUrl);
  const requestScope = YTDS_SHARED.aiRequestProfileScope(profile.baseUrl, profile.model);
  const previousKey = credentialScope ? String(keys[credentialScope] || "").trim() : "";
  const previousExtra = YTDS_SHARED.parseAiExtraBody(requestScope ? extras[requestScope] || "" : "");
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
    cachedAiApiKeys = { ...keys };
    cachedAiExtraBodyProfiles = { ...extras };
    await chrome.storage.local.set({ aiApiKeys: keys, aiExtraBodyProfiles: extras });
  }

  const changed = state.targetLang !== profile.targetLang ||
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
    await chrome.storage.sync.set({
      targetLang: state.targetLang,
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

async function initializeAiConfigProfiles(localValue) {
  const local = localValue && typeof localValue === "object" ? localValue :
    await chrome.storage.local.get({
      [AI_CONFIG_PROFILE_STORE_KEY]: null, aiApiKeys: {}, aiExtraBodyProfiles: {}
    });
  const rawStore = local[AI_CONFIG_PROFILE_STORE_KEY];
  cachedAiApiKeys = local.aiApiKeys && typeof local.aiApiKeys === "object"
    ? { ...local.aiApiKeys } : {};
  cachedAiExtraBodyProfiles = local.aiExtraBodyProfiles && typeof local.aiExtraBodyProfiles === "object"
    ? { ...local.aiExtraBodyProfiles } : {};
  const rawProfiles = rawStore && Array.isArray(rawStore.profiles) ? rawStore.profiles : [];
  const profiles = rawProfiles.map(normalizeAiConfigProfile);
  if (!profiles.length) {
    const keys = local.aiApiKeys && typeof local.aiApiKeys === "object" ? local.aiApiKeys : {};
    const extras = local.aiExtraBodyProfiles && typeof local.aiExtraBodyProfiles === "object"
      ? local.aiExtraBodyProfiles : {};
    const credentialScope = YTDS_SHARED.aiCredentialScope(state.aiBaseUrl);
    const requestScope = YTDS_SHARED.aiRequestProfileScope(state.aiBaseUrl, state.aiModel);
    profiles.push(normalizeAiConfigProfile({
      name: "",
      targetLang: state.targetLang,
      baseUrl: state.aiBaseUrl,
      model: state.aiModel,
      apiKey: keys[credentialScope] || "",
      extraBody: extras[requestScope] || "{}",
      contextPast: state.aiContextPast,
      contextFuture: state.aiContextFuture,
      prefetchBatches: state.aiPrefetchBatches,
      requestItems: state.aiRequestItems,
      rateLimitRpm: state.aiRateLimitRpm,
      maxConcurrency: state.aiMaxConcurrency
    }, 0));
  }
  const wanted = String(rawStore && rawStore.activeId || "");
  aiConfigProfileStore = {
    activeId: profiles.some((profile) => profile.id === wanted) ? wanted : profiles[0].id,
    profiles
  };
  aiConfigProfileReady = true;
  if (JSON.stringify(rawStore || null) !== JSON.stringify(aiConfigProfileStore)) {
    await persistAiConfigProfileStore();
  }
  await materializeAiConfigProfile(activeAiConfigProfile(), false);
  paintAiConfigProfileManager();
}

function serializeAiProfileMutation(task) {
  aiProfileMutationChain = aiProfileMutationChain.catch(() => {}).then(task);
  return aiProfileMutationChain;
}

async function refreshAfterAiProfileSwitch() {
  bindUI();
  paintAiConfigProfileManager();
  const keyInput = $("aiApiKey");
  if (keyInput) keyInput.type = "password";
  const toggleBtn = $("toggleApiKey");
  if (toggleBtn) toggleBtn.textContent = t("showApiKey", "显示");
  await Promise.all([loadCurrentAiApiKey(), loadCurrentAiExtraBody()]);
  refreshEngineStatus();
}

function switchAiConfigProfile(id) {
  return serializeAiProfileMutation(async () => {
    const profile = aiConfigProfileStore.profiles.find((entry) => entry.id === id);
    if (!profile || profile.id === aiConfigProfileStore.activeId) return;
    await flushAiExtraBodySave({ suppressRevision: true });
    aiConfigProfileStore.activeId = profile.id;
    await persistAiConfigProfileStore();
    await materializeAiConfigProfile(profile, true);
    if (typeof clearAiSessionStatus === "function") await clearAiSessionStatus();
    await refreshAfterAiProfileSwitch();
  });
}

function createAiConfigProfile() {
  return serializeAiProfileMutation(async () => {
    await flushAiExtraBodySave({ suppressRevision: true });
    const source = activeAiConfigProfile();
    const baseName = t("aiProfileNewName", "新配置");
    let suffix = aiConfigProfileStore.profiles.length + 1;
    let name = `${baseName} ${suffix}`;
    const names = new Set(aiConfigProfileStore.profiles.map((profile) => profile.name));
    while (names.has(name)) name = `${baseName} ${++suffix}`;
    const profile = normalizeAiConfigProfile({ ...source, id: newAiConfigProfileId(), name }, 0);
    aiConfigProfileStore.profiles.push(profile);
    aiConfigProfileStore.activeId = profile.id;
    await persistAiConfigProfileStore();
    await materializeAiConfigProfile(profile, false);
    await refreshAfterAiProfileSwitch();
    startAiConfigProfileRename();
  });
}

function startAiConfigProfileRename() {
  const profile = activeAiConfigProfile();
  if (!profile) return;
  aiProfileRenameActive = true;
  const editor = $("aiProfileNameEditor");
  editor.value = profile.name;
  paintAiProfileRenameMode();
  editor.focus();
  editor.select();
}

async function finishAiConfigProfileRename(save) {
  const profile = activeAiConfigProfile();
  if (!aiProfileRenameActive || !profile) return;
  const editor = $("aiProfileNameEditor");
  const name = String(editor.value).trim().slice(0, 60) ||
    aiConfigProfileFallbackName(profile, 0);
  aiProfileRenameActive = false;
  if (save) await updateActiveAiConfigProfile({ name }, profile.id);
  else paintAiConfigProfileManager();
  const trigger = $("aiProfileSelectButton");
  if (trigger && typeof trigger.focus === "function") trigger.focus();
}

async function pruneOrphanedAiProfileScopes() {
  const activeKeyScopes = new Set(
    aiConfigProfileStore.profiles
      .map((profile) => YTDS_SHARED.aiCredentialScope(profile.baseUrl))
      .filter(Boolean)
  );
  const activeRequestScopes = new Set(
    aiConfigProfileStore.profiles
      .map((profile) => YTDS_SHARED.aiRequestProfileScope(profile.baseUrl, profile.model))
      .filter(Boolean)
  );
  const [keys, extras] = await Promise.all([readAiCredentialState(), readAiExtraBodyProfiles()]);
  let changed = false;
  for (const scope of Object.keys(keys)) {
    if (!activeKeyScopes.has(scope)) { delete keys[scope]; changed = true; }
  }
  for (const scope of Object.keys(extras)) {
    if (!activeRequestScopes.has(scope)) { delete extras[scope]; changed = true; }
  }
  if (changed) {
    cachedAiApiKeys = { ...keys };
    cachedAiExtraBodyProfiles = { ...extras };
    await chrome.storage.local.set({ aiApiKeys: keys, aiExtraBodyProfiles: extras });
  }
}

function deleteActiveAiConfigProfile() {
  return serializeAiProfileMutation(async () => {
    if (aiConfigProfileStore.profiles.length <= 1) return;
    if (!confirm(t("aiProfileDeleteConfirm", "确定删除当前配置吗？"))) return;
    cancelPendingAiExtraBodySave();
    await aiExtraBodySavePending.catch(() => {});
    const index = aiConfigProfileStore.profiles.findIndex(
      (profile) => profile.id === aiConfigProfileStore.activeId
    );
    const safeIndex = Math.max(0, index);
    aiConfigProfileStore.profiles.splice(safeIndex, 1);
    const next = aiConfigProfileStore.profiles[
      Math.min(safeIndex, aiConfigProfileStore.profiles.length - 1)
    ];
    aiConfigProfileStore.activeId = next.id;
    await persistAiConfigProfileStore();
    await pruneOrphanedAiProfileScopes();
    await materializeAiConfigProfile(next, true);
    if (typeof clearAiSessionStatus === "function") await clearAiSessionStatus();
    await refreshAfterAiProfileSwitch();
  });
}

function wireAiConfigProfileManager() {
  const select = $("aiProfileSelect");
  const trigger = $("aiProfileSelectButton");
  const menu = $("aiProfileMenu");
  trigger.addEventListener("click", () => setAiProfileMenuOpen(!aiProfileMenuOpen, true));
  trigger.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    setAiProfileMenuOpen(true, true);
  });
  menu.addEventListener("click", (event) => {
    const option = event.target.closest(".ai-profile-option");
    if (!option || aiProfileSuppressClick) return;
    setAiProfileMenuOpen(false);
    switchAiConfigProfile(option.dataset.profileId);
  });
  menu.addEventListener("keydown", (event) => {
    const options = Array.from(menu.querySelectorAll(".ai-profile-option"));
    const index = options.indexOf(document.activeElement);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!options.length) return;
      const step = event.key === "ArrowDown" ? 1 : -1;
      options[(index + step + options.length) % options.length].focus();
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      const active = document.activeElement;
      if (active && typeof active.click === "function") active.click();
      trigger.focus();
    } else if (event.key === "Escape") {
      event.preventDefault();
      setAiProfileMenuOpen(false);
      trigger.focus();
    } else if (event.key === "Tab") {
      setAiProfileMenuOpen(false);
    }
  });
  document.addEventListener("pointerdown", (event) => {
    if (aiProfileMenuOpen && !select.contains(event.target)) setAiProfileMenuOpen(false);
  });
  wireAiProfileDrag(menu);
  $("newAiProfile").addEventListener("click", createAiConfigProfile);
  $("renameAiProfile").addEventListener("click", () => {
    if (aiProfileRenameActive) finishAiConfigProfileRename(true);
    else startAiConfigProfileRename();
  });
  $("cancelRenameAiProfile").addEventListener("click", () =>
    finishAiConfigProfileRename(false));
  $("aiProfileNameEditor").addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      finishAiConfigProfileRename(true);
    } else if (event.key === "Escape") {
      event.preventDefault();
      finishAiConfigProfileRename(false);
    }
  });
  $("deleteAiProfile").addEventListener("click", deleteActiveAiConfigProfile);
}
