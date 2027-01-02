// Per-video translation ledger. Committed semantic units persist in
// chrome.storage.local so replaying, seeking back and reloading a video cost
// no provider requests. The ledger is keyed by everything that can change a
// translation: video, caption track contents, target language, provider,
// model, extra request parameters, context sizes and prompt version.
import { commitStateSkipCommitted } from "../shared/commit-state.ts";
import {
  AI_CACHE_CLEAR_REVISION_KEY,
  AI_LEDGER_INDEX_KEY,
  AI_LEDGER_KEY_PREFIX,
  AI_PROMPT_CACHE_VERSION,
  normalizeAiProviderType,
  parseFiniteNumber,
  utf8ByteLength
} from "../shared/core.ts";
import type { AlignedChunk, CommitLaneState, CueItem } from "../shared/types.ts";
import { prefetchAiBatches } from "./cue-playback.ts";
import { maybeScheduleAutoGlossaryDistill } from "./channel-glossary.ts";
import { emitDebug } from "./diagnostics.ts";
import {
  cacheAiDisplayNeighborhood,
  mergeCueTexts,
  repaintActiveAiTranslation,
  semanticDisplayWidth
} from "./display.ts";
import { aiRequestBatch, groupKey } from "./semantic.ts";
import {
  captureCaptionSession,
  captureLedgerGeneration,
  captionSession,
  isCaptionSessionCurrent,
  isLedgerGenerationCurrent
} from "./session.ts";
import { extensionContextAlive, sendRuntimeMessage, settings } from "./state-ui.ts";
import { notifyTranscriptDataChanged } from "./transcript-sidebar.ts";
import type {
  CaptionSessionToken,
  CommittedSemanticUnit,
  LedgerChunkRecord,
  LedgerUnitRecord,
  TranslationLedgerState
} from "./types.ts";

export const AI_LEDGER_MAX_VIDEOS = 60;
export const AI_LEDGER_MAX_TOTAL_CHARS = 4000000;
export const AI_LEDGER_WRITE_DELAY_MS = 3500;
export const AI_LEDGER_LOAD_TIMEOUT_MS = 1500;
// Wait briefly for a local ledger hit before painting the first subtitle frame
// so reopening a cached video renders its translation directly without flashing "…".
export const AI_LEDGER_STARTUP_WAIT_MS = 80;

export function fnv1aFeed(hash: number, value: unknown): number {
  const text = String(value == null ? "" : value);
  let next = hash;
  for (let i = 0; i < text.length; i++) {
    next ^= text.charCodeAt(i);
    next = Math.imul(next, 16777619);
  }
  next ^= 31;
  return Math.imul(next, 16777619);
}

export function hashFnv1aParts(parts: unknown[]): number {
  let hash = 2166136261;
  for (const part of parts) hash = fnv1aFeed(hash, part);
  return hash >>> 0;
}

export function cueTrackFingerprint(
  videoId: string,
  trackKind: string,
  sourceLang: string,
  trackId: string,
  cues: CueItem[]
): string {
  let hash = 2166136261;
  hash = fnv1aFeed(hash, videoId);
  hash = fnv1aFeed(hash, trackKind);
  hash = fnv1aFeed(hash, sourceLang);
  hash = fnv1aFeed(hash, trackId);
  hash = fnv1aFeed(hash, cues.length);
  for (const cue of cues) {
    hash = fnv1aFeed(hash, cue.start);
    hash = fnv1aFeed(hash, cue.dur);
    hash = fnv1aFeed(hash, cue.text);
    for (const part of Array.isArray(cue.parts) ? cue.parts : []) {
      hash = fnv1aFeed(hash, part && part.offsetMs);
      hash = fnv1aFeed(hash, part && part.durationMs);
      hash = fnv1aFeed(hash, part && part.text);
    }
  }
  return `${cues.length}:${hash >>> 0}`;
}

