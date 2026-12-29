// Streaming JSONL progress commit and buffered-progress recovery.
import { semanticUnitsFromAlignedChunks } from "../shared/alignment.ts";
import {
  commitStateAdvance,
  monotonicSemanticCommitPlan,
  semanticEffectiveGuardItems
} from "../shared/commit-state.ts";
import type { CommitLaneState, TranslationItem } from "../shared/types.ts";
import { emitDebug } from "./diagnostics.ts";
import { repaintActiveAiTranslation } from "./display.ts";
import { commitSemanticResponsePrefix, semanticCommitState } from "./semantic.ts";
import { aiConfiguredRequestItems } from "./semantic-policy.ts";
import {
  aiAlignedRecoveryInput,
  aiBatchRetryKey,
  aiRequestById,
  noteAiRequestProgress
} from "./semantic-requests.ts";
import type { BatchResponsePayload } from "./semantic-results.ts";
import {
  captionSession,
  emitCaptionStateTransition,
  isCaptionSessionCurrent
} from "./session.ts";
import {
  SEMANTIC_COMMIT_GUARD_ITEMS,
  SEMANTIC_MIN_COMMIT_RUNWAY_ITEMS,
  strictFiniteNumber
} from "./state-ui.ts";
import { aiSkipCommittedBlock } from "./translation-ledger.ts";
import type { SemanticRequestMeta, SemanticSpanRegion } from "./types.ts";

// Preserve a committable streamed prefix when a response fails or disconnects
// mid-stream. Never merge buffered progress onto an authoritative ok response
// (which may have rewound a suspect provisional unit), and never promote an
// uncommittable trailing guard over a real transport/provider error.
export function aiResponseWithBufferedProgress(
  request: SemanticRequestMeta | null | undefined,
  response: BatchResponsePayload | null | undefined,
  state: CommitLaneState | null | undefined
): BatchResponsePayload | null | undefined {
  if (response && response.ok && Array.isArray(response.translations)) return response;
  const buffered = Array.isArray(request && request.progressTranslations)
    ? request!.progressTranslations : [];
  if (!buffered.length) return response;
  const cursor = state && Number.isInteger(Number(state.cursor))
    ? Number(state.cursor) : Number(request && request.requestStart);
  const fullRequestEnd = Number(request && request.requestEnd);
  const primaryEnd = Math.min(
    fullRequestEnd,
    typeof request?.limitEnd === "number" && Number.isInteger(request.limitEnd)
      ? request.limitEnd : fullRequestEnd
  );
  const limitEnd = typeof request?.limitEnd === "number" && Number.isInteger(request.limitEnd)
    ? request.limitEnd : primaryEnd;
  const byId = new Map<number, TranslationItem>();
  for (const item of buffered) {
    const id = Number(item && item.id);
    if (Number.isInteger(id) && (!Number.isInteger(fullRequestEnd) || id <= fullRequestEnd) && !byId.has(id)) {
      byId.set(id, item);
    }
  }
  if (!byId.size) return response;
  const allTranslations = Array.from(byId.values()).sort((a, b) => Number(a.id) - Number(b.id));
  const primaryCandidate = allTranslations.filter((item) =>
    !Number.isInteger(primaryEnd) || Number(item.id) <= primaryEnd
  );
  // Keep whole units reaching cursor (including members < cursor) so
  // monotonicSemanticCommitPlan can reject units that straddle cursor.
  const primaryInput = Number.isInteger(cursor)
    ? aiAlignedRecoveryInput(primaryCandidate, cursor) : primaryCandidate;
  let primaryCommittable = false;
  if (primaryInput.length && Number.isInteger(cursor) && Number.isInteger(primaryEnd) && cursor <= primaryEnd) {
    const commitFloor = state && Number.isInteger(state.commitFloor) ? state.commitFloor : cursor;
    const guard = Number(request && request.effectiveGuardItems) || 0;
    const plan = monotonicSemanticCommitPlan(
      primaryInput, cursor, primaryEnd, limitEnd, guard, commitFloor, SEMANTIC_MIN_COMMIT_RUNWAY_ITEMS
    );
    primaryCommittable = plan.units.length > 0;
  } else if (primaryInput.length && (!Number.isInteger(cursor) || cursor <= primaryEnd)) {
    primaryCommittable = true;
  }
  const hasCommittableSpan = Array.isArray(request && request.spanRegions) &&
    request!.spanRegions!.some((span) => {
      const spanState = semanticCommitState(span.regionIndex);
      if (!spanState || spanState.cursor !== span.start) return false;
      const slice = allTranslations.filter((item) => {
        const id = Number(item.id);
        return id >= span.start && id <= span.end;
      });
      if (!slice.length) return false;
      const spanGuard = semanticEffectiveGuardItems(
        span.end - span.start + 1, SEMANTIC_COMMIT_GUARD_ITEMS
      );
      const spanPlan = monotonicSemanticCommitPlan(
        slice, span.start, span.end, span.regionEnd,
        spanGuard, spanState.commitFloor, SEMANTIC_MIN_COMMIT_RUNWAY_ITEMS
      );
      return spanPlan.units.length > 0;
    });
  if (!primaryCommittable && !hasCommittableSpan) return response;
  return {
    ...(response && typeof response === "object" ? response : {}),
    ...(response && response.error !== undefined ? { error: response.error } : {}),
    ...(response && response.errorCode !== undefined ? { errorCode: response.errorCode } : {}),
    ...(response && response.providerCode !== undefined ? { providerCode: response.providerCode } : {}),
    ...(response && response.streamError !== undefined ? { streamError: response.streamError } : {}),
    ok: true,
    translations: allTranslations,
    partial: true
  };
}

