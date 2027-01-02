// DeepSeek semantic timeline, commit and request pipeline.
import {
  commitStateComplete,
  commitStateCreate,
  commitStateRaiseDemand,
  commitStateReseed,
  monotonicSemanticCommitPlan,
  semanticCommitWindowPlan,
  semanticEffectiveGuardItems,
  shouldReseedSemanticCommitState
} from "../shared/commit-state.ts";
import { isSameLanguage } from "../shared/core.ts";
import {
  cuePauseMs,
  cueReferenceAtoms,
  referenceBatchWindows,
  semanticPauseKind,
  semanticPauseThresholds
} from "../shared/cues.ts";
import { causalCueGroups } from "../shared/stream.ts";
import { normalizeTranslatedText } from "../shared/translation.ts";
import type {
  AlignedChunk,
  CommitLaneState,
  CueItem,
  TranslationItem
} from "../shared/types.ts";
import { aiGroupAtTime } from "./cue-playback.ts";
import { maybeScheduleAutoGlossaryDistill } from "./channel-glossary.ts";
import { emitDebug } from "./diagnostics.ts";
import {
  cacheAiDisplayNeighborhood,
  mergeCueTexts,
  semanticDisplayWidth
} from "./display.ts";
import {
  aiCommitGuardLocal,
  aiCommitPending,
  aiPlanRegionSpan,
  aiSpanCommitGuardLocal,
  aiSpanningRequestFor
} from "./semantic-lookahead.ts";
import {
  aiConfiguredRequestItems,
  aiMaxConcurrency,
  aiMaxRequestItems
} from "./semantic-policy.ts";
import {
  aiResponseWithBufferedProgress,
  handleAiTranslationProgress
} from "./semantic-progress.ts";
import {
  aiRequestIsPlaybackLagging,
  aiRequestIsStaleForTarget,
  aiSeekBacktrackItems,
  beginAiRequest,
  cancelAiRegionRequests,
  cancelAiRequestsBeforeRegion,
  finishAiRequest,
  preemptAiLocalConcurrencyHold,
  promoteAiRequest
} from "./semantic-requests.ts";
import { handleAiBatchResult } from "./semantic-results.ts";
import type { BatchResponsePayload } from "./semantic-results.ts";
import {
  captureCaptionSession,
  captionSession,
  emitCaptionStateTransition,
  isCaptionSessionCurrent,
  resetCaptionSessionState
} from "./session.ts";
import {
  AI_CONTEXT_GROUPS,
  AI_MAX_CURRENT_CHARS,
  AI_SEEK_LEFT_GUARD_ITEMS,
  AI_URGENT_TARGET_TAIL_ITEMS,
  getVideo,
  SEMANTIC_COMMIT_GUARD_ITEMS,
  SEMANTIC_CORE_ITEMS,
  SEMANTIC_HARD_PAUSE_MS,
  SEMANTIC_MIN_COMMIT_RUNWAY_ITEMS,
  SEMANTIC_SOFT_PAUSE_MS,
  sendRuntimeMessage,
  settings
} from "./state-ui.ts";
import {
  aiLedgerBlocksRequests,
  aiSkipCommittedBlock,
  cueTrackFingerprint,
  recordAiLedgerUnits
} from "./translation-ledger.ts";
import { notifyTranscriptDataChanged } from "./transcript-sidebar.ts";
import type { CommittedSemanticUnit, ContentGroup, SemanticSpanRegion } from "./types.ts";

export {
  aiResponseWithBufferedProgress,
  cueTrackFingerprint,
  handleAiTranslationProgress
};

export function groupKey(gIdx: number): string {
  return captionSession.cueVideoId + " g" + gIdx;
}

export function aiPauseAfter(list: CueItem[], index: number): number {
  if (index >= list.length - 1) return Number.POSITIVE_INFINITY;
  return Math.max(0, Number(cuePauseMs(list[index], list[index + 1])) || 0);
}

export function resetSemanticCommitTimeline(): void {
  const regions = captionSession.semanticCommitRegions;
  if (regions) regions.length = 0;
  else captionSession.semanticCommitRegions = [];
  const groupToRegion = captionSession.semanticGroupToCommitRegion;
  if (groupToRegion) groupToRegion.length = 0;
  else captionSession.semanticGroupToCommitRegion = [];
  const stateByRegion = captionSession.semanticCommitStateByRegion;
  if (stateByRegion) stateByRegion.clear();
  else captionSession.semanticCommitStateByRegion = new Map();
}