// One ledger is open at a time on captionSession: the current track's.
// Commits of a stale track generation are ignored; a pending write of the
// previous track is flushed before the next one opens or on reset.
export function aiLedgerCurrent(): TranslationLedgerState | null {
  return captionSession.ledger || null;
}

export function aiLedgerScopeToken(): number | CaptionSessionToken {
  return typeof captureLedgerGeneration === "function"
    ? captureLedgerGeneration() : captureCaptionSession();
}

function isAiLedgerScopeCurrent(token: number | CaptionSessionToken | null): boolean {
  return typeof isLedgerGenerationCurrent === "function"
    ? isLedgerGenerationCurrent(token) : isCaptionSessionCurrent(token);
}

export function aiLedgerHash(parts: unknown[]): string {
  return hashFnv1aParts(parts).toString(36);
}

export function aiLedgerStorageKey(): string {
  const videoId = String(captionSession.cueVideoId || "");
  const track = String(captionSession.cueTrackSignature || "");
  if (!videoId || !track) return "";
  const providerType = normalizeAiProviderType(settings.aiProviderType, "openai");
  const parts: unknown[] = [
    track, settings.targetLang, settings.aiBaseUrl, settings.aiModel,
    settings.aiExtraBodyRevision, settings.aiContextPast, settings.aiContextFuture,
    AI_PROMPT_CACHE_VERSION
  ];
  if (providerType !== "openai") parts.push("provider:" + providerType);
  const glossaryFp = String(captionSession.channelGlossaryFingerprint || "");
  if (glossaryFp) parts.push("glossary:" + glossaryFp);
  return AI_LEDGER_KEY_PREFIX + videoId + ":" + aiLedgerHash(parts);
}

function aiLedgerStore(): chrome.storage.StorageArea | null {
  try {
    return typeof extensionContextAlive === "function" && !extensionContextAlive()
      ? null : (chrome.storage && chrome.storage.local) || null;
  } catch (_e) {
    return null;
  }
}

function aiLedgerGroupCached(id: number): boolean {
  return captionSession.transCache.has(groupKey(id));
}

// True while the current track's ledger is still loading. Requests wait so a
// provider is never asked for units the ledger is about to supply.
export function aiLedgerBlocksRequests(): boolean {
  const ledger = aiLedgerCurrent();
  return !!(ledger && ledger.loading && isAiLedgerScopeCurrent(ledger.token));
}

// True during the short startup grace window of an initial ledger load so the
// first frame can paint original + cached translation together without flashing "…".
export function aiLedgerAwaitingFirstPaint(): boolean {
  const ledger = aiLedgerCurrent();
  return !!(ledger && ledger.loading && ledger.startupGrace &&
    isAiLedgerScopeCurrent(ledger.token));
}

// A unit as stored: [first, last, sourceHash, translation, chunks], where
// chunks are [first, last, translation, sentenceBoundaryAfter ? 1 : 0].
export function aiLedgerRecordForUnit(unit: CommittedSemanticUnit): LedgerUnitRecord | null {
  const members = unit.members;
  const first = members[0];
  const last = members[members.length - 1];
  if (!Number.isInteger(first) || !Number.isInteger(last) ||
      last - first + 1 !== members.length) return null;
  let chunks: LedgerChunkRecord[] | null = null;
  if (Array.isArray(unit.alignedChunks) && unit.alignedChunks.length) {
    chunks = [];
    let expected = first;
    for (const chunk of unit.alignedChunks) {
      const ids = chunk.ids.map(Number);
      if (ids[0] !== expected || ids[ids.length - 1] - ids[0] + 1 !== ids.length) {
        chunks = null;
        break;
      }
      chunks.push([ids[0], ids[ids.length - 1], chunk.translation, chunk.sentenceBoundaryAfter ? 1 : 0]);
      expected = ids[ids.length - 1] + 1;
    }
    if (chunks && expected !== last + 1) chunks = null;
  }
  return [first, last, aiLedgerHash([unit.source]), unit.translation, chunks];
}

