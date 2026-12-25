// Per-video translation ledger. Committed semantic units persist in
// chrome.storage.local so replaying, seeking back and reloading a video cost
// no provider requests. The ledger is keyed by everything that can change a
// translation: video, caption track contents, target language, provider,
// model, extra request parameters, context sizes and prompt version.
"use strict";

const AI_LEDGER_KEY_PREFIX = YTDS_SHARED.AI_LEDGER_KEY_PREFIX || "aiLedgerV1:";
const AI_LEDGER_INDEX_KEY = YTDS_SHARED.AI_LEDGER_INDEX_KEY || "aiLedgerIndexV1";
const AI_CACHE_CLEAR_REVISION_KEY = YTDS_SHARED.AI_CACHE_CLEAR_REVISION_KEY || "aiTranslationCacheRevision";
const AI_LEDGER_MAX_VIDEOS = 60;
const AI_LEDGER_MAX_TOTAL_CHARS = 4000000;
const AI_LEDGER_WRITE_DELAY_MS = 1500;
const AI_LEDGER_LOAD_TIMEOUT_MS = 1500;
// Wait briefly for a local ledger hit before painting the first subtitle frame
// so reopening a cached video renders its translation directly without flashing "…".
const AI_LEDGER_STARTUP_WAIT_MS = 80;

// One ledger is open at a time on captionSession: the current track's.
// Commits of a stale track generation are ignored; a pending write of the
// previous track is flushed before the next one opens or on reset.
function aiLedgerCurrent() {
  return captionSession.ledger || null;
}

function aiLedgerScopeToken() {
  return typeof captureLedgerGeneration === "function"
    ? captureLedgerGeneration() : captureCaptionSession();
}

function isAiLedgerScopeCurrent(token) {
  return typeof isLedgerGenerationCurrent === "function"
    ? isLedgerGenerationCurrent(token) : isCaptionSessionCurrent(token);
}

function aiLedgerHash(parts) {
  const hash = typeof hashFnv1aParts === "function"
    ? hashFnv1aParts(parts)
    : (() => {
        let value = 2166136261;
        for (const part of parts) {
          const text = String(part == null ? "" : part);
          for (let i = 0; i < text.length; i++) {
            value ^= text.charCodeAt(i);
            value = Math.imul(value, 16777619);
          }
          value ^= 31;
          value = Math.imul(value, 16777619);
        }
        return value >>> 0;
      })();
  return hash.toString(36);
}

function aiLedgerStorageKey() {
  const videoId = String(captionSession.cueVideoId || "");
  const track = String(captionSession.cueTrackSignature || "");
  if (!videoId || !track) return "";
  return AI_LEDGER_KEY_PREFIX + videoId + ":" + aiLedgerHash([
    track, settings.targetLang, settings.aiBaseUrl, settings.aiModel,
    settings.aiExtraBodyRevision, settings.aiContextPast, settings.aiContextFuture,
    YTDS_SHARED.AI_PROMPT_CACHE_VERSION
  ]);
}

function aiLedgerStore() {
  try {
    return typeof extensionContextAlive === "function" && !extensionContextAlive()
      ? null : (chrome.storage && chrome.storage.local) || null;
  } catch (_e) {
    return null;
  }
}

function aiLedgerGroupCached(id) {
  return captionSession.transCache.has(groupKey(id));
}

// True while the current track's ledger is still loading. Requests wait so a
// provider is never asked for units the ledger is about to supply.
function aiLedgerBlocksRequests() {
  const ledger = aiLedgerCurrent();
  return !!(ledger && ledger.loading && isAiLedgerScopeCurrent(ledger.token));
}

// True during the short startup grace window of an initial ledger load so the
// first frame can paint original + cached translation together without flashing "…".
function aiLedgerAwaitingFirstPaint() {
  const ledger = aiLedgerCurrent();
  return !!(ledger && ledger.loading && ledger.startupGrace &&
    isAiLedgerScopeCurrent(ledger.token));
}