export function buildSemanticCommitRegions(): void {
  resetSemanticCommitTimeline();
  if (!captionSession.sentGroups || !captionSession.sentGroups.length) return;
  const regions = captionSession.semanticCommitRegions || [];
  captionSession.semanticCommitRegions = regions;
  const groupToRegion = captionSession.semanticGroupToCommitRegion || [];
  captionSession.semanticGroupToCommitRegion = groupToRegion;
  let start = 0;
  for (let end = 0; end < captionSession.sentGroups.length; end++) {
    if (!captionSession.sentGroups[end].hardAfter && end < captionSession.sentGroups.length - 1) continue;
    const regionIndex = regions.length;
    regions.push({ start, end });
    for (let id = start; id <= end; id++) groupToRegion[id] = regionIndex;
    start = end + 1;
  }
}

// Preserve the player's cue timeline while exposing addressable lexical
// references. DeepSeek alone chooses semantic groups; local scopes only
// control preloading distance and pending-indicator stability.
export function buildHybridCueGroups(list: CueItem[]): void {
  // A new cue timeline invalidates its lexical coordinates and immutable
  // commit cursors, even when YouTube reuses the same video id.
  resetCaptionSessionState("track-rebuild");
  const atoms = cueReferenceAtoms(list);
  const groups = causalCueGroups(atoms) as ContentGroup[];
  captionSession.sentGroups = groups;
  captionSession.cueToGroups = Array.from({ length: list.length }, () => []);
  for (let group = 0; group < groups.length; group++) {
    const sourceCueIndex = Number(atoms[group] && atoms[group].sourceCueIndex);
    if (!Number.isInteger(sourceCueIndex) || !captionSession.cueToGroups[sourceCueIndex]) continue;
    groups[group].startIdx = sourceCueIndex;
    groups[group].endIdx = sourceCueIndex;
    captionSession.cueToGroups[sourceCueIndex].push(group);
  }
  captionSession.cueToGroup = captionSession.cueToGroups.map((g) => (g.length ? g[0] : -1));
  captionSession.semanticBatchWindows = referenceBatchWindows(
    list, atoms, 0, 0, true,
    { coreItems: SEMANTIC_CORE_ITEMS, requestItems: SEMANTIC_CORE_ITEMS }
  );
  captionSession.semanticGroupToBatch = new Array(groups.length);
  const pauses: number[] = new Array(groups.length);
  for (let batchIndex = 0; batchIndex < captionSession.semanticBatchWindows.length; batchIndex++) {
    const batch = captionSession.semanticBatchWindows[batchIndex];
    for (let i = batch.start; i <= batch.end; i++) {
      captionSession.semanticGroupToBatch[i] = batchIndex;
      const atom = atoms[i];
      const sourceCueIndex = groups[i].startIdx;
      const nextSourceCueIndex = i + 1 < groups.length ? groups[i + 1].startIdx : -1;
      const crossesCue = sourceCueIndex !== nextSourceCueIndex;
      const timingPauseMs = Math.max(0, Number(atom && atom.pauseAfterMs) || 0);
      const rawCuePauseMs = crossesCue ? aiPauseAfter(list, sourceCueIndex) : 0;
      const hardRawCuePauseMs = Number.isFinite(rawCuePauseMs) &&
        rawCuePauseMs >= SEMANTIC_HARD_PAUSE_MS ? rawCuePauseMs : 0;
      pauses[i] = atom && atom.timed === true
        ? Math.max(timingPauseMs, hardRawCuePauseMs)
        : crossesCue ? rawCuePauseMs : 0;
    }
  }
  // Soft and hard pauses are judged against this video's own rhythm.
  const { softMs, hardMs } = semanticPauseThresholds(
    pauses.filter(Number.isFinite), SEMANTIC_SOFT_PAUSE_MS, SEMANTIC_HARD_PAUSE_MS
  );
  for (let i = 0; i < groups.length; i++) {
    const pauseAfterMs = pauses[i];
    const pauseKind = semanticPauseKind(pauseAfterMs, softMs, hardMs);
    groups[i].pauseAfterMs = Number.isFinite(pauseAfterMs) ? Math.round(pauseAfterMs) : hardMs;
    groups[i].softAfter = pauseKind !== "none";
    groups[i].hardAfter = i >= groups.length - 1 || pauseKind === "hard";
  }
  buildSemanticCommitRegions();
}

export function aiBatchEntry(gIdx: number) {
  const group = captionSession.sentGroups![gIdx];
  return {
    id: String(gIdx),
    cueId: String(group.startIdx),
    text: group.text,
    startMs: Math.max(0, Math.round(group.start || 0)),
    endMs: Math.max(0, Math.round(group.end || group.start || 0)),
    pauseAfterMs: Math.max(0, Math.round(Number(group.pauseAfterMs) || 0)),
    softAfter: !!group.softAfter,
    hardAfter: !!group.hardAfter
  };
}