function ledgerClearStateBlocksWrite(clearStateRaw: unknown, videoId: string, cacheRevision: number): boolean {
  if (!clearStateRaw || typeof clearStateRaw !== "object") return false;
  const clearState = clearStateRaw as {
    rev?: unknown;
    allRev?: unknown;
    videoId?: unknown;
    byVideo?: Record<string, unknown>;
  };
  if (clearState.allRev !== undefined || (clearState.byVideo && typeof clearState.byVideo === "object")) {
    const allRev = Math.max(0, Math.floor(parseFiniteNumber(clearState.allRev) || 0));
    if (allRev > cacheRevision) return true;
    const vidRev = clearState.byVideo && typeof clearState.byVideo === "object"
      ? Math.max(0, Math.floor(parseFiniteNumber(clearState.byVideo[videoId]) || 0)) : 0;
    return vidRev > cacheRevision;
  }
  const clearRev = Math.max(0, Math.floor(parseFiniteNumber(clearState.rev) || 0));
  const clearVideo = String(clearState.videoId || "");
  return clearRev > cacheRevision && (!clearVideo || clearVideo === videoId);
}

export function recordAiLedgerUnits(units: CommittedSemanticUnit[]): void {
  const ledger = aiLedgerCurrent();
  if (!ledger || ledger.loading || !isAiLedgerScopeCurrent(ledger.token)) return;
  if (!ledger.dirtyUnitStarts) ledger.dirtyUnitStarts = new Set<number>();
  let changed = false;
  for (const unit of Array.isArray(units) ? units : []) {
    const record = unit && unit.translation ? aiLedgerRecordForUnit(unit) : null;
    if (!record) continue;
    ledger.units.set(record[0], record);
    ledger.dirtyUnitStarts.add(record[0]);
    changed = true;
  }
  if (changed) scheduleAiLedgerWrite();
}

export function scheduleAiLedgerWrite(): void {
  const ledger = aiLedgerCurrent();
  if (!ledger || ledger.timer) return;
  ledger.timer = setTimeout(() => {
    ledger.timer = null;
    flushAiLedger(ledger);
  }, AI_LEDGER_WRITE_DELAY_MS);
}

function aiLedgerSendRuntime(message: Record<string, unknown>): Promise<Record<string, unknown> | null> {
  if (typeof sendRuntimeMessage !== "function" ||
      typeof chrome !== "object" || !chrome || !chrome.runtime ||
      typeof chrome.runtime.getURL !== "function") {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = (val: Record<string, unknown> | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => done(null), 5000);
    const sent = sendRuntimeMessage(message, (resp, runtimeError) => {
      if (runtimeError) { done(null); return; }
      done(resp && typeof resp === "object" ? (resp as Record<string, unknown>) : null);
    });
    if (!sent) done(null);
  });
}

