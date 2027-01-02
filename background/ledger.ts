// Serialized background coordinator for per-video persistent translation ledgers.
// Prevents cross-tab lost updates, index corruption, and cache-clear resurrection,
// and enforces the 60-video / 4 MB UTF-8 byte budget.

import {
  AI_CACHE_CLEAR_REVISION_KEY,
  AI_LEDGER_INDEX_KEY,
  AI_LEDGER_KEY_PREFIX,
  parseFiniteNumber,
  utf8ByteLength
} from "../shared/core.ts";

const AI_LEDGER_PREFIX = AI_LEDGER_KEY_PREFIX || "aiLedgerV1:";
const AI_LEDGER_INDEX = AI_LEDGER_INDEX_KEY || "aiLedgerIndexV1";
const AI_LEDGER_CLEAR_REV = AI_CACHE_CLEAR_REVISION_KEY || "aiTranslationCacheRevision";
const AI_LEDGER_MAX_VIDEOS = 60;
const AI_LEDGER_MAX_TOTAL_BYTES = 4 * 1024 * 1024;
const AI_LEDGER_KEY_PATTERN = /^aiLedgerV1:[A-Za-z0-9_-]{6,32}:[A-Za-z0-9._:-]{1,96}$/;

export type LedgerChunkRecord = [number, number, string, 0 | 1];
export type LedgerUnitRecord =
  | [number, number, string, string]
  | [number, number, string, string, LedgerChunkRecord[]];

let aiLedgerTxChain: Promise<unknown> = Promise.resolve();

export function enqueueAiLedgerTx<T>(task: () => Promise<T> | T): Promise<T> {
  const run = aiLedgerTxChain.catch(() => {}).then(task);
  aiLedgerTxChain = run.catch(() => {});
  return run;
}

function isValidLedgerKey(key: unknown, expectedVideoId?: string): key is string {
  if (typeof key !== "string" || !AI_LEDGER_KEY_PATTERN.test(key)) return false;
  if (expectedVideoId) {
    return key.startsWith(`${AI_LEDGER_PREFIX}${expectedVideoId}:`);
  }
  return true;
}

function sanitizeLedgerUnitRecord(rec: unknown, maxGroup: number): LedgerUnitRecord | null {
  if (!Array.isArray(rec) || rec.length < 4) return null;
  const first = parseFiniteNumber(rec[0]);
  const last = parseFiniteNumber(rec[1]);
  if (!Number.isInteger(first) || !Number.isInteger(last) || first < 0 || last < first) return null;
  if (Number.isInteger(maxGroup) && last >= maxGroup) return null;
  const sourceHash = typeof rec[2] === "string" ? rec[2].slice(0, 64) : "";
  const translation = typeof rec[3] === "string" ? rec[3].slice(0, 8000) : "";
  if (!sourceHash || !translation) return null;
  if (rec.length >= 5 && Array.isArray(rec[4])) {
    const chunks: LedgerChunkRecord[] = [];
    for (const chunk of rec[4].slice(0, 128)) {
      if (!Array.isArray(chunk) || chunk.length < 3) continue;
      const start = parseFiniteNumber(chunk[0]);
      const end = parseFiniteNumber(chunk[1]);
      const text = typeof chunk[2] === "string" ? chunk[2].slice(0, 4000) : "";
      if (!Number.isInteger(start) || !Number.isInteger(end) ||
          start < first || end > last || end < start || !text) continue;
      chunks.push([start, end, text, chunk[3] === 1 ? 1 : 0]);
    }
    return chunks.length
      ? [first, last, sourceHash, translation, chunks]
      : [first, last, sourceHash, translation];
  }
  return [first, last, sourceHash, translation];
}