const AI_CONTEXT_ENTRY_MAX_CHARS = 4000;

export function aiCueContextEntry(cueIdx: number, temporal: "past" | "future") {
  const cue = captionSession.cueList && captionSession.cueList[cueIdx];
  const text = String((cue && cue.text) || "").trim().slice(0, AI_CONTEXT_ENTRY_MAX_CHARS).trim();
  if (!text) return null;
  return {
    id: `c${cueIdx}`,
    text,
    temporal: temporal === "future" ? "future" as const : "past" as const
  };
}

function cueEndsOnHardPause(cueIdx: number): boolean {
  const groups = captionSession.sentGroups || [];
  const mapped = captionSession.cueToGroups && captionSession.cueToGroups[cueIdx];
  if (Array.isArray(mapped) && mapped.length) {
    const last = groups[mapped[mapped.length - 1]];
    return !!(last && last.hardAfter);
  }
  return false;
}

export function aiContextsForRange(requestStart: number, requestEnd: number) {
  const groups = captionSession.sentGroups || [];
  const startCue = Math.max(0, Number(groups[requestStart] && groups[requestStart].startIdx) || 0);
  const endCue = Math.max(startCue, Number(groups[requestEnd] && groups[requestEnd].endIdx) || startCue);
  const contextBefore = [];
  const blockedBefore = requestStart > 0 && !!(groups[requestStart - 1] && groups[requestStart - 1].hardAfter);
  if (!blockedBefore) {
    let intraCueBlocked = false;
    let intraCueBeforeText = "";
    if (requestStart > 0 && Number(groups[requestStart - 1] && groups[requestStart - 1].startIdx) === startCue) {
      const parts: string[] = [];
      for (let k = requestStart - 1; k >= 0; k--) {
        if (Number(groups[k] && groups[k].startIdx) !== startCue) break;
        if (k < requestStart - 1 && groups[k] && groups[k].hardAfter) {
          intraCueBlocked = true;
          break;
        }
        const text = String((groups[k] && groups[k].text) || "").trim();
        if (text) parts.unshift(text);
      }
      intraCueBeforeText = parts.join(" ").trim().slice(0, AI_CONTEXT_ENTRY_MAX_CHARS).trim();
    }
    const maxPriorCues = Math.max(0, AI_CONTEXT_GROUPS - (intraCueBeforeText ? 1 : 0));
    if (!intraCueBlocked && maxPriorCues > 0) {
      for (let i = startCue - 1; i >= Math.max(0, startCue - maxPriorCues); i--) {
        if (cueEndsOnHardPause(i)) break;
        const entry = aiCueContextEntry(i, "past");
        if (entry) contextBefore.unshift(entry);
      }
    }
    if (intraCueBeforeText) {
      contextBefore.push({ id: `c${startCue}p`, text: intraCueBeforeText, temporal: "past" as const });
    }
  }
  const contextAfter = [];
  const blockedAfter = !!(groups[requestEnd] && groups[requestEnd].hardAfter);
  if (!blockedAfter) {
    let intraCueBlocked = false;
    if (requestEnd + 1 < groups.length &&
        Number(groups[requestEnd + 1] && groups[requestEnd + 1].startIdx) === endCue) {
      const parts: string[] = [];
      for (let k = requestEnd + 1; k < groups.length; k++) {
        if (Number(groups[k] && groups[k].startIdx) !== endCue) break;
        const text = String((groups[k] && groups[k].text) || "").trim();
        if (text) parts.push(text);
        if (groups[k] && groups[k].hardAfter) {
          intraCueBlocked = true;
          break;
        }
      }
      const intraCueAfterText = parts.join(" ").trim().slice(0, AI_CONTEXT_ENTRY_MAX_CHARS).trim();
      if (intraCueAfterText) {
        contextAfter.push({ id: `c${endCue}n`, text: intraCueAfterText, temporal: "future" as const });
      }
    }
    const maxNextCues = Math.max(0, AI_CONTEXT_GROUPS - contextAfter.length);
    if (!intraCueBlocked && maxNextCues > 0) {
      const cueLen = captionSession.cueList ? captionSession.cueList.length : 0;
      for (let i = endCue + 1; i <= Math.min(cueLen - 1, endCue + maxNextCues); i++) {
        const entry = aiCueContextEntry(i, "future");
        if (entry) contextAfter.push(entry);
        if (cueEndsOnHardPause(i)) break;
      }
    }
  }
  return {
    contextBefore: contextBefore.slice(-AI_CONTEXT_GROUPS),
    contextAfter: contextAfter.slice(0, AI_CONTEXT_GROUPS)
  };
}