export function flushAiLedger(ledgerValue?: TranslationLedgerState | null): Promise<void> {
  const ledger = ledgerValue || aiLedgerCurrent();
  const chain = captionSession.ledgerWriteChain || Promise.resolve();
  if (!ledger || !ledger.key || !ledger.units.size || ledger.discarded) return chain;
  if (ledger.timer) {
    clearTimeout(ledger.timer);
    ledger.timer = null;
  }
  const store = aiLedgerStore();
  if (!store) return chain;
  const key = ledger.key;
  const needsMerge = !!ledger.timedOut;
  const dirtyStarts = ledger.dirtyUnitStarts && ledger.dirtyUnitStarts.size
    ? new Set(ledger.dirtyUnitStarts) : null;
  const sendFull = needsMerge || !dirtyStarts;
  const deltaSnapshot = new Map<number, LedgerUnitRecord>();
  if (sendFull) {
    for (const [start, rec] of ledger.units) deltaSnapshot.set(start, rec);
  } else {
    for (const start of dirtyStarts!) {
      const rec = ledger.units.get(start);
      if (rec) deltaSnapshot.set(start, rec);
    }
  }
  if (!deltaSnapshot.size) return chain;
  const fullSnapshot = new Map(ledger.units);
  captionSession.ledgerWriteChain = chain.then(async () => {
    if (ledger.discarded) return;
    if (!ledger.cacheRevisionLoaded) {
      try {
        const revGot = await store.get({ [AI_CACHE_CLEAR_REVISION_KEY]: null }) as Record<string, unknown>;
        const state = revGot && (revGot[AI_CACHE_CLEAR_REVISION_KEY] as { rev?: unknown } | null);
        const rev = Math.max(0, Math.floor(parseFiniteNumber(state && state.rev) || 0));
        if (rev > ledger.cacheRevision) ledger.cacheRevision = rev;
        ledger.cacheRevisionLoaded = true;
      } catch (_e) { /* keep current revision */ }
    }
    const deltaUnits = Array.from(deltaSnapshot.values());
    const bgResp = await aiLedgerSendRuntime({
      type: "ledgerWrite",
      key,
      videoId: ledger.videoId,
      groups: ledger.groups,
      units: deltaUnits,
      cacheRevision: ledger.cacheRevision
    });
    if (bgResp && bgResp.ok) {
      ledger.timedOut = false;
      if (ledger.dirtyUnitStarts) {
        for (const [start, rec] of deltaSnapshot) {
          if (ledger.units.get(start) === rec) ledger.dirtyUnitStarts.delete(start);
        }
      }
      return;
    }
    const mergedMap = new Map<number, LedgerUnitRecord>();
    const fallbackUnits = Array.from(fullSnapshot.values());
    if (needsMerge) {
      try {
        const existingGot = await store.get(key) as Record<string, unknown>;
        const existingRec = existingGot && existingGot[key] as {
          v?: unknown;
          groups?: unknown;
          units?: unknown;
        } | null | undefined;
        if (existingRec && existingRec.v === 1 && existingRec.groups === ledger.groups &&
            Array.isArray(existingRec.units)) {
          for (const rec of existingRec.units as LedgerUnitRecord[]) {
            if (!Array.isArray(rec) || !Number.isInteger(rec[0]) || !Number.isInteger(rec[1])) continue;
            const overlapsLocal = fallbackUnits.some((local) =>
              Array.isArray(local) && Number.isInteger(local[0]) && Number.isInteger(local[1]) &&
              rec[0] <= local[1] && rec[1] >= local[0]
            );
            if (!overlapsLocal) mergedMap.set(rec[0], rec);
          }
        }
        ledger.timedOut = false;
      } catch (_e) { /* keep local units; retry merge on next flush */ }
    }
    for (const [start, rec] of fullSnapshot) mergedMap.set(start, rec);
    const units = Array.from(mergedMap.values()).sort((a, b) => a[0] - b[0]);
    const record = { v: 1, groups: ledger.groups, units };
    const serialized = JSON.stringify(record);
    const bytes = utf8ByteLength(serialized);
    const got = await store.get({
      [AI_LEDGER_INDEX_KEY]: {},
      [AI_CACHE_CLEAR_REVISION_KEY]: null
    }) as Record<string, unknown>;
    if (ledger.discarded) return;
    if (ledgerClearStateBlocksWrite(got && got[AI_CACHE_CLEAR_REVISION_KEY], ledger.videoId, ledger.cacheRevision)) {
      return;
    }
    const rawIndex = got && got[AI_LEDGER_INDEX_KEY];
    const index: Record<string, { chars?: number; bytes?: number; at?: number }> =
      rawIndex && typeof rawIndex === "object"
        ? (rawIndex as Record<string, { chars?: number; bytes?: number; at?: number }>)
        : {};
    index[key] = { chars: serialized.length, bytes, at: Date.now() };
    const entries = Object.entries(index).sort(
      (a, b) => (Number(b[1] && b[1].at) || 0) - (Number(a[1] && a[1].at) || 0)
    );
    const evicted: string[] = [];
    let total = 0;
    let keptCount = 0;
    for (const [entryKey, entry] of entries) {
      const entryBytes = Math.max(0, Number(entry && (entry.bytes || entry.chars)) || 0);
      if (entryKey !== key &&
          (keptCount >= AI_LEDGER_MAX_VIDEOS || total + entryBytes > AI_LEDGER_MAX_TOTAL_CHARS)) {
        evicted.push(entryKey);
        delete index[entryKey];
      } else {
        keptCount++;
        total += entryBytes;
      }
    }
    if (evicted.length) await store.remove(evicted);
    if (ledger.discarded) return;
    await store.set({ [key]: record, [AI_LEDGER_INDEX_KEY]: index });
    if (ledger.dirtyUnitStarts) {
      for (const [start, rec] of deltaSnapshot) {
        if (ledger.units.get(start) === rec) ledger.dirtyUnitStarts.delete(start);
      }
    }
  }).catch(() => { /* quota or a closed context; the session cache still works */ });
  return captionSession.ledgerWriteChain;
}