export interface TranslationProgressMessage {
  requestId?: unknown;
  videoId?: unknown;
  focusGeneration?: unknown;
  translations?: unknown;
}

export function handleAiTranslationProgress(msg: TranslationProgressMessage | null | undefined): boolean {
  const found = aiRequestById(msg && msg.requestId);
  if (!found) {
    emitCaptionStateTransition("semantic-progress", "discarded", {
      requestId: String((msg && msg.requestId) || ""),
      reason: "request-owner-missing"
    });
    return false;
  }
  const request = found.request;
  if (String((msg && msg.videoId) || "") !== request.reqVid ||
      Number(msg && msg.focusGeneration) !== request.focusGeneration ||
      request.reqEpoch !== captionSession.cueEpoch || request.reqVid !== captionSession.cueVideoId ||
      !isCaptionSessionCurrent(request.sessionToken)) {
    emitCaptionStateTransition("semantic-progress", "discarded", {
      requestId: String((msg && msg.requestId) || ""),
      reason: "session-track-or-focus-invalidated"
    });
    return false;
  }
  const incoming = Array.isArray(msg && msg.translations)
    ? (msg!.translations as TranslationItem[]).filter(Boolean) : [];
  if (!incoming.length) return false;
  const parseProgressId = (raw: unknown): number => typeof strictFiniteNumber === "function"
    ? strictFiniteNumber(raw)
    : (typeof raw === "number" || (typeof raw === "string" && raw.trim() !== "") ? Number(raw) : NaN);
  const reqStart = Number(request.requestStart);
  const reqEnd = Number(request.requestEnd);
  const reqLimitEnd = typeof request.limitEnd === "number" ? request.limitEnd : reqEnd;
  const reqRegionIndex = Number(request.regionIndex);
  const reqGuardItems = Number(request.effectiveGuardItems) || 0;
  const byId = new Map<number, TranslationItem>();
  for (const item of request.progressTranslations) {
    const id = parseProgressId(item && item.id);
    if (Number.isInteger(id)) byId.set(id, item);
  }
  for (const item of incoming) {
    const id = parseProgressId(item && item.id);
    if (Number.isInteger(id) && id >= reqStart && id <= reqEnd) byId.set(id, item);
  }
  request.progressTranslations = Array.from(byId.values()).sort((a, b) => Number(a.id) - Number(b.id));
  const recoveryById = new Map<number, TranslationItem>();
  for (const item of (Array.isArray(request.progressRecoveryTranslations)
    ? request.progressRecoveryTranslations : [])) {
    const id = parseProgressId(item && item.id);
    if (Number.isInteger(id)) recoveryById.set(id, item);
  }
  for (const item of incoming) {
    const id = parseProgressId(item && item.id);
    if (Number.isInteger(id) && id >= reqStart && id <= reqEnd) recoveryById.set(id, item);
  }
  request.progressRecoveryTranslations = Array.from(recoveryById.values())
    .sort((a, b) => Number(a.id) - Number(b.id));

  const segments: Array<{
    primary: boolean;
    regionIndex: number;
    start: number;
    end: number;
    limitEnd: number;
    guardItems: number;
    span: SemanticSpanRegion | null;
  }> = [{
    primary: true,
    regionIndex: reqRegionIndex,
    start: reqStart,
    end: Math.min(reqEnd, reqLimitEnd),
    limitEnd: reqLimitEnd,
    guardItems: reqGuardItems,
    span: null
  }];
  if (Array.isArray(request.spanRegions)) {
    for (const span of request.spanRegions) {
      if (!span || span.start > span.end) continue;
      segments.push({
        primary: false,
        regionIndex: span.regionIndex,
        start: span.start,
        end: span.end,
        limitEnd: span.regionEnd,
        guardItems: semanticEffectiveGuardItems(span.end - span.start + 1, SEMANTIC_COMMIT_GUARD_ITEMS),
        span
      });
    }
  }
  let committedAny = false;
  for (const seg of segments) {
    const segState = semanticCommitState(seg.regionIndex);
    if (!segState) continue;
    const cursorInBounds = seg.primary
      ? (segState.cursor >= reqStart && segState.cursor <= reqEnd)
      : (segState.cursor === seg.start && seg.start <= seg.end);
    if (!cursorInBounds) continue;
    const previousCursor = segState.cursor;
    const pending = seg.primary
      ? aiAlignedRecoveryInput(request.progressTranslations, previousCursor)
      : request.progressTranslations.filter((item) => {
          const id = parseProgressId(item && item.id);
          return Number.isInteger(id) && id >= seg.start && id <= seg.end;
        });
    if (!pending.length) continue;
    let nextCursor = commitSemanticResponsePrefix(
      seg.regionIndex, previousCursor, seg.end, segState.commitFloor, seg.limitEnd,
      pending, seg.guardItems, SEMANTIC_MIN_COMMIT_RUNWAY_ITEMS, request.requestId
    );
    if (seg.primary && (!Number.isInteger(nextCursor) || nextCursor <= previousCursor) && request.urgent) {
      const recoveredTranslations = semanticUnitsFromAlignedChunks(
        aiAlignedRecoveryInput(request.progressRecoveryTranslations, previousCursor)
      );
      const recoveredCursor = commitSemanticResponsePrefix(
        seg.regionIndex, previousCursor, seg.end, segState.commitFloor, seg.limitEnd,
        recoveredTranslations, seg.guardItems, SEMANTIC_MIN_COMMIT_RUNWAY_ITEMS, request.requestId
      );
      if (Number.isInteger(recoveredCursor) && recoveredCursor > previousCursor) {
        nextCursor = recoveredCursor;
        emitDebug("semantic-aligned-chunk-progress-recovery", {
          regionIndex: seg.regionIndex,
          requestStart: reqStart,
          requestEnd: reqEnd,
          previousCursor,
          nextCursor
        });
      }
    }
    if (Number.isInteger(nextCursor) && nextCursor > previousCursor) {
      if (captionSession.semanticVisibleErrors) captionSession.semanticVisibleErrors.delete(seg.regionIndex);
      noteAiRequestProgress(request, nextCursor, true);
      commitStateAdvance(segState, nextCursor, aiConfiguredRequestItems());
      if (typeof aiSkipCommittedBlock === "function") aiSkipCommittedBlock(seg.regionIndex, segState);
      captionSession.semanticExhaustedRegions.delete(seg.regionIndex);
      if (seg.primary) {
        const retryEnd = Math.min(reqEnd, reqLimitEnd);
        captionSession.semanticRetryCounts.delete(aiBatchRetryKey(
          reqStart, retryEnd, String(request.reqVid || ""), Number(request.reqEpoch)
        ));
        emitDebug("semantic-jsonl-progress-committed", {
          regionIndex: seg.regionIndex,
          requestStart: reqStart,
          requestEnd: reqEnd,
          previousCursor,
          nextCursor
        });
      } else if (seg.span) {
        seg.span.start = segState.cursor;
      }
      committedAny = true;
    }
  }
  if (!committedAny) return false;
  const primaryState = semanticCommitState(reqRegionIndex);
  const trimFloor = primaryState && primaryState.cursor <= reqLimitEnd ? primaryState.cursor : (
    Array.isArray(request.spanRegions) && request.spanRegions.length
      ? request.spanRegions.reduce((min, s) => Math.min(min, s.start), reqEnd + 1)
      : reqEnd + 1
  );
  request.progressTranslations = aiAlignedRecoveryInput(request.progressTranslations, trimFloor);
  repaintActiveAiTranslation();
  return true;
}