export function semanticCommitState(regionIndex: number): CommitLaneState | null {
  const regions = captionSession.semanticCommitRegions;
  const region = regions ? regions[regionIndex] : null;
  if (!region) return null;
  const stateByRegion = captionSession.semanticCommitStateByRegion;
  let state = stateByRegion ? stateByRegion.get(regionIndex) || null : null;
  if (!state && stateByRegion) {
    state = commitStateCreate(region, aiConfiguredRequestItems());
    stateByRegion.set(regionIndex, state);
    if (typeof aiSkipCommittedBlock === "function") aiSkipCommittedBlock(regionIndex, state);
  }
  return state;
}

export function reseedSemanticCommitState(
  regionIndex: number,
  targetGroup: number,
  forceReplace?: boolean
): CommitLaneState | null {
  const regions = captionSession.semanticCommitRegions;
  const region = regions ? regions[regionIndex] : null;
  const state = semanticCommitState(regionIndex);
  if (!region || !state) return state;
  const exhausted = captionSession.semanticExhaustedRegions;
  if (exhausted) exhausted.delete(regionIndex);
  const visibleErrors = captionSession.semanticVisibleErrors;
  if (visibleErrors) visibleErrors.delete(regionIndex);
  let effectiveTarget = targetGroup;
  while (effectiveTarget <= region.end && captionSession.transCache.has(groupKey(effectiveTarget))) {
    effectiveTarget++;
  }
  if (effectiveTarget > region.end) {
    commitStateComplete(state, region);
    return state;
  }
  let requestStart = Math.max(region.start, effectiveTarget - aiSeekBacktrackItems());
  for (let id = effectiveTarget - 1; id >= requestStart; id--) {
    if (captionSession.transCache.has(groupKey(id))) {
      requestStart = id + 1;
      break;
    }
  }
  let limitEnd = region.end;
  for (let id = effectiveTarget; id <= region.end; id++) {
    if (captionSession.transCache.has(groupKey(id))) {
      limitEnd = id - 1;
      break;
    }
  }
  const liveWriter = captionSession.semanticRequestMeta.get(`dsb:${regionIndex}`);
  if (!forceReplace && liveWriter && Number(liveWriter.requestStart) === requestStart &&
      Number(liveWriter.requestEnd) >= effectiveTarget && state.cursor === requestStart &&
      liveWriter.reqEpoch === captionSession.cueEpoch && isCaptionSessionCurrent(liveWriter.sessionToken)) {
    if (!liveWriter.reseedKept) {
      liveWriter.reseedKept = true;
      emitDebug("semantic-reseed-kept-live-writer", {
        regionIndex, targetGroup: effectiveTarget, requestId: liveWriter.requestId
      });
    }
    return state;
  }
  cancelAiRegionRequests(regionIndex, requestStart, forceReplace ? "stuck-writer" : "");
  if (captionSession.semanticRegionAheadCache) captionSession.semanticRegionAheadCache.add(regionIndex);
  const provenLeftBoundary = requestStart === region.start ||
    (requestStart > region.start && captionSession.transCache.has(groupKey(requestStart - 1)));
  commitStateReseed(
    state,
    requestStart,
    provenLeftBoundary ? requestStart : Math.min(effectiveTarget, requestStart + AI_SEEK_LEFT_GUARD_ITEMS),
    Math.max(effectiveTarget, limitEnd),
    aiConfiguredRequestItems()
  );
  emitDebug("semantic-commit-reseeded", {
    regionIndex,
    targetGroup: effectiveTarget,
    requestStart,
    commitFloor: state.commitFloor,
    limitEnd: state.limitEnd,
    provenLeftBoundary
  });
  return state;
}

export function canContinueAiInflight(
  regionIndex: number,
  state: CommitLaneState | null | undefined,
  targetGroup: number
): boolean {
  const request = captionSession.semanticRequestMeta.get(`dsb:${regionIndex}`) ||
    (state && typeof aiSpanningRequestFor === "function" ? aiSpanningRequestFor(regionIndex, state.cursor) : null);
  if (!request || !state || request.reqEpoch !== captionSession.cueEpoch ||
      !isCaptionSessionCurrent(request.sessionToken)) return false;
  if (aiRequestIsStaleForTarget(request, targetGroup)) return false;
  if (aiRequestIsPlaybackLagging(request, state, targetGroup)) return false;
  const commitStart = Number.isInteger(Number(state.commitFloor))
    ? Math.max(Number(state.cursor), Number(state.commitFloor))
    : Number(state.cursor);
  return targetGroup >= commitStart &&
    targetGroup <= Number(request.requestEnd) + aiUrgentTargetTailItems();
}