function mergeLedgerUnits(
  existingUnits: unknown,
  incomingUnits: unknown,
  groups: number
): LedgerUnitRecord[] {
  const rawIncoming: LedgerUnitRecord[] = [];
  for (const rec of Array.isArray(incomingUnits) ? incomingUnits : []) {
    const clean = sanitizeLedgerUnitRecord(rec, groups);
    if (clean) rawIncoming.push(clean);
  }
  rawIncoming.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cleanIncoming: LedgerUnitRecord[] = [];
  for (const inc of rawIncoming) {
    if (cleanIncoming.length && inc[0] <= cleanIncoming[cleanIncoming.length - 1][1]) {
      cleanIncoming[cleanIncoming.length - 1] = inc;
    } else {
      cleanIncoming.push(inc);
    }
  }
  const cleanExisting: LedgerUnitRecord[] = [];
  for (const rec of Array.isArray(existingUnits) ? existingUnits : []) {
    const clean = sanitizeLedgerUnitRecord(rec, groups);
    if (clean) cleanExisting.push(clean);
  }
  cleanExisting.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: LedgerUnitRecord[] = [];
  let j = 0;
  for (const ex of cleanExisting) {
    while (j < cleanIncoming.length && cleanIncoming[j][1] < ex[0]) j++;
    const overlaps = j < cleanIncoming.length && cleanIncoming[j][0] <= ex[1];
    if (!overlaps) merged.push(ex);
  }
  for (const inc of cleanIncoming) merged.push(inc);
  merged.sort((a, b) => a[0] - b[0]);
  return merged;
}

function isLedgerClearedSince(clearStateRaw: unknown, videoId: string, cacheRevision: number): boolean {
  if (!clearStateRaw || typeof clearStateRaw !== "object") return false;
  const clearState = clearStateRaw as {
    rev?: unknown;
    allRev?: unknown;
    videoId?: unknown;
    byVideo?: Record<string, unknown>;
  };
  const hasVersioned = clearState.allRev !== undefined ||
    (clearState.byVideo && typeof clearState.byVideo === "object");
  if (hasVersioned) {
    const allRevParsed = parseFiniteNumber(clearState.allRev);
    const allRev = Number.isFinite(allRevParsed) ? Math.max(0, Math.floor(allRevParsed)) : 0;
    if (allRev > cacheRevision) return true;
    const vidRevRaw = clearState.byVideo && typeof clearState.byVideo === "object"
      ? parseFiniteNumber(clearState.byVideo[videoId]) : NaN;
    const vidRev = Number.isFinite(vidRevRaw) ? Math.max(0, Math.floor(vidRevRaw)) : 0;
    return vidRev > cacheRevision;
  }
  const clearRevParsed = parseFiniteNumber(clearState.rev);
  const clearRev = Number.isFinite(clearRevParsed) ? Math.max(0, Math.floor(clearRevParsed)) : 0;
  const clearVideo = String(clearState.videoId || "");
  return clearRev > cacheRevision && (!clearVideo || clearVideo === videoId);
}

export async function ledgerReadEntry(
  key: unknown,
  videoId: string
): Promise<{ record: Record<string, unknown> | null; clearState: Record<string, unknown> | null }> {
  const localStore = chrome.storage && chrome.storage.local;
  if (!localStore || !isValidLedgerKey(key, videoId)) {
    return { record: null, clearState: null };
  }
  return enqueueAiLedgerTx(async () => {
    const got = await localStore.get({ [key]: null, [AI_LEDGER_CLEAR_REV]: null })
      .catch(() => ({} as Record<string, unknown>));
    return {
      record: got && got[key] && typeof got[key] === "object"
        ? (got[key] as Record<string, unknown>) : null,
      clearState: got && got[AI_LEDGER_CLEAR_REV] && typeof got[AI_LEDGER_CLEAR_REV] === "object"
        ? (got[AI_LEDGER_CLEAR_REV] as Record<string, unknown>) : null
    };
  });
}

