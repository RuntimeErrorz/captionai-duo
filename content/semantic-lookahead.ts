// Commit-lane lookahead: keep verified translations ahead of playback.
import {
  commitStateAdvance,
  commitStateExtendLookahead,
  commitStateTrimLookahead,
  semanticCommitGuardStart,
  semanticEffectiveGuardItems
} from "../shared/commit-state.ts";
import { isSameLanguage } from "../shared/core.ts";
import { scheduleLookaheadHorizon } from "../shared/schedule.ts";
import type { CommitLaneState, TranslationItem } from "../shared/types.ts";
import { repaintActiveAiTranslation } from "./display.ts";
import {
  commitSemanticResponsePrefix,
  groupKey,
  pumpAiCommitRegion,
  reseedSemanticCommitState,
  semanticCommitState
} from "./semantic.ts";
import { aiConfiguredRequestItems, aiMaxSpeculativeRequests } from "./semantic-policy.ts";
import {
  aiLatencyEstimate,
  aiRequestHolds,
  aiUnitPreservingSlice,
  releaseAiRequestHold,
  releaseAiRequestOwner
} from "./semantic-requests.ts";
import {
  captureCaptionSession,
  captionSession,
  emitCaptionStateTransition,
  isCaptionSessionCurrent
} from "./session.ts";
import {
  AI_MAX_PREFETCH_BATCHES,
  SEMANTIC_COMMIT_GUARD_ITEMS,
  SEMANTIC_MIN_COMMIT_RUNWAY_ITEMS,
  getVideo,
  sendRuntimeMessage,
  settings
} from "./state-ui.ts";
import { aiLedgerBlocksRequests, aiSkipCommittedBlock } from "./translation-ledger.ts";
import type { SemanticRequestMeta, SemanticSpanRegion } from "./types.ts";

// Hysteresis unit for seek adoption and maximum lookahead cap calculation.
export const AI_LOOKAHEAD_ITEMS_PER_BATCH = 32;

function aiLookaheadPlanFor(groupIndex?: number) {
  const groups = captionSession.sentGroups;
  const video = typeof getVideo === "function" ? getVideo() : null;
  const rate = Number(video && video.playbackRate);
  const maxBatches = typeof AI_MAX_PREFETCH_BATCHES === "number" &&
    Number.isFinite(AI_MAX_PREFETCH_BATCHES) && AI_MAX_PREFETCH_BATCHES >= 1
    ? AI_MAX_PREFETCH_BATCHES : 12;
  const resolvedIdx = typeof groupIndex === "number" && Number.isInteger(groupIndex)
    ? groupIndex
    : (Number.isInteger(captionSession.activeGroupIdx) && captionSession.activeGroupIdx >= 0
      ? captionSession.activeGroupIdx : 0);
  const estimate = typeof aiLatencyEstimate === "function" ? aiLatencyEstimate() : null;
  return scheduleLookaheadHorizon({
    groups,
    groupIndex: resolvedIdx,
    playbackRate: Number.isFinite(rate) && rate > 0 ? rate : 1,
    estimate,
    maxItems: Math.floor(maxBatches) * AI_LOOKAHEAD_ITEMS_PER_BATCH
  });
}

export function aiLookaheadEndIndex(groupIndex: number): number {
  const groups = captionSession.sentGroups;
  if (captionSession.translateToEnd && groups && groups.length) {
    return groups.length - 1;
  }
  return aiLookaheadPlanFor(groupIndex).endIndex;
}

export function aiLookaheadItems(groupIndex?: number): number {
  const groups = captionSession.sentGroups;
  if (captionSession.translateToEnd && groups && groups.length) {
    const resolvedIdx = typeof groupIndex === "number" && Number.isInteger(groupIndex)
      ? groupIndex
      : (Number.isInteger(captionSession.activeGroupIdx) && captionSession.activeGroupIdx >= 0
        ? captionSession.activeGroupIdx : 0);
    return Math.max(0, groups.length - 1 - Math.max(0, resolvedIdx));
  }
  return aiLookaheadPlanFor(groupIndex).itemCount;
}

