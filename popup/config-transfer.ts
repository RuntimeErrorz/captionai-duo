// Versioned, allow-listed backup and restore for all user configuration.

import {
  AI_DEFAULT_BASE_URL,
  AI_DEFAULT_MODEL,
  DEFAULTS,
  FONT_STACKS,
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
import {
  AI_CHANNEL_GLOSSARY_REVISION_KEY,
  AI_CHANNEL_GLOSSARY_STORE_KEY,
  AI_TOPIC_GLOSSARY_STORE_KEY,
  normalizeChannelGlossaryStore,
  normalizeTopicGlossaryStore
} from "../shared/context-metadata.ts";
import type { ChannelGlossaryStore, ExtensionSettings, TopicGlossaryStore } from "../shared/types.ts";
import {
  AI_CONFIG_PROFILE_STORE_KEY,
  cancelPendingSyncPatch,
  flushSyncPatch,
  popupState,
  writeSyncSerialized
} from "./state.ts";
import type { AiConfigProfile, AiConfigProfileStore } from "./state.ts";
import {
  cancelPendingAiExtraBodySave,
  newAiConfigProfileId,
  normalizeAiConfigProfile,
  serializeAiProfileMutation
} from "./ai-profiles.ts";

export const CONFIG_BACKUP_FORMAT = "captionai-duo-settings";
export const CONFIG_BACKUP_VERSION = 1;
export const CONFIG_BACKUP_MAX_BYTES = 1024 * 1024;
export const CONFIG_LOCAL_KEYS = Object.freeze([
  "aiApiKeys",
  "aiExtraBodyProfiles",
  AI_CONFIG_PROFILE_STORE_KEY,
  AI_CHANNEL_GLOSSARY_STORE_KEY,
  AI_TOPIC_GLOSSARY_STORE_KEY
]);

export interface ConfigBackup {
  format: typeof CONFIG_BACKUP_FORMAT;
  version: typeof CONFIG_BACKUP_VERSION;
  exportedAt: string;
  settings: ExtensionSettings;
  local: {
    aiApiKeys: Record<string, string>;
    aiExtraBodyProfiles: Record<string, string>;
    [AI_CONFIG_PROFILE_STORE_KEY]: AiConfigProfileStore;
    [AI_CHANNEL_GLOSSARY_STORE_KEY]?: ChannelGlossaryStore;
    [AI_TOPIC_GLOSSARY_STORE_KEY]?: TopicGlossaryStore;
  };
}

export interface CreateConfigBackupOptions {
  includeSecrets?: boolean;
}

function configPlainObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>) : {};
}

function configBoundedString(value: unknown, maxLength: number): string {
  return String(value == null ? "" : value).slice(0, maxLength);
}

export function configFiniteNumber(value: unknown, fallback: number, min: number, max: number): number {
  if (value == null || typeof value === "boolean" ||
      (typeof value === "string" && !value.trim())) return fallback;
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
}