export function commitSemanticResponsePrefix(
  regionIndex: number,
  requestStart: number,
  requestEnd: number,
  commitFloor: number,
  limitEnd: number,
  translations: TranslationItem[],
  guardItems: number,
  minimumRunwayItems?: number | null,
  requestId?: string
): number {
  const runwayRequirement = minimumRunwayItems == null ? 0 : minimumRunwayItems;
  if (requestEnd < limitEnd && requestEnd - requestStart + 1 <= runwayRequirement) {
    emitDebug("semantic-commit-subrunway-request", {
      regionIndex, requestStart, requestEnd, limitEnd, minimumRunwayItems: runwayRequirement
    });
  }
  const plan = monotonicSemanticCommitPlan(
    translations, requestStart, requestEnd, limitEnd, guardItems, commitFloor, runwayRequirement
  );
  if (!plan.units.length) return requestStart;

  const byUnit = new Map<string, CommittedSemanticUnit>();
  for (const item of plan.translations) {
    const unitId = String(item.unitId || `semantic-${item.id}-${item.id}`);
    const unit = byUnit.get(unitId) || { unitId, members: [], translation: "", alignedChunks: null };
    unit.members.push(Number(item.id));
    if (!unit.translation) unit.translation = normalizeTranslatedText(item.translation);
    if (!unit.alignedChunks && Array.isArray(item.alignedChunks)) {
      unit.alignedChunks = item.alignedChunks.map((chunk: AlignedChunk): AlignedChunk => ({
        ids: Array.isArray(chunk && chunk.ids) ? chunk.ids.map(String) : [],
        translation: normalizeTranslatedText(chunk && chunk.translation),
        sentenceBoundaryAfter: chunk && chunk.sentenceBoundaryAfter === true
      })).filter((chunk: AlignedChunk) => chunk.ids.length && chunk.translation);
    }
    byUnit.set(unitId, unit);
  }
  const units = Array.from(byUnit.values()).sort((a, b) => a.members[0] - b.members[0]);
  const groups = captionSession.sentGroups || [];
  let expected = plan.commitStart;
  for (const unit of units) {
    unit.members.sort((a, b) => a - b);
    if (!unit.translation || unit.members[0] !== expected) return requestStart;
    const parts = unit.members.map((id) => groups[id]).filter(Boolean);
    if (parts.length !== unit.members.length) return requestStart;
    unit.source = mergeCueTexts(parts);
    for (const id of unit.members) {
      const unitCache = captionSession.semanticUnitCache;
      if (captionSession.transCache.has(groupKey(id)) || (unitCache && unitCache.has(groupKey(id)))) {
        emitDebug("semantic-commit-invariant-violation", {
          regionIndex, requestStart, requestEnd, id, unitId: unit.unitId
        });
        return requestStart;
      }
    }
    expected = unit.members[unit.members.length - 1] + 1;
  }
  if (expected - 1 !== plan.commitThrough) return requestStart;

  const unitCache = captionSession.semanticUnitCache;
  const sourceCache = captionSession.semanticSourceCache;
  const chunkCache = captionSession.semanticAlignedChunksCache;
  for (const unit of units) {
    for (const id of unit.members) {
      const key = groupKey(id);
      captionSession.transCache.set(key, unit.translation);
      if (unitCache) unitCache.set(key, unit.unitId);
      if (sourceCache) sourceCache.set(key, unit.source || "");
    }
    if (unit.alignedChunks && unit.alignedChunks.length && chunkCache) {
      chunkCache.set(unit.unitId, unit.alignedChunks);
    }
  }
  cacheAiDisplayNeighborhood(units.flatMap((unit) => unit.members), true);
  if (typeof recordAiLedgerUnits === "function") recordAiLedgerUnits(units);
  if (typeof notifyTranscriptDataChanged === "function") notifyTranscriptDataChanged();
  if (typeof maybeScheduleAutoGlossaryDistill === "function") maybeScheduleAutoGlossaryDistill();
  captionSession.semanticLayoutWidth = semanticDisplayWidth();
  emitDebug("semantic-prefix-committed", {
    ...(requestId ? { requestId: String(requestId) } : {}),
    regionIndex,
    requestStart,
    requestEnd,
    guardStart: plan.guardStart,
    commitThrough: plan.commitThrough,
    carryStart: plan.carryStart,
    units: units.map((unit) => ({ unitId: unit.unitId, members: unit.members }))
  });
  return plan.carryStart;
}

export function aiUrgentTargetTailItems(): number {
  return Math.min(aiMaxRequestItems(), AI_URGENT_TARGET_TAIL_ITEMS);
}