function trimAiLookaheadToHorizon(normalEnd: number): void {
  const states = captionSession.semanticCommitStateByRegion;
  if (states instanceof Map) {
    for (const state of states.values()) {
      commitStateTrimLookahead(state, normalEnd);
    }
  }
  for (const [inflightKey, request] of Array.from(captionSession.semanticRequestMeta.entries())) {
    if (!request || request.urgent) continue;
    const reqStart = Number(request.requestStart);
    if (!Number.isFinite(reqStart) || reqStart <= normalEnd) continue;
    if (typeof sendRuntimeMessage === "function") {
      sendRuntimeMessage({
        type: "cancelAiTranslationRequest",
        videoId: captionSession.cueVideoId,
        requestId: request.requestId
      });
    }
    if (typeof emitCaptionStateTransition === "function") {
      emitCaptionStateTransition("semantic-request", "cancelled", {
        requestId: request.requestId,
        reason: "translate-to-end-off"
      });
    }
    if (typeof releaseAiRequestOwner === "function") releaseAiRequestOwner(inflightKey);
  }
  if (typeof aiRequestHolds === "function" && typeof releaseAiRequestHold === "function") {
    const regions = captionSession.semanticCommitRegions || [];
    for (const [inflightKey, hold] of Array.from(aiRequestHolds().entries())) {
      if (!hold || hold.urgent) continue;
      const match = /^dsb:(\d+)$/.exec(inflightKey);
      const rIdx = match ? Number(match[1]) : -1;
      const region = rIdx >= 0 ? regions[rIdx] : null;
      if (!region || region.start > normalEnd) releaseAiRequestHold(hold);
    }
  }
}

export function setAiTranslateToEnd(enabled: boolean): boolean {
  const next = !!enabled;
  if (!!captionSession.translateToEnd === next) return next;
  captionSession.translateToEnd = next;
  if (typeof emitCaptionStateTransition === "function") {
    emitCaptionStateTransition("semantic-lookahead", next ? "translate-to-end-on" : "translate-to-end-off", {
      activeGroup: captionSession.activeGroupIdx
    });
  }
  const groups = captionSession.sentGroups;
  const anchor = Number.isInteger(captionSession.activeGroupIdx) && captionSession.activeGroupIdx >= 0
    ? captionSession.activeGroupIdx : 0;
  if (next) {
    if (groups && groups.length && settings.enabled && !captionSession.liveStreamUnsupported) {
      advanceAiLookahead(anchor);
    }
  } else {
    const normalEnd = groups && groups.length ? aiLookaheadEndIndex(anchor) : -1;
    trimAiLookaheadToHorizon(normalEnd);
  }
  return next;
}

// How far a region's commit lane should run: the visible target, urgent
// demand, or playback lookahead when that reaches further.
export function aiCommitHorizon(state: CommitLaneState | null | undefined): number {
  if (!state) return -1;
  const lookahead = typeof state.lookaheadThrough === "number" && Number.isInteger(state.lookaheadThrough)
    ? state.lookaheadThrough : -1;
  const urgent = typeof state.urgentTarget === "number" && Number.isInteger(state.urgentTarget)
    ? state.urgentTarget : -1;
  return Math.max(Number(state.targetThrough), lookahead, urgent);
}

export function aiCommitPending(state: CommitLaneState | null | undefined): boolean {
  return !!state && state.cursor <= state.limitEnd && state.cursor <= aiCommitHorizon(state);
}

export function aiActiveNonUrgentRequestCount(): number {
  let count = 0;
  for (const request of captionSession.semanticRequestMeta.values()) {
    if (request && !request.urgent) count++;
  }
  return count;
}