export async function ledgerWriteEntry(payload: Record<string, unknown> | null | undefined): Promise<{
  written: boolean;
  skipped?: string;
  unitCount?: number;
  bytes?: number;
  compacted?: number;
}> {
  const localStore = chrome.storage && chrome.storage.local;
  if (!localStore || !payload || typeof payload !== "object") return { written: false };
  const key = String(payload.key || "");
  const videoId = String(payload.videoId || "");
  const groups = Math.floor(parseFiniteNumber(payload.groups));
  const cacheRevRaw = parseFiniteNumber(payload.cacheRevision);
  const cacheRevision = Number.isFinite(cacheRevRaw) ? Math.max(0, Math.floor(cacheRevRaw)) : 0;
  if (!isValidLedgerKey(key, videoId) || !Number.isInteger(groups) || groups <= 0 || groups > 200000 ||
      !Array.isArray(payload.units) || !payload.units.length || payload.units.length > 50000) {
    return { written: false };
  }
  return enqueueAiLedgerTx(async () => {
    let got: Record<string, unknown>;
    try {
      got = await localStore.get({
        [key]: null,
        [AI_LEDGER_INDEX]: {},
        [AI_LEDGER_CLEAR_REV]: null
      }) as Record<string, unknown>;
    } catch (_readErr) {
      return { written: false };
    }
    if (isLedgerClearedSince(got && got[AI_LEDGER_CLEAR_REV], videoId, cacheRevision)) {
      return { written: false, skipped: "cache-cleared" };
    }
    const existingRec = got && (got[key] as { v?: number; groups?: number; units?: unknown[] } | null);
    const existingUnits = existingRec && existingRec.v === 1 && existingRec.groups === groups &&
      Array.isArray(existingRec.units) ? existingRec.units : [];
    const units = mergeLedgerUnits(existingUnits, payload.units, groups);
    if (!units.length) return { written: false };
    const record = { v: 1, groups, units };
    const serialized = JSON.stringify(record);
    const bytes = utf8ByteLength(serialized);
    if (bytes > AI_LEDGER_MAX_TOTAL_BYTES) return { written: false };
    const rawIndex = got && got[AI_LEDGER_INDEX];
    const index: Record<string, { chars?: number; bytes?: number; at?: number }> =
      rawIndex && typeof rawIndex === "object"
        ? { ...(rawIndex as Record<string, { chars?: number; bytes?: number; at?: number }>) } : {};
    index[key] = { chars: serialized.length, bytes, at: Date.now() };
    const entries = Object.entries(index).sort(
      (a, b) => (Number(b[1] && b[1].at) || 0) - (Number(a[1] && a[1].at) || 0)
    );
    const evicted: string[] = [];
    let totalBytes = bytes;
    let keptCount = 1;
    for (const [entryKey, entry] of entries) {
      if (entryKey === key) continue;
      const entryBytes = Math.max(0, Number(entry && (entry.bytes || entry.chars)) || 0);
      if (keptCount >= AI_LEDGER_MAX_VIDEOS || totalBytes + entryBytes > AI_LEDGER_MAX_TOTAL_BYTES) {
        evicted.push(entryKey);
        delete index[entryKey];
      } else {
        keptCount++;
        totalBytes += entryBytes;
      }
    }
    if (evicted.length) await localStore.remove(evicted).catch(() => {});
    try {
      await localStore.set({ [key]: record, [AI_LEDGER_INDEX]: index });
      return { written: true, unitCount: units.length, bytes };
    } catch (_quotaErr) {
      // On storage quota pressure, evict the oldest half of other cached videos and retry once.
      const others = Object.entries(index)
        .filter(([entryKey]) => entryKey !== key)
        .sort((a, b) => (Number(a[1] && a[1].at) || 0) - (Number(b[1] && b[1].at) || 0));
      const dropCount = Math.max(1, Math.ceil(others.length / 2));
      const extraEvicted = others.slice(0, dropCount).map(([entryKey]) => entryKey);
      if (extraEvicted.length) {
        for (const entryKey of extraEvicted) delete index[entryKey];
        await localStore.remove(extraEvicted).catch(() => {});
      }
      try {
        await localStore.set({ [key]: record, [AI_LEDGER_INDEX]: index });
        return { written: true, unitCount: units.length, bytes, compacted: extraEvicted.length };
      } catch (_retryErr) {
        delete index[key];
        if (extraEvicted.length || evicted.length) {
          await localStore.set({ [AI_LEDGER_INDEX]: index }).catch(() => {});
        }
        return { written: false };
      }
    }
  });
}