export function resetAiTranslationLedger(options?: { discardPendingWrite?: boolean }): void {
  const ledger = aiLedgerCurrent();
  if (!ledger) return;
  if (ledger.loadTimer) {
    clearTimeout(ledger.loadTimer);
    ledger.loadTimer = null;
  }
  if (ledger.startupTimer) {
    clearTimeout(ledger.startupTimer);
    ledger.startupTimer = null;
  }
  ledger.loading = false;
  ledger.startupGrace = false;
  if (options && options.discardPendingWrite) {
    ledger.discarded = true;
    if (ledger.timer) {
      clearTimeout(ledger.timer);
      ledger.timer = null;
    }
  } else if (ledger.timer) {
    flushAiLedger(ledger);
  }
  captionSession.ledger = null;
}

// Put stored units back into the session caches. Only whole units whose
// source text still matches and whose positions are all free are used, and a
// unit never crosses a hard-pause region.
export function hydrateAiLedgerUnits(units: unknown): LedgerUnitRecord[] {
  const groups = captionSession.sentGroups || [];
  const groupToRegion = captionSession.semanticGroupToCommitRegion || [];
  const hydrated: LedgerUnitRecord[] = [];
  const members: number[] = [];
  for (const record of Array.isArray(units) ? units : []) {
    if (!Array.isArray(record) || record.length < 4) continue;
    const [first, last, sourceHash, translation, chunks] = record as LedgerUnitRecord;
    if (!Number.isInteger(first) || !Number.isInteger(last) || first < 0 ||
        last < first || last >= groups.length || typeof translation !== "string" || !translation ||
        groupToRegion[first] !== groupToRegion[last]) continue;
    let free = true;
    for (let id = first; id <= last; id++) {
      if (aiLedgerGroupCached(id)) { free = false; break; }
    }
    if (!free) continue;
    const ids: number[] = [];
    for (let id = first; id <= last; id++) ids.push(id);
    const source = mergeCueTexts(ids.map((id) => groups[id]));
    if (aiLedgerHash([source]) !== sourceHash) continue;
    const unitId = `semantic-${first}-${last}`;
    for (const id of ids) {
      const key = groupKey(id);
      captionSession.transCache.set(key, translation);
      captionSession.semanticUnitCache.set(key, unitId);
      captionSession.semanticSourceCache.set(key, source);
    }
    if (Array.isArray(chunks) && chunks.length) {
      const normalizedChunks = chunks.map((chunk): AlignedChunk | null => {
        if (!Array.isArray(chunk) || chunk.length < 3) return null;
        const [start, end, text, boundary] = chunk;
        if (!Number.isInteger(start) || !Number.isInteger(end) ||
            start < first || end > last || end < start) return null;
        const translationText = String(text || "");
        if (!translationText) return null;
        const chunkIds: string[] = [];
        for (let id = start; id <= end; id++) chunkIds.push(String(id));
        return {
          ids: chunkIds,
          translation: translationText,
          sentenceBoundaryAfter: boundary === 1
        };
      }).filter((item): item is AlignedChunk => item !== null);
      if (normalizedChunks.length) {
        captionSession.semanticAlignedChunksCache.set(unitId, normalizedChunks);
      }
    }
    hydrated.push(record as LedgerUnitRecord);
    members.push(...ids);
    if (captionSession.semanticRegionAheadCache && Number.isInteger(groupToRegion[first])) {
      captionSession.semanticRegionAheadCache.add(groupToRegion[first]);
    }
  }
  if (members.length) {
    cacheAiDisplayNeighborhood(members, false);
    if (typeof semanticDisplayWidth === "function") {
      captionSession.semanticLayoutWidth = semanticDisplayWidth();
    }
    for (const [regionIndex, state] of captionSession.semanticCommitStateByRegion) {
      aiSkipCommittedBlock(regionIndex, state);
    }
    if (typeof notifyTranscriptDataChanged === "function") notifyTranscriptDataChanged();
  }
  return hydrated;
}

