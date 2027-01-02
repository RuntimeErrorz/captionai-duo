// Bounded, secret-redacted diagnostic log ring buffer persisted to chrome.storage.session.

import { parseFiniteNumber, utf8ByteLength } from "../shared/core.ts";
import { sanitizeDiagnosticValue } from "../shared/diagnostics.ts";
import type { DebugLogEntry } from "./types.ts";

const DEBUG_FLUSH_DEBOUNCE_MS = 500;
const DEBUG_MIN_RETENTION_MS = 30 * 60 * 1000;
const DEBUG_RETENTION_MS = DEBUG_MIN_RETENTION_MS + 15 * 60 * 1000;
const DEBUG_MAX = 50000;
const DEBUG_MAX_CHARS = 24000000;
const DEBUG_PERSIST_MAX_CHARS = 3500000;
const DEBUG_MAX_ENTRY_CHARS = 120000;
const DEBUG_BUNDLE_SCHEMA_VERSION = 1;

const debugStore = (chrome.storage && chrome.storage.session) || null;

export let debugLogs: DebugLogEntry[] = [];
let debugChars = 0;
let debugPending: DebugLogEntry[] = [];
const debugSeenSecrets = new Set<string>();
let debugKnownSecrets: string[] = [];
let debugReady = false;
let debugFlushTimer: ReturnType<typeof setTimeout> | null = null;
let debugPersistChain: Promise<unknown> = Promise.resolve();
let debugSequence = 0;
const debugEntrySizes = new WeakMap<object, number>();

function debugSecretsFromLocalStorage(stored: Record<string, unknown> | null | undefined): string[] {
  const secrets = new Set<string>();
  const add = (value: unknown) => {
    const text = String(value || "").trim();
    if (text.length >= 4) secrets.add(text);
  };
  const keys = stored && stored.aiApiKeys;
  if (keys && typeof keys === "object") Object.values(keys as Record<string, unknown>).forEach(add);
  const profileStore = stored && (stored.aiConfigProfileStoreV1 as { profiles?: unknown[] } | null);
  const profiles = profileStore && Array.isArray(profileStore.profiles)
    ? profileStore.profiles : [];
  for (const profile of profiles) add(profile && (profile as Record<string, unknown>).apiKey);
  return Array.from(secrets).sort((a, b) => b.length - a.length);
}

export function rememberDebugSecrets(values: unknown): void {
  for (const secret of Array.isArray(values) ? values : []) {
    const text = String(secret || "").trim();
    if (text.length >= 4) debugSeenSecrets.add(text);
  }
  debugKnownSecrets = Array.from(debugSeenSecrets).sort((a, b) => b.length - a.length);
}

async function refreshDebugKnownSecrets(): Promise<void> {
  const localStore = chrome.storage && chrome.storage.local;
  if (!localStore) return;
  try {
    const stored = await localStore.get({
      aiApiKeys: {}, aiConfigProfileStoreV1: null
    });
    rememberDebugSecrets(debugSecretsFromLocalStorage(stored));
  } catch (_e) { /* keep previously remembered secrets */ }
}

function sanitizeDebugValue(value: unknown): unknown {
  return sanitizeDiagnosticValue(value, {
    secrets: debugKnownSecrets,
    maxArray: 512,
    maxKeys: 128,
    maxStringChars: 30000
  });
}

function sanitizeDebugEntry(entry: unknown): DebugLogEntry {
  const value = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
  const event = String(sanitizeDebugValue(value.event || "event")).slice(0, 96);
  const data = sanitizeDebugValue(value.data == null ? null : value.data);
  const seq = parseFiniteNumber(value.sequence);
  return {
    protocolVersion: DEBUG_BUNDLE_SCHEMA_VERSION,
    sequence: Number.isFinite(seq) ? Math.max(0, Math.floor(seq)) : 0,
    ts: String(sanitizeDebugValue(value.ts || new Date().toISOString())).slice(0, 48),
    scope: String(sanitizeDebugValue(value.scope || "background")).slice(0, 48),
    event,
    data
  };
}

