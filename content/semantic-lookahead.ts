// Commit-lane lookahead: keep verified translations ahead of playback.
import {
  commitStateAdvance,
  commitStateExtendLookahead,
  semanticCommitGuardStart,
  semanticEffectiveGuardItems
} from "../shared/commit-state.ts";
import { isSameLanguage } from "../shared/core.ts";
import type { CommitLaneState, TranslationItem } from "../shared/types.ts";
import { aiPrefetchBatchCount } from "./cue-playback.ts";
import { repaintActiveAiTranslation } from "./display.ts";
import {
  commitSemanticResponsePrefix,
  groupKey,
  pumpAiCommitRegion,
  reseedSemanticCommitState,
  semanticCommitState
} from "./semantic.ts";
import { aiConfiguredRequestItems, aiMaxSpeculativeRequests } from "./semantic-policy.ts";
import { captureCaptionSession, captionSession, isCaptionSessionCurrent } from "./session.ts";
import {
  SEMANTIC_COMMIT_GUARD_ITEMS,
  SEMANTIC_MIN_COMMIT_RUNWAY_ITEMS,
  settings,
  strictFiniteNumber
} from "./state-ui.ts";
import { aiLedgerBlocksRequests, aiSkipCommittedBlock } from "./translation-ledger.ts";
import type { SemanticRequestMeta, SemanticSpanRegion } from "./types.ts";

// One prefetch "batch" in the settings UI is a scheduling distance of about
// this many lexical coordinates.
export const AI_LOOKAHEAD_ITEMS_PER_BATCH = 32;

export function aiLookaheadItems(): number {
  const batches = typeof aiPrefetchBatchCount === "function" ? aiPrefetchBatchCount() : 0;
  return Math.max(0, Math.floor(Number(batches) || 0)) * AI_LOOKAHEAD_ITEMS_PER_BATCH;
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
  const distance = aiLookaheadItems();
  if (!groups || !regions || !groupToRegion || distance <= 0 ||
      !Number.isInteger(gIdx) || gIdx < 0 || gIdx >= groups.length) return 0;
  if (isSameLanguage(captionSession.cueSourceLang, settings.targetLang) ||
      captionSession.semanticSeekSettling) return 0;
  if (typeof aiLedgerBlocksRequests === "function" && aiLedgerBlocksRequests()) return 0;
  const lookaheadEnd = Math.min(groups.length - 1, gIdx + distance);
  const maxLanes = Math.max(1, aiMaxSpeculativeRequests());
  let active = aiActiveNonUrgentRequestCount();
  let started = 0;
  for (let regionIndex = groupToRegion[gIdx];
       Number.isInteger(regionIndex) && regionIndex < regions.length; regionIndex++) {
    const region = regions[regionIndex];
    if (!region || region.start > lookaheadEnd) break;
    if (captionSession.semanticExhaustedRegions.has(regionIndex)) continue;
    const state = semanticCommitState(regionIndex);
    if (!state) continue;
    // Lookahead runs ahead of playback only. If the user sought into a cached
    // island past an earlier uncached gap in the active region, reseed past the
    // cached island so lookahead still warms the remainder of the region.
    if (state.limitEnd < gIdx) {
      if (regionIndex === groupToRegion[gIdx] &&
          !captionSession.transInflight.has(`dsb:${regionIndex}`) &&
          captionSession.transCache.has(groupKey(gIdx)) &&
          typeof reseedSemanticCommitState === "function") {
        reseedSemanticCommitState(regionIndex, gIdx, false);
        if (state.limitEnd < gIdx) continue;
      } else {
        continue;
      }
    }
    const through = Math.min(state.limitEnd, lookaheadEnd);
    commitStateExtendLookahead(state, through);
    if (!aiCommitPending(state) || captionSession.transInflight.has(`dsb:${regionIndex}`)) continue;
    if (active >= maxLanes) break;
    const before = captionSession.semanticRequestMeta.size;
    pumpAiCommitRegion(regionIndex, false);
    if (captionSession.semanticRequestMeta.size > before) {
      active++;
      started++;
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
      const translations = resp.translations.filter((item) => {
        const raw = item && item.id;
        const id = typeof strictFiniteNumber === "function" ? strictFiniteNumber(raw)
          : (typeof raw === "number" || (typeof raw === "string" && raw.trim() !== "") ? Number(raw) : NaN);
        return Number.isInteger(id) && id >= span.start && id <= span.end;
      });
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