export function normalizeBackupSettings(value: unknown): ExtensionSettings {
  const raw = { ...configPlainObject(value) };
  const settings: Record<string, unknown> = {};
  for (const [key, fallback] of Object.entries(DEFAULTS)) {
    if (typeof fallback === "boolean") settings[key] = typeof raw[key] === "boolean" ? raw[key] : fallback;
    else if (typeof fallback === "number") settings[key] = configFiniteNumber(raw[key], fallback, -100000, 100000);
    else settings[key] = typeof raw[key] === "string"
      ? configBoundedString(raw[key], 2048) : fallback;
  }

  settings.targetLang = normalizeTargetLang(settings.targetLang);
  settings.aiBaseUrl = normalizeAiBaseUrl(settings.aiBaseUrl) || AI_DEFAULT_BASE_URL;
  settings.aiProviderType = normalizeAiProviderType(
    raw.aiProviderType,
    inferAiProviderType(settings.aiBaseUrl)
  );
  settings.aiModel = configBoundedString(String(settings.aiModel || "").trim(), 160) || AI_DEFAULT_MODEL;
  settings.aiExtraBodyRevision = Math.max(0, Math.round(Number(settings.aiExtraBodyRevision) || 0));
  settings.aiContextPast = normalizeAiContextCount(settings.aiContextPast, DEFAULTS.aiContextPast);
  settings.aiContextFuture = normalizeAiContextCount(settings.aiContextFuture, DEFAULTS.aiContextFuture);
  settings.aiPrefetchBatches = normalizeAiPrefetchBatches(settings.aiPrefetchBatches);
  settings.aiRequestItems = normalizeAiRequestItems(settings.aiRequestItems, DEFAULTS.aiRequestItems);
  settings.aiRateLimitRpm = normalizeAiRateLimitRpm(settings.aiRateLimitRpm, DEFAULTS.aiRateLimitRpm);
  settings.aiMaxConcurrency = normalizeAiMaxConcurrency(settings.aiMaxConcurrency, DEFAULTS.aiMaxConcurrency);

  const fontKeys = new Set(Object.keys(FONT_STACKS));
  const enumValues: Record<string, Set<string>> = {
    order: new Set(["trans-top", "orig-top"]),
    position: new Set(["top", "center", "bottom"]),
    posMode: new Set(["preset", "custom"]),
    origFont: fontKeys,
    transFont: fontKeys
  };
  for (const [key, allowed] of Object.entries(enumValues)) {
    if (!allowed.has(String(settings[key]))) settings[key] = DEFAULTS[key];
  }
  for (const key of ["origColor", "origBg", "origStroke", "transColor", "transBg", "transStroke"]) {
    if (!/^#[0-9a-f]{6}$/i.test(String(settings[key]))) settings[key] = DEFAULTS[key];
  }
  const ranges: Record<string, [number, number]> = {
    rowGap: [0, 30], posXpct: [0, 100], posYpct: [0, 100],
    origSize: [12, 48], transSize: [12, 48],
    origFullscreenSize: [12, 72], transFullscreenSize: [12, 72],
    origBgOpacity: [0, 1], transBgOpacity: [0, 1],
    origStrokeOpacity: [0, 1], transStrokeOpacity: [0, 1],
    origStrokeWidth: [0, 8], transStrokeWidth: [0, 8]
  };
  for (const [key, [min, max]] of Object.entries(ranges)) {
    settings[key] = configFiniteNumber(settings[key], Number(DEFAULTS[key]), min, max);
  }
  return settings as ExtensionSettings;
}

const FORBIDDEN_BACKUP_MAP_KEYS = new Set(["__proto__", "prototype", "constructor"]);

export function normalizeBackupStringMap(
  value: unknown,
  valueLimit: number,
  canonicalJson: boolean
): Record<string, string> {
  const result: Record<string, string> = Object.create(null);
  const entries = Object.entries(configPlainObject(value)).slice(0, 100);
  for (const [rawKey, rawValue] of entries) {
    const key = configBoundedString(rawKey, 2048).trim();
    if (!key || FORBIDDEN_BACKUP_MAP_KEYS.has(key) || typeof rawValue !== "string") continue;
    if (canonicalJson) {
      const parsed = parseAiExtraBody(rawValue);
      if (parsed.ok && parsed.canonical !== "{}") result[key] = parsed.canonical;
    } else {
      const text = configBoundedString(rawValue, valueLimit).trim();
      if (text) result[key] = text;
    }
  }
  return Object.assign({}, result);
}

export function normalizeBackupProfileStore(
  value: unknown,
  fallbackSettings: ExtensionSettings = popupState.settings
): AiConfigProfileStore | null {
  const raw = configPlainObject(value);
  const profiles: AiConfigProfile[] = [];
  const usedIds = new Set<string>();
  const rawList = Array.isArray(raw.profiles) ? raw.profiles : [];
  for (const [index, entry] of rawList.slice(0, 100).entries()) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const source = configPlainObject(entry);
    const rawBaseUrl = configBoundedString(source.baseUrl, 2048);
    const rawModel = configBoundedString(source.model, 160);
    if (!rawBaseUrl && !rawModel) continue;
    const parsedPrefetch = configFiniteNumber(source.prefetchBatches, NaN, -Infinity, Infinity);
    const profile = normalizeAiConfigProfile({
      id: configBoundedString(source.id, 160),
      name: configBoundedString(source.name, 60),
      targetLang: configBoundedString(source.targetLang || fallbackSettings.targetLang, 32),
      ...(source.providerType != null ? { providerType: configBoundedString(source.providerType, 32) } : {}),
      baseUrl: rawBaseUrl,
      model: rawModel,
      apiKey: configBoundedString(source.apiKey, 8192),
      extraBody: configBoundedString(source.extraBody, 4096),
      contextPast: normalizeAiContextCount(source.contextPast, fallbackSettings.aiContextPast),
      contextFuture: normalizeAiContextCount(source.contextFuture, fallbackSettings.aiContextFuture),
      prefetchBatches: source.prefetchBatches == null || !Number.isFinite(parsedPrefetch)
        ? fallbackSettings.aiPrefetchBatches
        : normalizeAiPrefetchBatches(source.prefetchBatches),
      requestItems: normalizeAiRequestItems(source.requestItems, fallbackSettings.aiRequestItems),
      rateLimitRpm: normalizeAiRateLimitRpm(source.rateLimitRpm, fallbackSettings.aiRateLimitRpm),
      maxConcurrency: normalizeAiMaxConcurrency(source.maxConcurrency, fallbackSettings.aiMaxConcurrency)
    }, index);
    if (usedIds.has(profile.id)) profile.id = newAiConfigProfileId();
    usedIds.add(profile.id);
    profiles.push(profile);
  }
  if (!profiles.length) return null;
  const wanted = configBoundedString(raw.activeId, 160);
  return {
    activeId: profiles.some((profile) => profile.id === wanted) ? wanted : profiles[0].id,
    profiles
  };
}