// Advance commit lanes sequentially from their cursors instead of launching
// speculative windows at fixed batch starts. A cursor is always a committed
// unit boundary (or a hard-pause region start), so lookahead never leaves a
// gap that playback later has to fill urgently, never overlaps a finished
// response, and never starts a model window mid-sentence. Regions after a
// hard pause are included: each one starts its own lane at its true start.
export function advanceAiLookahead(groupIndex: number): number {
  const groups = captionSession.sentGroups;
  const regions = captionSession.semanticCommitRegions;
  const groupToRegion = captionSession.semanticGroupToCommitRegion;
  const gIdx = Math.floor(Number(groupIndex));
  if (!groups || !regions || !groupToRegion ||
      !Number.isInteger(gIdx) || gIdx < 0 || gIdx >= groups.length) return 0;
  if (isSameLanguage(captionSession.cueSourceLang, settings.targetLang) ||
      captionSession.semanticSeekSettling) return 0;
  if (typeof aiLedgerBlocksRequests === "function" && aiLedgerBlocksRequests()) return 0;
  const lookaheadEnd = aiLookaheadEndIndex(gIdx);
  if (lookaheadEnd <= gIdx && !captionSession.translateToEnd) return 0;
  const maxLanes = Math.max(1, aiMaxSpeculativeRequests());
  let active = aiActiveNonUrgentRequestCount();
  let started = 0;
  const startRegion = groupToRegion[gIdx];
  const tryAdvanceRegion = (regionIndex: number, targetEnd: number, forwardPass: boolean): boolean => {
    const region = regions[regionIndex];
    if (!region || (forwardPass && region.start > targetEnd)) return false;
    if (captionSession.semanticExhaustedRegions.has(regionIndex)) return true;
    const state = semanticCommitState(regionIndex);
    if (!state) return true;
    if (forwardPass && state.limitEnd < gIdx) {
      if (regionIndex === startRegion &&
          !captionSession.transInflight.has(`dsb:${regionIndex}`) &&
          captionSession.transCache.has(groupKey(gIdx)) &&
          typeof reseedSemanticCommitState === "function") {
        reseedSemanticCommitState(regionIndex, gIdx, false);
        if (state.limitEnd < gIdx) return true;
      } else {
        return true;
      }
    }
    const through = Math.min(state.limitEnd, targetEnd);
    commitStateExtendLookahead(state, through);
    if (!aiCommitPending(state) || captionSession.transInflight.has(`dsb:${regionIndex}`)) return true;
    if (active >= maxLanes) return false;
    const before = captionSession.semanticRequestMeta.size;
    pumpAiCommitRegion(regionIndex, false);
    if (captionSession.semanticRequestMeta.size > before) {
      active++;
      started++;
    }
    return true;
  };
  for (let regionIndex = startRegion;
       Number.isInteger(regionIndex) && regionIndex < regions.length; regionIndex++) {
    if (!tryAdvanceRegion(regionIndex, lookaheadEnd, true)) break;
  }
  if (captionSession.translateToEnd && active < maxLanes && Number.isInteger(startRegion) && startRegion > 0) {
    for (let regionIndex = 0; regionIndex < startRegion; regionIndex++) {
      const region = regions[regionIndex];
      if (!region) continue;
      if (!tryAdvanceRegion(regionIndex, region.end, false)) break;
    }
  }
  return started;
}

// Local position (within a request) where the caller's uncommitted runway
// begins, or -1 when the request reaches its region end and every unit can
// commit. The background stops streaming once a unit reaches it.
export function aiCommitGuardLocal(
  requestStart: number,
  requestEnd: number,
  limitEnd: number,
  effectiveGuardItems: number
): number {
  const guardStart = semanticCommitGuardStart(
    requestStart, requestEnd, limitEnd, effectiveGuardItems, SEMANTIC_MIN_COMMIT_RUNWAY_ITEMS
  );
  return Number.isInteger(guardStart) && guardStart > requestStart && guardStart <= requestEnd
    ? guardStart - requestStart : -1;
}

// ---- span across hard-pause regions ---------------------------------------
// Videos are often cut into short regions by 4 s pauses, and a request that
// stops at every region end pays a cold first byte per region. A window that
// reaches its region end is carried into the following regions nobody has
// started yet. Units never cross the hard boundary, so each region still
// commits only its own units, and every boundary is a free commit point.
export function aiPlanRegionSpan(
  regionIndex: number,
  requestStart: number,
  budgetValue: number
): SemanticSpanRegion[] {
  const regions = captionSession.semanticCommitRegions;
  const budget = Math.max(1, Math.floor(Number(budgetValue) || 1));
  const spans: SemanticSpanRegion[] = [];
  if (!regions) return spans;
  let requestEnd = regions[regionIndex] ? regions[regionIndex].end : requestStart - 1;
  for (let next = regionIndex + 1; next < regions.length; next++) {
    if (requestEnd - requestStart + 1 >= budget) break;
    const region = regions[next];
    const state = semanticCommitState(next);
    if (!region || !state || state.cursor !== region.start || state.limitEnd !== region.end ||
        captionSession.semanticExhaustedRegions.has(next) ||
        captionSession.transInflight.has(`dsb:${next}`) ||
        aiSpanningRequestFor(next, region.start)) break;
    const end = Math.min(region.end, requestStart + budget - 1);
    const spanItems = end - region.start + 1;
    // A truncated trailing span no longer than the uncommitted runway cannot
    // commit any unit; leave that region for its own full window instead.
    if (end < region.end && spanItems <= SEMANTIC_MIN_COMMIT_RUNWAY_ITEMS) break;
    spans.push({ regionIndex: next, start: region.start, end, regionEnd: region.end });
    requestEnd = end;
    if (end < region.end) break;
  }
  return spans;
}