function debugEntryCharSize(entry: DebugLogEntry | null | undefined): number {
  if (!entry || typeof entry !== "object") return 0;
  const cached = debugEntrySizes.get(entry);
  if (typeof cached === "number") return cached;
  let size = 0;
  try { size = utf8ByteLength(JSON.stringify(entry)); } catch (_e) { size = 0; }
  debugEntrySizes.set(entry, size);
  return size;
}

function trimDebugLogs(): void {
  const cutoff = Date.now() - DEBUG_RETENTION_MS;
  const isTooOld = (entry: DebugLogEntry) => {
    const timestamp = Date.parse(String((entry && entry.ts) || ""));
    return Number.isFinite(timestamp) && timestamp < cutoff;
  };
  let drop = 0;
  while (drop < debugLogs.length &&
      (debugLogs.length - drop > DEBUG_MAX || debugChars > DEBUG_MAX_CHARS ||
       isTooOld(debugLogs[drop]))) {
    debugChars -= debugEntryCharSize(debugLogs[drop]);
    drop++;
  }
  if (drop > 0) debugLogs.splice(0, drop);
  if (debugChars < 0) debugChars = 0;
}

function persistedDebugLogsSlice(): DebugLogEntry[] {
  const maxEntries = Math.min(debugLogs.length, DEBUG_MAX);
  const out: DebugLogEntry[] = [];
  let chars = 0;
  for (let i = debugLogs.length - 1; i >= debugLogs.length - maxEntries; i--) {
    const entry = debugLogs[i];
    const size = debugEntryCharSize(entry) + 2;
    if (out.length && chars + size > DEBUG_PERSIST_MAX_CHARS) break;
    out.push(entry);
    chars += size;
  }
  return out.reverse();
}

function persistDebugLogs(): Promise<unknown> {
  if (!debugStore || !debugReady) return Promise.resolve();
  const snapshot = persistedDebugLogsSlice();
  debugPersistChain = debugPersistChain.catch(() => {}).then(() =>
    debugStore.set({ ytdsDebugLogs: snapshot })
  );
  return debugPersistChain.catch(() => {});
}

export const debugHydrated = refreshDebugKnownSecrets().then(async () => {
  let storedLogs: Record<string, unknown>[] = [];
  if (debugStore) {
    try {
      const got = await debugStore.get({ ytdsDebugLogs: [] });
      storedLogs = Array.isArray(got && got.ytdsDebugLogs)
        ? (got.ytdsDebugLogs as Record<string, unknown>[]).slice(-DEBUG_MAX) : [];
    } catch (_e) { /* in-memory diagnostics still work */ }
  }
  const hadPending = debugPending.length > 0;
  let rawStoredJson = "";
  if (storedLogs.length) {
    try { rawStoredJson = JSON.stringify(storedLogs); } catch (_e) { rawStoredJson = ""; }
  }
  let maxSeq = 0;
  const hydratedStored = storedLogs.map((entry) => {
    const existingSeq = parseFiniteNumber(entry && entry.sequence);
    const seq = Number.isInteger(existingSeq) && existingSeq > 0 ? existingSeq : ++maxSeq;
    if (seq > maxSeq) maxSeq = seq;
    return sanitizeDebugEntry({ ...entry, sequence: seq });
  });
  debugSequence = maxSeq;
  const hydratedPending = debugPending.map((entry) =>
    sanitizeDebugEntry({ ...entry, sequence: ++debugSequence }));
  debugLogs = [...hydratedStored, ...hydratedPending];
  debugPending = [];
  debugReady = true;
  debugChars = debugLogs.reduce((n, entry) => n + debugEntryCharSize(entry), 0);
  trimDebugLogs();
  let changedStored = false;
  if (!hadPending && storedLogs.length > 0) {
    try { changedStored = JSON.stringify(debugLogs) !== rawStoredJson; }
    catch (_e) { changedStored = true; }
  }
  if ((hadPending || changedStored) && debugStore) void persistDebugLogs();
}).catch(() => { debugReady = true; });