export function normalizeConfigBackup(value: unknown): ConfigBackup {
  const raw = configPlainObject(value);
  if (raw.format !== CONFIG_BACKUP_FORMAT || raw.version !== CONFIG_BACKUP_VERSION) {
    throw new Error("unsupported-backup");
  }
  const local = configPlainObject(raw.local);
  const settings = normalizeBackupSettings(raw.settings);
  const profileStore = normalizeBackupProfileStore(local[AI_CONFIG_PROFILE_STORE_KEY], settings);
  if (!profileStore) throw new Error("missing-profiles");
  const apiKeys = normalizeBackupStringMap(local.aiApiKeys, 8192, false);
  const extraBodies = normalizeBackupStringMap(local.aiExtraBodyProfiles, 4096, true);
  const channelGlossaries = normalizeChannelGlossaryStore(local[AI_CHANNEL_GLOSSARY_STORE_KEY]);
  const topicGlossaries = normalizeTopicGlossaryStore(local[AI_TOPIC_GLOSSARY_STORE_KEY]);
  const activeProfile = profileStore.profiles.find(
    (profile) => profile.id === profileStore.activeId
  )!;
  settings.targetLang = activeProfile.targetLang;
  settings.aiProviderType = activeProfile.providerType;
  settings.aiBaseUrl = activeProfile.baseUrl;
  settings.aiModel = activeProfile.model;
  settings.aiContextPast = activeProfile.contextPast;
  settings.aiContextFuture = activeProfile.contextFuture;
  settings.aiPrefetchBatches = activeProfile.prefetchBatches;
  settings.aiRequestItems = activeProfile.requestItems;
  settings.aiRateLimitRpm = activeProfile.rateLimitRpm;
  settings.aiMaxConcurrency = activeProfile.maxConcurrency;
  const credentialScope = aiCredentialScope(activeProfile.baseUrl);
  const requestScope = aiRequestProfileScope(
    activeProfile.baseUrl,
    activeProfile.model,
    activeProfile.providerType
  );
  if (activeProfile.apiKey) apiKeys[credentialScope] = activeProfile.apiKey;
  else delete apiKeys[credentialScope];
  if (activeProfile.extraBody !== "{}") extraBodies[requestScope] = activeProfile.extraBody;
  else delete extraBodies[requestScope];
  return {
    format: CONFIG_BACKUP_FORMAT,
    version: CONFIG_BACKUP_VERSION,
    exportedAt: configBoundedString(raw.exportedAt, 64),
    settings,
    local: {
      aiApiKeys: apiKeys,
      aiExtraBodyProfiles: extraBodies,
      [AI_CONFIG_PROFILE_STORE_KEY]: profileStore,
      ...(Object.keys(channelGlossaries).length ? { [AI_CHANNEL_GLOSSARY_STORE_KEY]: channelGlossaries } : {}),
      ...(Object.keys(topicGlossaries).length ? { [AI_TOPIC_GLOSSARY_STORE_KEY]: topicGlossaries } : {})
    }
  };
}