// A commit lane whose cursor reaches an already committed block (from the
// ledger or an earlier seek) continues after the block instead of stopping
// there. Even when the cursor itself is uncached, clamp limitEnd before any
// later cached block so a commit window never collides with it.
export function aiSkipCommittedBlock(
  regionIndex: number,
  state: CommitLaneState | null | undefined
): CommitLaneState | null | undefined {
  const regions = captionSession.semanticCommitRegions;
  const region = regions ? regions[regionIndex] : null;
  if (!region || !state || state.cursor > region.end) return state;
  // O(1) fast path during linear playback when no out-of-order block (from
  // ledger hydration or reseed) exists ahead of the cursor in this region.
  const hasAhead = !captionSession.semanticRegionAheadCache ||
    captionSession.semanticRegionAheadCache.has(regionIndex);
  if (!hasAhead && state.limitEnd === region.end && !aiLedgerGroupCached(state.cursor)) {
    return state;
  }
  let cursor = state.cursor;
  while (cursor <= region.end && aiLedgerGroupCached(cursor)) cursor++;
  let limitEnd = region.end;
  for (let id = cursor; id <= region.end; id++) {
    if (aiLedgerGroupCached(id)) {
      limitEnd = id - 1;
      break;
    }
  }
  if (limitEnd === region.end && captionSession.semanticRegionAheadCache) {
    captionSession.semanticRegionAheadCache.delete(regionIndex);
  }
  const nextLimit = cursor > region.end ? region.end : limitEnd;
  if (cursor === state.cursor && nextLimit === state.limitEnd) return state;
  const skipped = cursor > state.cursor;
  commitStateSkipCommitted(state, cursor, nextLimit);
  if (skipped) {
    emitDebug("semantic-committed-block-skipped", {
      regionIndex, cursor, limitEnd: state.limitEnd
    });
  }
  return state;
}