// A unit as stored: [first, last, sourceHash, translation, chunks], where
// chunks are [first, last, translation, sentenceBoundaryAfter ? 1 : 0].
function aiLedgerRecordForUnit(unit) {
  const members = unit.members;
  const first = members[0];
  const last = members[members.length - 1];
  if (!Number.isInteger(first) || !Number.isInteger(last) ||
      last - first + 1 !== members.length) return null;
  let chunks = null;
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

function recordAiLedgerUnits(units) {
  const ledger = aiLedgerCurrent();
  if (!ledger || ledger.loading || !isAiLedgerScopeCurrent(ledger.token)) return;
  let changed = false;
  for (const unit of Array.isArray(units) ? units : []) {
    const record = unit && unit.translation ? aiLedgerRecordForUnit(unit) : null;
    if (!record) continue;
    ledger.units.set(record[0], record);
    changed = true;
  }
  if (changed) scheduleAiLedgerWrite();
}

function scheduleAiLedgerWrite() {
  const ledger = aiLedgerCurrent();
  if (!ledger || ledger.timer) return;
  ledger.timer = setTimeout(() => {
    ledger.timer = null;
    flushAiLedger(ledger);
  }, AI_LEDGER_WRITE_DELAY_MS);
}

function flushAiLedger(ledgerValue) {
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
  const localSnapshot = new Map(ledger.units);
  captionSession.ledgerWriteChain = chain.then(async () => {
    if (ledger.discarded) return;
    const mergedMap = new Map();
    if (needsMerge) {
      try {
        const existingGot = await store.get(key);
        const existingRec = existingGot && existingGot[key];
        if (existingRec && existingRec.v === 1 && existingRec.groups === ledger.groups &&
            Array.isArray(existingRec.units)) {
          for (const rec of existingRec.units) {
            if (Array.isArray(rec) && Number.isInteger(rec[0])) mergedMap.set(rec[0], rec);
          }
        }
      } catch (_e) { /* keep local units */ }
      ledger.timedOut = false;
    }
    for (const [start, rec] of localSnapshot) mergedMap.set(start, rec);
    const units = Array.from(mergedMap.values()).sort((a, b) => a[0] - b[0]);
    const record = { v: 1, groups: ledger.groups, units };
    const chars = JSON.stringify(record).length;
    const got = await store.get({
      [AI_LEDGER_INDEX_KEY]: {},
      [AI_CACHE_CLEAR_REVISION_KEY]: null
    });
    if (ledger.discarded) return;
    const clearState = got && got[AI_CACHE_CLEAR_REVISION_KEY];
    const clearRev = Math.max(0, Number(clearState && clearState.rev) || 0);
    const clearVideo = String(clearState && clearState.videoId || "");
    if (clearRev > ledger.cacheRevision && (!clearVideo || clearVideo === ledger.videoId)) return;
    const index = got && got[AI_LEDGER_INDEX_KEY] && typeof got[AI_LEDGER_INDEX_KEY] === "object"
      ? got[AI_LEDGER_INDEX_KEY] : {};
    index[key] = { chars, at: Date.now() };
    // Evict least recently written ledgers beyond the count or size budget.
    const entries = Object.entries(index).sort(
      (a, b) => (Number(b[1] && b[1].at) || 0) - (Number(a[1] && a[1].at) || 0)
    );
    const evicted = [];
    let total = 0;
    entries.forEach(([entryKey, entry], position) => {
      total += Number(entry && entry.chars) || 0;
      if (entryKey !== key && (position >= AI_LEDGER_MAX_VIDEOS || total > AI_LEDGER_MAX_TOTAL_CHARS)) {
        evicted.push(entryKey);
        delete index[entryKey];
      }
    });
    if (evicted.length) await store.remove(evicted);
    await store.set({ [key]: record, [AI_LEDGER_INDEX_KEY]: index });
  }).catch(() => { /* quota or a closed context; the session cache still works */ });
  return captionSession.ledgerWriteChain;
}

function resetAiTranslationLedger(options) {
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
function hydrateAiLedgerUnits(units) {
  const groups = captionSession.sentGroups || [];
  const groupToRegion = captionSession.semanticGroupToCommitRegion || [];
  const hydrated = [];
  const members = [];
  for (const record of Array.isArray(units) ? units : []) {
    if (!Array.isArray(record) || record.length < 4) continue;
    const [first, last, sourceHash, translation, chunks] = record;
    if (!Number.isInteger(first) || !Number.isInteger(last) || first < 0 ||
        last < first || last >= groups.length || typeof translation !== "string" || !translation ||
        groupToRegion[first] !== groupToRegion[last]) continue;
    let free = true;
    for (let id = first; id <= last; id++) {
      if (aiLedgerGroupCached(id)) { free = false; break; }
    }
    if (!free) continue;
    const ids = [];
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
      const normalizedChunks = chunks.map((chunk) => {
        if (!Array.isArray(chunk) || chunk.length < 3) return null;
        const [start, end, text, boundary] = chunk;
        if (!Number.isInteger(start) || !Number.isInteger(end) ||
            start < first || end > last || end < start) return null;
        const translationText = String(text || "");
        if (!translationText) return null;
        const chunkIds = [];
        for (let id = start; id <= end; id++) chunkIds.push(String(id));
        return {
          ids: chunkIds,
          translation: translationText,
          sentenceBoundaryAfter: boundary === 1
        };
      }).filter(Boolean);
      if (normalizedChunks.length) {
        captionSession.semanticAlignedChunksCache.set(unitId, normalizedChunks);
      }
    }
    hydrated.push(record);
    members.push(...ids);
  }
  if (members.length) {
    cacheAiDisplayNeighborhood(members, false);
    for (const [regionIndex, state] of captionSession.semanticCommitStateByRegion) {
      aiSkipCommittedBlock(regionIndex, state);
    }
  }
  return hydrated;
}

// A commit lane whose cursor reaches an already committed block (from the
// ledger or an earlier seek) continues after the block instead of stopping
// there. Even when the cursor itself is uncached, clamp limitEnd before any
// later cached block so a commit window never collides with it.
function aiSkipCommittedBlock(regionIndex, state) {
  const regions = captionSession.semanticCommitRegions;
  const region = regions ? regions[regionIndex] : null;
  if (!region || !state || state.cursor > region.end) return state;
  let cursor = state.cursor;
  while (cursor <= region.end && aiLedgerGroupCached(cursor)) cursor++;
  let limitEnd = region.end;
  for (let id = cursor; id <= region.end; id++) {
    if (aiLedgerGroupCached(id)) {
      limitEnd = id - 1;
      break;
    }
  }
  const nextLimit = cursor > region.end ? region.end : limitEnd;
  if (cursor === state.cursor && nextLimit === state.limitEnd) return state;
  const skipped = cursor > state.cursor;
  YTDS_SHARED.commitStateSkipCommitted(state, cursor, nextLimit);
  if (skipped) {
    emitDebug("semantic-committed-block-skipped", {
      regionIndex, cursor, limitEnd: state.limitEnd
    });
  }
  return state;
}

// Open the current track's ledger. Requests wait until it has loaded (or a
// short timeout passed), then playback continues from whatever is missing.
function loadAiTranslationLedger(options) {
  resetAiTranslationLedger();
  const key = aiLedgerStorageKey();
  const token = aiLedgerScopeToken();
  const groups = captionSession.sentGroups ? captionSession.sentGroups.length : 0;
  const store = aiLedgerStore();
  const videoId = String(captionSession.cueVideoId || captionSession.currentVideoId || "");
  const loading = !!(key && store);
  const startupGrace = !!(loading && options && options.startupGrace);
  const ledger = {
    key, videoId, token, groups, units: new Map(),
    cacheRevision: 0, discarded: false,
    loading, startupGrace, timedOut: false, timer: null, loadTimer: null, startupTimer: null
  };
  captionSession.ledger = ledger;
  if (!ledger.loading) return Promise.resolve(0);
  if (ledger.startupGrace) {
    ledger.startupTimer = setTimeout(() => {
      ledger.startupTimer = null;
      if (!ledger.startupGrace) return;
      ledger.startupGrace = false;
      if (!isAiLedgerScopeCurrent(token) || aiLedgerCurrent() !== ledger) return;
      if (typeof repaintActiveAiTranslation === "function") repaintActiveAiTranslation();
    }, AI_LEDGER_STARTUP_WAIT_MS);
  }
  const revisionRead = store.get({ [AI_CACHE_CLEAR_REVISION_KEY]: null }).then((got) => {
    const state = got && got[AI_CACHE_CLEAR_REVISION_KEY];
    ledger.cacheRevision = Math.max(0, Number(state && state.rev) || 0);
  }).catch(() => {});
  const LEDGER_TIMEOUT = Symbol("ledger-timeout");
  const finish = (units) => {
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
    emitDebug("semantic-ledger-loaded", { units: hydrated.length, stored: Array.isArray(units) ? units.length : 0 });
    if ((hydrated.length || hadStartupGrace) && typeof repaintActiveAiTranslation === "function") {
      repaintActiveAiTranslation();
    }
    // Requests were held while loading; resume them from the playhead.
    const active = captionSession.activeGroupIdx;
    if (settings.enabled && active >= 0) {
      aiRequestBatch(active, true, true);
      if (typeof prefetchAiBatches === "function") prefetchAiBatches(active, false);
    }
    return hydrated.length;
  };
  const timeout = new Promise((resolve) => {
    ledger.loadTimer = setTimeout(() => {
      ledger.loadTimer = null;
      resolve(LEDGER_TIMEOUT);
    }, AI_LEDGER_LOAD_TIMEOUT_MS);
  });
  const pendingWrites = (captionSession.ledgerWriteChain || Promise.resolve()).catch(() => {});
  const read = Promise.all([pendingWrites.then(() => store.get(key)), revisionRead]).then(([got]) => {
    const record = got && got[key];
    return record && record.v === 1 && record.groups === groups && Array.isArray(record.units)
      ? record.units : [];
  }).catch(() => []);
  return Promise.race([read, timeout]).then(finish, () => finish([]));
}
