// Shared popup state, DOM helpers, i18n, tab messaging, and debounced sync persistence.

import { DEFAULTS } from "../shared/core.ts";
import type { AiProviderType, ExtensionSettings } from "../shared/types.ts";

export const AI_CONFIG_PROFILE_STORE_KEY = "aiConfigProfileStoreV1";

export const POPUP_LIVE_STYLE_KEYS = new Set<string>([
  "order", "rowGap", "position", "posMode", "posXpct", "posYpct",
  "showOriginal", "origFont", "origSize", "origFullscreenSize", "origColor", "origBg",
  "origBgOpacity", "origStroke", "origStrokeOpacity", "origStrokeWidth",
  "showTranslation", "transFont", "transSize", "transFullscreenSize", "transColor", "transBg",
  "transBgOpacity", "transStroke", "transStrokeOpacity", "transStrokeWidth"
]);

export interface AiConfigProfile {
  id: string;
  name: string;
  targetLang: string;
  providerType: AiProviderType;
  baseUrl: string;
  model: string;
  apiKey: string;
  extraBody: string;
  contextPast: number;
  contextFuture: number;
  prefetchBatches: number;
  requestItems: number;
  rateLimitRpm: number;
  maxConcurrency: number;
  [key: string]: unknown;
}

export interface AiConfigProfileStore {
  activeId: string;
  profiles: AiConfigProfile[];
}

export interface AiProfileDragState {
  active: boolean;
  item: HTMLElement;
  pointerId: number;
  profileId: string;
  startX: number;
  startY: number;
  timer: ReturnType<typeof setTimeout> | null;
}

export const popupState = {
  settings: { ...DEFAULTS } as ExtensionSettings,
  activeLine: "trans" as "trans" | "orig",
  activeWorkspace: "translation" as "translation" | "display" | "tools",
  exportVariant: "bi" as "bi" | "orig" | "trans" | "timed",
  aiConfigProfileStore: { activeId: "", profiles: [] } as AiConfigProfileStore,
  aiConfigProfileReady: false,
  aiDomHydrating: false,
  aiConfigProfilePersist: Promise.resolve() as Promise<unknown>,
  aiExtraBodySavePending: Promise.resolve(false) as Promise<boolean>,
  aiExtraBodySaveTimer: null as ReturnType<typeof setTimeout> | null,
  aiExtraBodyQueuedValue: null as string | null,
  aiExtraBodySaveGeneration: 0,
  aiProfileMutationChain: Promise.resolve() as Promise<unknown>,
  aiProfileRenameActive: false,
  aiProfileMenuOpen: false,
  aiProfileDrag: null as AiProfileDragState | null,
  aiProfileSuppressClick: false,
  // In-memory mirrors of local credential & extraBody maps so pagehide can
  // dispatch storage.local.set synchronously without a preceding await.
  cachedAiApiKeys: {} as Record<string, string>,
  cachedAiExtraBodyProfiles: {} as Record<string, string>
};

export function $<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

// Safe wrapper: returns the localized message, or the fallback if the key is
// missing/empty so the hardcoded markup keeps working in any environment.
export function t(key: string, fallback: string, substitutions?: string | string[]): string {
  try {
    const m = chrome.i18n && (substitutions === undefined
      ? chrome.i18n.getMessage(key) : chrome.i18n.getMessage(key, substitutions));
    if (m) return m;
  } catch (_e) { /* ignore */ }
  return fallback;
}

// Active tab id only — the tab id needs no "tabs" permission. We avoid reading
// tab.url (which would) and instead detect a non-YouTube page by a null reply
// from sendToTab (no content script there to answer).
export function getActiveTab(): Promise<chrome.tabs.Tab | null> {
  return new Promise((resolve) => {
    try {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (chrome.runtime.lastError) { resolve(null); return; }
        resolve((tabs && tabs[0]) || null);
      });
    } catch (_e) { resolve(null); }
  });
}

export function sendToTab<T = Record<string, unknown>>(tabId: number, msg: unknown): Promise<T | null> {
  return new Promise((resolve) => {
    try {
      chrome.tabs.sendMessage(tabId, msg, (resp: T) => {
        if (chrome.runtime.lastError) { resolve(null); return; } // no content script
        resolve(resp ?? null);
      });
    } catch (_e) { resolve(null); }
  });
}

let pendingSyncPatch: Record<string, unknown> = {};
let syncSaveTimer: ReturnType<typeof setTimeout> | null = null;
let syncWriteChain: Promise<void> = Promise.resolve();
let pendingLivePatch: Record<string, unknown> = {};
let livePatchTimer: ReturnType<typeof setTimeout> | null = null;

export function cancelPendingSyncPatch(): void {
  if (syncSaveTimer) { clearTimeout(syncSaveTimer); syncSaveTimer = null; }
  pendingSyncPatch = {};
  if (livePatchTimer) { clearTimeout(livePatchTimer); livePatchTimer = null; }
  pendingLivePatch = {};
}

export function writeSyncSerialized(patch: Record<string, unknown>): Promise<void> {
  const keys = Object.keys(patch);
  if (!keys.length) return syncWriteChain;
  const copy = { ...patch };
  const next = syncWriteChain.catch(() => {}).then(() => chrome.storage.sync.set(copy));
  syncWriteChain = next.catch(() => {});
  return next;
}

export function flushSyncPatch(): Promise<void> {
  if (syncSaveTimer) { clearTimeout(syncSaveTimer); syncSaveTimer = null; }
  const patch = pendingSyncPatch;
  pendingSyncPatch = {};
  return Object.keys(patch).length
    ? writeSyncSerialized(patch)
    : syncWriteChain;
}

function pushLivePatch(key: string, val: unknown): void {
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

export function setKey(key: string, val: unknown, continuous?: boolean): void {
  popupState.settings[key] = val;
  if (POPUP_LIVE_STYLE_KEYS.has(key)) pushLivePatch(key, val);
  if (continuous) {
    pendingSyncPatch[key] = val;
    if (syncSaveTimer) clearTimeout(syncSaveTimer);
    syncSaveTimer = setTimeout(() => { flushSyncPatch().catch(() => {}); }, 180);
  } else {
    pendingSyncPatch[key] = val;
    flushSyncPatch().catch(() => {});
  }
}