// Early-stop position for a spanning request: only its last region can be
// cut short by the window, so only that region has an uncommitted runway.
export function aiSpanCommitGuardLocal(
  requestStart: number,
  spans: SemanticSpanRegion[],
  effectiveGuardItems: number
): number {
  const last = spans[spans.length - 1];
  if (!last || last.end >= last.regionEnd) return -1;
  const guardStart = semanticCommitGuardStart(
    last.start, last.end, last.regionEnd, effectiveGuardItems, SEMANTIC_MIN_COMMIT_RUNWAY_ITEMS
  );
  return Number.isInteger(guardStart) && guardStart > last.start && guardStart <= last.end
    ? guardStart - requestStart : -1;
}

// A live spanning request already writes this region from its start.
export function aiSpanningRequestFor(regionIndex: number, cursor: number): SemanticRequestMeta | null {
  for (const request of captionSession.semanticRequestMeta.values()) {
    if (request && Array.isArray(request.spanRegions) && request.spanRegions.some((span) =>
      span.regionIndex === regionIndex && span.start === cursor)) return request;
  }
  return null;
}

// Commit each spanned region's own slice directly into its commit lane and
// persistent ledger, even when the spanned region lies beyond the current
// lookahead horizon so paid-for translations are never trapped or lost on seek.
export function resumeAiSpannedRegions(request: SemanticRequestMeta | null | undefined): void {
  if (!request || !Array.isArray(request.spanRegions) || !request.spanRegions.length) return;
  const sessionToken = captureCaptionSession();
  for (const span of request.spanRegions) {
    const state = semanticCommitState(span.regionIndex);
    if (!state || !aiCommitPending(state)) continue;
    const targetRegion = span.regionIndex;
    const urgent = typeof state.urgentTarget === "number" &&
      Number.isInteger(state.urgentTarget) && state.urgentTarget >= state.cursor;
    queueMicrotask(() => {
      if (isCaptionSessionCurrent(sessionToken)) pumpAiCommitRegion(targetRegion, urgent);
    });
  }
}

export function distributeAiSpanResponse(
  request: SemanticRequestMeta | null | undefined,
  resp: { ok?: boolean; translations?: TranslationItem[] } | null | undefined
): void {
  if (!request || !Array.isArray(request.spanRegions) || !request.spanRegions.length ||
      !resp || !resp.ok || !Array.isArray(resp.translations)) return;
  const sessionToken = captureCaptionSession();
  let committedAny = false;
  for (const span of request.spanRegions) {
    const state = semanticCommitState(span.regionIndex);
    if (!state) continue;
    if (state.cursor === span.start) {
      const translations = aiUnitPreservingSlice(resp.translations, span.start, span.end);
      if (translations.length) {
        const spanItems = span.end - span.start + 1;
        const spanGuard = semanticEffectiveGuardItems(spanItems, SEMANTIC_COMMIT_GUARD_ITEMS);
        const nextCursor = commitSemanticResponsePrefix(
          span.regionIndex, span.start, span.end, state.commitFloor, span.regionEnd,
          translations, spanGuard, SEMANTIC_MIN_COMMIT_RUNWAY_ITEMS, request.requestId
        );
        if (Number.isInteger(nextCursor) && nextCursor > span.start) {
          commitStateAdvance(state, nextCursor, aiConfiguredRequestItems());
          if (typeof aiSkipCommittedBlock === "function") aiSkipCommittedBlock(span.regionIndex, state);
          captionSession.semanticExhaustedRegions.delete(span.regionIndex);
          if (captionSession.semanticVisibleErrors) {
            captionSession.semanticVisibleErrors.delete(span.regionIndex);
          }
          committedAny = true;
        }
      }
    }
    const targetRegion = span.regionIndex;
    if (aiCommitPending(state)) {
      const urgent = typeof state.urgentTarget === "number" &&
        Number.isInteger(state.urgentTarget) && state.urgentTarget >= state.cursor;
      queueMicrotask(() => {
        if (isCaptionSessionCurrent(sessionToken)) pumpAiCommitRegion(targetRegion, urgent);
      });
    }
  }
  if (committedAny && typeof repaintActiveAiTranslation === "function") {
    repaintActiveAiTranslation();
  }
}