if (chrome.storage && chrome.storage.onChanged &&
    typeof chrome.storage.onChanged.addListener === "function") {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    const credentialKeys = new Set(["aiApiKeys", "aiConfigProfileStoreV1"]);
    if (areaName !== "local" || !Object.keys(changes || {}).some(
      (key) => credentialKeys.has(key)
    )) return;
    const oldCredentials: Record<string, unknown> = {};
    const newCredentials: Record<string, unknown> = {};
    for (const key of credentialKeys) {
      if (changes[key]) {
        oldCredentials[key] = changes[key].oldValue;
        newCredentials[key] = changes[key].newValue;
      }
    }
    rememberDebugSecrets([
      ...debugSecretsFromLocalStorage(oldCredentials),
      ...debugSecretsFromLocalStorage(newCredentials)
    ]);
    Promise.all([debugHydrated, refreshDebugKnownSecrets()]).then(() => {
      debugLogs = debugLogs.map(sanitizeDebugEntry);
      debugChars = debugLogs.reduce((n, entry) => n + debugEntryCharSize(entry), 0);
      trimDebugLogs();
      return persistDebugLogs();
    }).catch(() => {});
  });
}

export function appendDebug(scope: string, event: string, data: unknown): void {
  let entry = sanitizeDebugEntry({
    sequence: ++debugSequence,
    ts: new Date().toISOString(),
    scope: String(scope || "background"),
    event: String(event || "event"),
    data: data == null ? null : data
  });
  let serialized = "";
  try { serialized = JSON.stringify(entry); } catch (_e) { serialized = ""; }
  if (!serialized || serialized.length > DEBUG_MAX_ENTRY_CHARS) {
    entry = sanitizeDebugEntry({
      sequence: entry.sequence,
      ts: entry.ts,
      scope: entry.scope,
      event: entry.event,
      data: {
        truncated: true,
        originalChars: serialized.length,
        keys: data && typeof data === "object" ? Object.keys(data as Record<string, unknown>).slice(0, 24) : []
      }
    });
    serialized = JSON.stringify(entry);
  }
  const entryBytes = utf8ByteLength(serialized);
  debugEntrySizes.set(entry, entryBytes);
  if (!debugReady) {
    if (debugPending.length < DEBUG_MAX) debugPending.push(entry);
    return;
  }
  debugLogs.push(entry);
  debugChars += entryBytes;
  trimDebugLogs();
  if (!debugStore || debugFlushTimer) return;
  debugFlushTimer = setTimeout(() => {
    debugFlushTimer = null;
    void persistDebugLogs();
  }, DEBUG_FLUSH_DEBOUNCE_MS);
}

export async function exportDebugLogs(): Promise<string> {
  await debugHydrated;
  await refreshDebugKnownSecrets();
  const entries = debugLogs.map(sanitizeDebugEntry);
  const firstTs = entries.length ? entries[0].ts : "";
  const lastTs = entries.length ? entries[entries.length - 1].ts : "";
  const firstMs = Date.parse(firstTs);
  const lastMs = Date.parse(lastTs);
  return JSON.stringify({
    schemaVersion: DEBUG_BUNDLE_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    extensionVersion: String(chrome.runtime.getManifest().version || ""),
    entryCount: entries.length,
    coverageMs: Number.isFinite(firstMs) && Number.isFinite(lastMs)
      ? Math.max(0, lastMs - firstMs) : 0,
    firstEntryAt: firstTs,
    lastEntryAt: lastTs,
    entries
  }, null, 2);
}

export async function clearDebugLogs(): Promise<void> {
  await debugHydrated;
  if (debugFlushTimer) {
    clearTimeout(debugFlushTimer);
    debugFlushTimer = null;
  }
  debugLogs = [];
  debugChars = 0;
  if (debugStore) {
    debugPersistChain = debugPersistChain.catch(() => {}).then(() =>
      debugStore.set({ ytdsDebugLogs: [] })
    );
    await debugPersistChain.catch(() => {});
  }
}