export function aiKeepUrgentLane(
  requestWasUrgent: boolean,
  state: CommitLaneState | null | undefined
): boolean {
  return !!requestWasUrgent && !!state &&
    state.cursor <= state.targetThrough && state.cursor <= state.limitEnd;
}

export const AI_PREFETCH_WINDOW_EXTRA_ITEMS = 64;

export function aiPrefetchWindowItems(targetTailItems: number): number {
  const tailItems = Math.max(0, Math.floor(Number(targetTailItems) || 0));
  return Math.min(
    aiMaxRequestItems(),
    tailItems + SEMANTIC_COMMIT_GUARD_ITEMS + AI_PREFETCH_WINDOW_EXTRA_ITEMS
  );
}

export function pumpAiCommitRegion(
  regionIndex: number,
  urgent: boolean,
  requestOptions?: { bypassCache?: boolean }
): void {
  if ((typeof settings === "object" && settings && settings.enabled === false) ||
      captionSession.semanticSeekSettling ||
      isSameLanguage(captionSession.cueSourceLang, settings.targetLang) ||
      (typeof aiLedgerBlocksRequests === "function" && aiLedgerBlocksRequests())) return;
  const regions = captionSession.semanticCommitRegions;
  const region = regions ? regions[regionIndex] : null;
  const state = semanticCommitState(regionIndex);
  if (!region || !state || !aiCommitPending(state)) return;
  const requestStart = state.cursor;
  const spanningRequest = typeof aiSpanningRequestFor === "function"
    ? aiSpanningRequestFor(regionIndex, requestStart) : null;
  if (spanningRequest) {
    if (urgent && !spanningRequest.urgent && typeof spanningRequest.regionIndex === "number" &&
        Number.isInteger(spanningRequest.regionIndex)) {
      promoteAiRequest(
        `dsb:${spanningRequest.regionIndex}`, "commit",
        Number(spanningRequest.requestStart), Number(spanningRequest.requestEnd)
      );
    }
    return;
  }
  const commitFloor = state.commitFloor;
  const limitEnd = state.limitEnd;
  const targetTailItems = aiUrgentTargetTailItems();
  const maxRequestItems = aiMaxRequestItems();
  const configuredItems = aiConfiguredRequestItems();
  const shrunk = !!state.deferralShrunk && !state.recoveryWindowItems &&
    Number.isFinite(Number(state.windowItems)) && Number(state.windowItems) > 0;
  const urgentItems = shrunk ? Math.min(configuredItems, Number(state.windowItems)) : configuredItems;
  const prefetchItems = shrunk
    ? Math.min(Number(state.windowItems), aiPrefetchWindowItems(targetTailItems))
    : aiPrefetchWindowItems(targetTailItems);
  const guardItems = Math.max(SEMANTIC_COMMIT_GUARD_ITEMS, SEMANTIC_MIN_COMMIT_RUNWAY_ITEMS);
  const plan = semanticCommitWindowPlan({
    state, urgent, requestStart, limitEnd,
    guardItems, minRunwayItems: SEMANTIC_MIN_COMMIT_RUNWAY_ITEMS, maxRequestItems, targetTailItems,
    urgentWindowItems: urgentItems,
    urgentRequestItems: urgentItems,
    acceleratedPrefetchItems: prefetchItems
  });
  const requestUrgent = plan.requestUrgent;
  const inflightKey = `dsb:${regionIndex}`;
  const existingRequest = captionSession.semanticRequestMeta.get(inflightKey);
  if (captionSession.transInflight.has(inflightKey)) {
    if (requestUrgent && existingRequest && !existingRequest.urgent) {
      promoteAiRequest(inflightKey, "commit", requestStart, Number(existingRequest.requestEnd));
      return;
    }
    if (requestUrgent && !existingRequest &&
        typeof preemptAiLocalConcurrencyHold === "function" &&
        preemptAiLocalConcurrencyHold(inflightKey)) {
      // Preempted a non-urgent local-concurrency wait so urgent playback starts immediately.
    } else {
      return;
    }
  }
  const targetAwareItems = plan.targetAwareItems;
  let requestEnd = plan.requestEnd;
  let spanRegions: SemanticSpanRegion[] = requestEnd >= region.end && limitEnd >= region.end &&
      typeof aiPlanRegionSpan === "function"
    ? aiPlanRegionSpan(regionIndex, requestStart, Math.max(targetAwareItems, aiConfiguredRequestItems()))
    : [];
  if (spanRegions.length) requestEnd = spanRegions[spanRegions.length - 1].end;
  const items = [];
  let currentChars = 0;
  for (let id = requestStart; id <= requestEnd; id++) {
    const entry = aiBatchEntry(id);
    const nextChars = String(entry.text || "").length;
    if (items.length && currentChars + nextChars > AI_MAX_CURRENT_CHARS) break;
    items.push(entry);
    currentChars += nextChars;
  }
  requestEnd = requestStart + items.length - 1;
  if (spanRegions.length) {
    const clampedSpans: SemanticSpanRegion[] = [];
    for (const span of spanRegions) {
      if (span.start > requestEnd) break;
      const clampedEnd = Math.min(span.end, requestEnd);
      const spanLen = clampedEnd - span.start + 1;
      if (clampedEnd < span.regionEnd && spanLen <= SEMANTIC_MIN_COMMIT_RUNWAY_ITEMS) {
        requestEnd = span.start - 1;
        items.length = Math.max(1, requestEnd - requestStart + 1);
        break;
      }
      clampedSpans.push({ ...span, end: clampedEnd });
    }
    spanRegions = clampedSpans;
  }
  const effectiveGuardItems = semanticEffectiveGuardItems(items.length, SEMANTIC_COMMIT_GUARD_ITEMS);
  const { contextBefore, contextAfter } = aiContextsForRange(requestStart, requestEnd);
  const requestId = beginAiRequest(inflightKey, "commit", requestStart, requestEnd, requestUrgent);
  if (!requestId) return;
  const reqVid = captionSession.cueVideoId;
  const reqEpoch = captionSession.cueEpoch;
  const requestSessionToken = captureCaptionSession();
  const liveRequest = captionSession.semanticRequestMeta.get(inflightKey);
  if (liveRequest && liveRequest.requestId === requestId) {
    Object.assign(liveRequest, {
      regionIndex, requestStart, requestEnd, commitFloor, limitEnd, effectiveGuardItems,
      reqVid, reqEpoch, sessionToken: requestSessionToken,
      focusGeneration: captionSession.semanticFocusGeneration,
      itemCount: items.length, targetAwareItems, maxRequestItems, spanRegions
    });
  }
  const video = getVideo();
  const activeVideoMetadata = captionSession.videoMetadata || null;
  const activeGlossary = Array.isArray(captionSession.channelGlossary) &&
    captionSession.channelGlossary.length
    ? captionSession.channelGlossary : null;
  sendRuntimeMessage({
    type: "translateBatch",
    maxConcurrency: aiMaxConcurrency(),
    commitGuardLocal: typeof aiCommitGuardLocal === "function"
      ? (spanRegions.length
        ? aiSpanCommitGuardLocal(requestStart, spanRegions, effectiveGuardItems)
        : aiCommitGuardLocal(requestStart, requestEnd, limitEnd, effectiveGuardItems))
      : -1,
    debug: !!settings.debugEnabled,
    requestId,
    videoId: captionSession.cueVideoId,
    videoTimeMs: Math.round(((video && video.currentTime) || 0) * 1000),
    targetLang: settings.targetLang,
    sourceLang: captionSession.cueSourceLang,
    coreStart: commitFloor,
    coreEnd: Math.min(plan.targetThrough, requestEnd),
    requestStart,
    requestEnd,
    bypassCache: !!(requestOptions && requestOptions.bypassCache),
    urgent: requestUrgent,
    focusGeneration: captionSession.semanticFocusGeneration,
    ...(activeVideoMetadata ? { videoMetadata: activeVideoMetadata } : {}),
    ...(activeGlossary ? { channelGlossary: activeGlossary } : {}),
    items,
    contextBefore,
    contextAfter
  }, (resp, runtimeError) => {
    const finishedRequest = finishAiRequest(inflightKey, requestId);
    if (!finishedRequest) return;
    if (!isCaptionSessionCurrent(finishedRequest.sessionToken)) {
      emitCaptionStateTransition("semantic-response", "discarded", {
        requestId, reason: "session-invalidated"
      });
      return;
    }
    handleAiBatchResult(
      finishedRequest,
      resp as BatchResponsePayload | null | undefined,
      runtimeError
    );
  });
}