export function createConfigBackup(
  syncValue: unknown,
  localValue: unknown,
  nowValue?: number | string | Date,
  options?: CreateConfigBackupOptions
): ConfigBackup {
  const includeSecrets = !(options && options.includeSecrets === false);
  const sync = configPlainObject(syncValue);
  const local = configPlainObject(localValue);
  const settings = normalizeBackupSettings(sync);
  const rawProfileStore = normalizeBackupProfileStore(local[AI_CONFIG_PROFILE_STORE_KEY], settings) ||
    normalizeBackupProfileStore(popupState.aiConfigProfileStore, settings);
  if (!rawProfileStore) throw new Error("missing-profiles");
  const profileStore: AiConfigProfileStore = includeSecrets
    ? rawProfileStore
    : {
        activeId: rawProfileStore.activeId,
        profiles: rawProfileStore.profiles.map((profile) => ({ ...profile, apiKey: "" }))
      };
  const backup = {
    format: CONFIG_BACKUP_FORMAT,
    version: CONFIG_BACKUP_VERSION,
    exportedAt: new Date(nowValue == null ? Date.now() : nowValue).toISOString(),
    settings,
    local: {
      aiApiKeys: includeSecrets ? normalizeBackupStringMap(local.aiApiKeys, 8192, false) : {},
      aiExtraBodyProfiles: normalizeBackupStringMap(local.aiExtraBodyProfiles, 4096, true),
      [AI_CONFIG_PROFILE_STORE_KEY]: profileStore,
      [AI_CHANNEL_GLOSSARY_STORE_KEY]: normalizeChannelGlossaryStore(local[AI_CHANNEL_GLOSSARY_STORE_KEY]),
      [AI_TOPIC_GLOSSARY_STORE_KEY]: normalizeTopicGlossaryStore(local[AI_TOPIC_GLOSSARY_STORE_KEY])
    }
  };
  return normalizeConfigBackup(backup);
}

export function parseConfigBackupText(text: unknown): ConfigBackup {
  const source = String(text || "");
  if (!source || new TextEncoder().encode(source).byteLength > CONFIG_BACKUP_MAX_BYTES) {
    throw new Error("invalid-size");
  }
  return normalizeConfigBackup(JSON.parse(source));
}

export async function readCurrentConfigBackup(options?: CreateConfigBackupOptions): Promise<ConfigBackup> {
  await popupState.aiConfigProfilePersist.catch(() => {});
  const [sync, local] = await Promise.all([
    chrome.storage.sync.get(null),
    chrome.storage.local.get(CONFIG_LOCAL_KEYS as unknown as string[])
  ]);
  return createConfigBackup(sync, local, undefined, options);
}

export async function applyConfigBackup(backupValue: unknown): Promise<ConfigBackup> {
  const backup = normalizeConfigBackup(backupValue);
  cancelPendingSyncPatch();
  cancelPendingAiExtraBodySave();
  await Promise.all([
    flushSyncPatch().catch(() => {}),
    popupState.aiExtraBodySavePending.catch(() => {}),
    popupState.aiConfigProfilePersist.catch(() => {})
  ]);
  const current = await chrome.storage.sync.get({ aiExtraBodyRevision: 0 });
  backup.settings.aiExtraBodyRevision = Math.max(
    Number(current.aiExtraBodyRevision) || 0,
    backup.settings.aiExtraBodyRevision
  ) + 1;

  // Materialize local secrets/profiles before updating sync so storage.onChanged
  // listeners in content/background never observe a new revision with stale local keys.
  const localPatch: Record<string, unknown> = {
    ...backup.local,
    [AI_CHANNEL_GLOSSARY_STORE_KEY]: normalizeChannelGlossaryStore(backup.local[AI_CHANNEL_GLOSSARY_STORE_KEY]),
    [AI_TOPIC_GLOSSARY_STORE_KEY]: normalizeTopicGlossaryStore(backup.local[AI_TOPIC_GLOSSARY_STORE_KEY])
  };
  await chrome.storage.local.set(localPatch);
  try {
    const revGot = (await chrome.storage.local.get({ [AI_CHANNEL_GLOSSARY_REVISION_KEY]: null })) as Record<string, unknown>;
    const prev = revGot && revGot[AI_CHANNEL_GLOSSARY_REVISION_KEY] as { rev?: unknown } | null | undefined;
    const prevRev = Math.max(0, Number(prev && prev.rev) || 0);
    await chrome.storage.local.set({
      [AI_CHANNEL_GLOSSARY_REVISION_KEY]: { rev: prevRev + 1, channelId: "", source: "config-import", at: Date.now() }
    });
  } catch (_e) { /* ignore */ }
  await writeSyncSerialized(backup.settings);
  return backup;
}

export function restoreConfigBackup(backupValue: unknown): Promise<ConfigBackup> {
  return serializeAiProfileMutation(() => applyConfigBackup(backupValue));
}