// Open the current track's ledger. Requests wait until it has loaded (or a
// short timeout passed), then playback continues from whatever is missing.
export function loadAiTranslationLedger(options?: { startupGrace?: boolean }): Promise<number> {
  resetAiTranslationLedger();
  const key = aiLedgerStorageKey();
  const token = aiLedgerScopeToken();
  const groups = captionSession.sentGroups ? captionSession.sentGroups.length : 0;
  const store = aiLedgerStore();
  const videoId = String(captionSession.cueVideoId || captionSession.currentVideoId || "");
  const loading = !!(key && store);
  const startupGrace = !!(loading && options && options.startupGrace);
  const ledger: TranslationLedgerState = {
    key, videoId, token, groups, units: new Map(),
    dirtyUnitStarts: new Set(),
    cacheRevision: 0, cacheRevisionLoaded: false, discarded: false,
    loading, startupGrace, timedOut: false, timer: null, loadTimer: null, startupTimer: null
  };
  captionSession.ledger = ledger;
  if (!ledger.loading || !store) return Promise.resolve(0);
  if (ledger.startupGrace) {
    ledger.startupTimer = setTimeout(() => {
      ledger.startupTimer = null;
      if (!ledger.startupGrace) return;
      ledger.startupGrace = false;
      if (!isAiLedgerScopeCurrent(token) || aiLedgerCurrent() !== ledger) return;
      if (typeof repaintActiveAiTranslation === "function") repaintActiveAiTranslation();
    }, AI_LEDGER_STARTUP_WAIT_MS);
  }
  const revisionRead = Promise.resolve(store.get({ [AI_CACHE_CLEAR_REVISION_KEY]: null }))
    .then((raw) => {
      const got = raw as Record<string, unknown> | null | undefined;
      const state = got && got[AI_CACHE_CLEAR_REVISION_KEY] as { rev?: unknown } | null | undefined;
      ledger.cacheRevision = Math.max(0, Math.floor(parseFiniteNumber(state && state.rev) || 0));
      ledger.cacheRevisionLoaded = true;
    }).catch(() => {});
  const LEDGER_TIMEOUT = Symbol("ledger-timeout");
  const finish = (units: unknown): number => {
    if (ledger.loadTimer) {
      clearTimeout(ledger.loadTimer);
      ledger.loadTimer = null;
    }
    if (ledger.startupTimer) {
      clearTimeout(ledger.startupTimer);
      ledger.startupTimer = null;
    }
    const hadStartupGrace = ledger.startupGrace;
    ledger.startupGrace = false;
    if (!ledger.loading) return 0;
    ledger.loading = false;
    if (units === LEDGER_TIMEOUT) ledger.timedOut = true;
    if (!isAiLedgerScopeCurrent(token) || aiLedgerCurrent() !== ledger) return 0;
    const hydrated = Array.isArray(units) ? hydrateAiLedgerUnits(units) : [];
    for (const record of hydrated) ledger.units.set(record[0], record);
    emitDebug("semantic-ledger-loaded", {
      units: hydrated.length,
      stored: Array.isArray(units) ? units.length : 0
    });
    if ((hydrated.length || hadStartupGrace) && typeof repaintActiveAiTranslation === "function") {
      repaintActiveAiTranslation();
    }
    if (hydrated.length && typeof maybeScheduleAutoGlossaryDistill === "function") {
      maybeScheduleAutoGlossaryDistill();
    }
    // Requests were held while loading; resume them from the playhead.
    const active = captionSession.activeGroupIdx;
    if (settings.enabled && active >= 0) {
      aiRequestBatch(active, true, true);
      if (typeof prefetchAiBatches === "function") prefetchAiBatches(active, false);
    }
    return hydrated.length;
  };
  const timeout = new Promise<symbol>((resolve) => {
    ledger.loadTimer = setTimeout(() => {
      ledger.loadTimer = null;
      resolve(LEDGER_TIMEOUT);
    }, AI_LEDGER_LOAD_TIMEOUT_MS);
  });
  const pendingWrites = (captionSession.ledgerWriteChain || Promise.resolve()).catch(() => {});
  const read = Promise.all([pendingWrites.then(() => store.get(key)), revisionRead])
    .then(([raw]) => {
      const got = raw as Record<string, unknown> | null | undefined;
      const record = got && got[key] as { v?: unknown; groups?: unknown; units?: unknown } | null | undefined;
      return record && record.v === 1 && record.groups === groups && Array.isArray(record.units)
        ? record.units : [];
    }).catch(() => []);
  return Promise.race([read, timeout]).then(finish, () => finish([]));
}