export function aiRequestBatch(
  gIdx: number,
  _includePredecessor = true,
  urgent = false,
  requestOptions?: { bypassCache?: boolean }
): void {
  if (isSameLanguage(captionSession.cueSourceLang, settings.targetLang) || captionSession.semanticSeekSettling) return;
  if (typeof aiLedgerBlocksRequests === "function" && aiLedgerBlocksRequests()) return;
  if (!captionSession.sentGroups || gIdx < 0 || gIdx >= captionSession.sentGroups.length) return;
  const groupToRegion = captionSession.semanticGroupToCommitRegion;
  const regionIndex = groupToRegion ? groupToRegion[gIdx] : undefined;
  const regions = captionSession.semanticCommitRegions;
  const region = regions && regionIndex != null ? regions[regionIndex] : null;
  let state = regionIndex != null ? semanticCommitState(regionIndex) : null;
  if (!region || !state || regionIndex == null) return;
  const focusBatchIndex = captionSession.semanticGroupToBatch &&
    captionSession.semanticGroupToBatch[gIdx];
  if (urgent && Number.isInteger(focusBatchIndex)) {
    captionSession.semanticFocusedBatchIndex = focusBatchIndex;
  }
  if (urgent && captionSession.transCache.has(groupKey(gIdx)) &&
      !(requestOptions && requestOptions.bypassCache)) return;
  if (urgent) {
    const video = typeof getVideo === "function" ? getVideo() : null;
    const playbackGroup = video && typeof aiGroupAtTime === "function"
      ? aiGroupAtTime(Number(video.currentTime) * 1000) : -1;
    const playbackRegion = Number.isInteger(playbackGroup) && playbackGroup >= 0 && groupToRegion
      ? groupToRegion[playbackGroup] : regionIndex;
    cancelAiRequestsBeforeRegion(Number.isInteger(playbackRegion)
      ? Math.min(regionIndex, playbackRegion) : regionIndex);
  }
  const currentMissing = !captionSession.transCache.has(groupKey(gIdx));
  const targetTailItems = aiUrgentTargetTailItems();
  const commitRunway = Math.max(SEMANTIC_COMMIT_GUARD_ITEMS, SEMANTIC_MIN_COMMIT_RUNWAY_ITEMS);
  const urgentRequestItems = Math.max(aiConfiguredRequestItems(), targetTailItems + commitRunway);
  const maxRequestItems = aiMaxRequestItems();
  const randomAccessDistance = (urgent
    ? Math.min(maxRequestItems, urgentRequestItems) : maxRequestItems) - commitRunway;
  const shouldReseed = shouldReseedSemanticCommitState(
    currentMissing, gIdx, state, randomAccessDistance, urgent, captionSession.activeGroupIdx >= 0
  );
  const liveRequest = captionSession.semanticRequestMeta.get(`dsb:${regionIndex}`) ||
    (typeof aiSpanningRequestFor === "function" ? aiSpanningRequestFor(regionIndex, state.cursor) : null);
  const stalePrefetch = urgent && aiRequestIsStaleForTarget(liveRequest, gIdx);
  const playbackLagging = urgent && aiRequestIsPlaybackLagging(liveRequest, state, gIdx);
  if ((shouldReseed || stalePrefetch || playbackLagging) &&
      !canContinueAiInflight(regionIndex, state, gIdx)) {
    const nextState = reseedSemanticCommitState(regionIndex, gIdx, !!(stalePrefetch || playbackLagging));
    if (!nextState) return;
    state = nextState;
    if (stalePrefetch && liveRequest) emitDebug("semantic-stale-prefetch-reseed", {
      regionIndex, targetGroup: gIdx, requestEnd: liveRequest.requestEnd,
      ageMs: Math.max(0, Date.now() - Number(liveRequest.startedAt))
    });
    if (playbackLagging && liveRequest) emitDebug("semantic-playback-lag-reseed", {
      regionIndex, targetGroup: gIdx, requestEnd: liveRequest.requestEnd, cursor: state.cursor
    });
  } else if (shouldReseed) {
    emitDebug("semantic-reseed-deferred", {
      regionIndex,
      targetGroup: gIdx,
      cursor: state.cursor,
      requestId: (captionSession.semanticRequestMeta.get(`dsb:${regionIndex}`)?.requestId) || ""
    });
  }
  if (captionSession.semanticExhaustedRegions.has(regionIndex)) return;
  const batchIndex = captionSession.semanticGroupToBatch[gIdx];
  const batch = captionSession.semanticBatchWindows[batchIndex];
  const targetThrough = Math.min(state.limitEnd, batch ? batch.end : gIdx);
  commitStateRaiseDemand(state, targetThrough, urgent ? gIdx : null);
  if (urgent && Number.isInteger(batchIndex)) captionSession.semanticFocusedBatchIndex = batchIndex;
  if (!urgent && gIdx > state.cursor) return;
  if (!urgent && (captionSession.activeGroupIdx >= 0
      ? groupToRegion && groupToRegion[captionSession.activeGroupIdx] !== regionIndex
      : regionIndex !== 0)) {
    return;
  }
  pumpAiCommitRegion(regionIndex, urgent, requestOptions);
}
