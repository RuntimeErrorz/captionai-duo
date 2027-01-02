// Semantic translation batch results: cancellation, failure retry, and the
// commit of accepted responses into the region timeline.
import { semanticUnitsFromAlignedChunks } from "../shared/alignment.ts";
import { commitStateAdvance, commitStateNoProgress, commitStateShrinkForDeferral } from "../shared/commit-state.ts";
import { aiErrorDescriptor } from "../shared/core.ts";
import type { CommitLaneState, TranslationItem } from "../shared/types.ts";
import { emitDebug } from "./diagnostics.ts";
import {
  aiUpdateDisplayError,
  repaintActiveAiTranslation
} from "./display.ts";
import {
  aiKeepUrgentLane,
  commitSemanticResponsePrefix,
  pumpAiCommitRegion,
  semanticCommitState
} from "./semantic.ts";
import { aiResponseWithBufferedProgress } from "./semantic-progress.ts";
import {
  advanceAiLookahead,
  aiCommitPending,
  distributeAiSpanResponse,
  resumeAiSpannedRegions
} from "./semantic-lookahead.ts";
import { aiConfiguredRequestItems, aiMaxRequestItems } from "./semantic-policy.ts";
import {
  aiAlignedRecoveryInput,
  aiBatchRetryKey,
  aiLeadingUnitReachesRequestEnd,
  noteAiRequestProgress,
  scheduleAiBatchRetry
} from "./semantic-requests.ts";
import {
  captureCaptionSession,
  captionSession,
  emitCaptionStateTransition,
  isCaptionSessionCurrent
} from "./session.ts";
import { SEMANTIC_MIN_COMMIT_RUNWAY_ITEMS } from "./state-ui.ts";
import { aiSkipCommittedBlock } from "./translation-ledger.ts";
import type { SemanticRequestMeta } from "./types.ts";

export const AI_DEFERRAL_SHRINK_ITEMS = 96;
export const AI_NO_PROGRESS_EXPAND_STEP = 32;

export interface BatchResultContext {
  request: SemanticRequestMeta;
  state: CommitLaneState;
  regionIndex: number;
  requestId: string;
  requestStart: number;
  requestEnd: number;
  reqVid: string;
  reqEpoch: number;
  urgent: boolean;
}

export interface BatchResponsePayload {
  ok?: boolean;
  cancelled?: boolean;
  partial?: boolean;
  translations?: TranslationItem[];
  deferredIds?: string[];
  error?: string;
  errorCode?: string;
  providerCode?: string;
  streamError?: string;
  needsKey?: boolean;
  timeout?: boolean;
  netfail?: boolean;
  rateLimited?: boolean;
  retryAfterMs?: number;
  limitReason?: string;
  httpDiagnostics?: Record<string, unknown>;
}

export function aiBatchCancelled(
  runtimeError: unknown,
  resp: BatchResponsePayload | null | undefined
): boolean {
  const errObj = runtimeError && typeof runtimeError === "object"
    ? (runtimeError as Record<string, unknown>) : null;
  return !!(errObj && (errObj.cancelled || aiErrorDescriptor(runtimeError).code === "AI_CANCELLED")) ||
    !!(resp && resp.cancelled) || aiErrorDescriptor(resp).code === "AI_CANCELLED";
}

// After a lane settles, keep lookahead moving: continue this region or start
// the next one, measured from the playback position.
export function continueAiLookahead(fromGroup: number): void {
  const active = captionSession.activeGroupIdx;
  const anchor = Number.isInteger(active) && active >= 0 ? active : fromGroup;
  const token = captureCaptionSession();
  queueMicrotask(() => {
    if (isCaptionSessionCurrent(token)) advanceAiLookahead(anchor);
  });
}

export function queueAiCommitPump(ctx: BatchResultContext): void {
  const token = captureCaptionSession();
  queueMicrotask(() => {
    if (isCaptionSessionCurrent(token)) {
      pumpAiCommitRegion(ctx.regionIndex, aiKeepUrgentLane(ctx.urgent, ctx.state));
      if (captionSession.semanticVisibleErrors &&
          captionSession.semanticVisibleErrors.has(ctx.regionIndex) &&
          typeof repaintActiveAiTranslation === "function") {
        repaintActiveAiTranslation();
      }
    }
  });
}

export function handleAiBatchCancelled(ctx: BatchResultContext): void {
  const { state, regionIndex, requestStart } = ctx;
  emitCaptionStateTransition("semantic-response", "cancelled", {
    requestId: ctx.requestId, requestStart, requestEnd: ctx.requestEnd
  });
  repaintActiveAiTranslation();
  if (aiKeepUrgentLane(true, state)) {
    const token = captureCaptionSession();
    queueMicrotask(() => {
      if (isCaptionSessionCurrent(token)) {
        pumpAiCommitRegion(regionIndex, aiKeepUrgentLane(ctx.urgent, state));
      }
    });
  }
}

// A failed commit request either continues from progress streamed before
// the failure or retries its whole range. Rate-limited failures still honor
// backoff even after partial streaming progress.
export function continueOrRetryAiCommit(
  ctx: BatchResultContext,
  scheduleRetry: () => boolean,
  rateLimited?: boolean
): void {
  if (ctx.state.cursor > ctx.requestStart && !rateLimited) {
    repaintActiveAiTranslation();
    if (aiCommitPending(ctx.state)) queueAiCommitPump(ctx);
    return;
  }
  if (scheduleRetry()) repaintActiveAiTranslation();
}

export function handleAiBatchRuntimeError(
  ctx: BatchResultContext,
  runtimeError: { message?: string } | unknown
): void {
  const msg = runtimeError && typeof runtimeError === "object" && "message" in runtimeError
    ? String((runtimeError as { message?: unknown }).message || "runtime unavailable")
    : "runtime unavailable";
  continueOrRetryAiCommit(ctx, () => {
    scheduleAiBatchRetry(
      ctx.requestStart, ctx.requestStart, ctx.requestEnd, ctx.reqVid, ctx.reqEpoch,
      msg, { urgent: ctx.urgent, error: runtimeError }
    );
    return true;
  });
}

export function handleAiBatchRejected(
  ctx: BatchResultContext,
  resp: BatchResponsePayload | null | undefined
): void {
  const { regionIndex, requestStart, requestEnd } = ctx;
  const error = (resp && resp.error) || "empty background response";
  emitDebug("batch-rejected", {
    regionIndex,
    requestStart,
    requestEnd,
    error,
    errorCode: (resp && resp.errorCode) || "",
    providerCode: (resp && resp.providerCode) || "",
    needsKey: !!(resp && resp.needsKey),
    timeout: !!(resp && resp.timeout),
    rateLimited: !!(resp && resp.rateLimited),
    retryAfterMs: Number(resp && resp.retryAfterMs) || 0,
    limitReason: String((resp && resp.limitReason) || "")
  });
  emitCaptionStateTransition("semantic-response", "rejected", {
    requestId: ctx.requestId,
    reason: String(error || "rejected"),
    retryable: !!(!resp || resp.netfail || resp.timeout || resp.rateLimited)
  });
  continueOrRetryAiCommit(ctx, () => {
    if (!aiCommitPending(ctx.state) || ctx.state.cursor > requestEnd) {
      continueAiLookahead(ctx.state.cursor);
      return true;
    }
    const retryStart = ctx.state.cursor > requestStart ? ctx.state.cursor : requestStart;
    scheduleAiBatchRetry(retryStart, retryStart, requestEnd, ctx.reqVid, ctx.reqEpoch, error, {
      rateLimited: !!(resp && resp.rateLimited),
      retryAfterMs: Number(resp && resp.retryAfterMs) || 0,
      urgent: ctx.urgent,
      error: resp
    });
    return true;
  }, !!(resp && resp.rateLimited));
}

// Commit the immutable prefix of an accepted response; fall back to aligned
// chunk recovery when the semantic units alone cannot advance the cursor.
export function commitAcceptedAiResponse(
  ctx: BatchResultContext,
  resp: BatchResponsePayload,
  finalStart: number,
  finalTranslations: TranslationItem[],
  canRecoverAlignedChunks: boolean
): number | null {
  const { request, state, regionIndex, requestStart, requestEnd } = ctx;
  const limitEnd = typeof request.limitEnd === "number" ? request.limitEnd : requestEnd;
  const guardItems = typeof request.effectiveGuardItems === "number" ? request.effectiveGuardItems : 0;
  let nextCursor = commitSemanticResponsePrefix(
    regionIndex, finalStart, requestEnd, state.commitFloor, limitEnd,
    finalTranslations, guardItems, SEMANTIC_MIN_COMMIT_RUNWAY_ITEMS,
    ctx.requestId
  );
  if (!Number.isInteger(nextCursor)) return null;
  if (nextCursor === finalStart && canRecoverAlignedChunks) {
    const recoveredTranslations = semanticUnitsFromAlignedChunks(
      aiAlignedRecoveryInput(resp.translations, finalStart)
    );
    const recoveredCursor = commitSemanticResponsePrefix(
      regionIndex, finalStart, requestEnd, state.commitFloor, limitEnd,
      recoveredTranslations, guardItems, SEMANTIC_MIN_COMMIT_RUNWAY_ITEMS,
      ctx.requestId
    );
    if (Number.isInteger(recoveredCursor) && recoveredCursor > finalStart) {
      nextCursor = recoveredCursor;
      emitDebug("semantic-aligned-chunk-recovery", {
        regionIndex, requestStart, requestEnd, previousCursor: finalStart, nextCursor
      });
    }
  }
  return nextCursor;
}

export function advanceAiCommitCursor(
  ctx: BatchResultContext,
  resp: BatchResponsePayload,
  nextCursor: number
): void {
  const { request, state } = ctx;
  noteAiRequestProgress(request, nextCursor);
  const deferredIds: string[] = Array.isArray(resp.deferredIds) ? resp.deferredIds : [];
  const hadDeferrals = deferredIds.length > 0;
  commitStateAdvance(
    state,
    nextCursor,
    hadDeferrals ? Math.min(aiConfiguredRequestItems(), AI_DEFERRAL_SHRINK_ITEMS) : aiConfiguredRequestItems(),
    hadDeferrals
  );
  if (typeof aiSkipCommittedBlock === "function") aiSkipCommittedBlock(ctx.regionIndex, state);
}

export function clearAiRegionRetryState(ctx: BatchResultContext): void {
  captionSession.semanticRetryCounts.delete(aiBatchRetryKey(
    ctx.requestStart, ctx.requestEnd, ctx.reqVid, ctx.reqEpoch
  ));
  captionSession.semanticExhaustedRegions.delete(ctx.regionIndex);
}

export function handleAiBatchAccepted(ctx: BatchResultContext, resp: BatchResponsePayload): void {
  const { request, state, regionIndex, requestStart, requestEnd } = ctx;
  const translations = Array.isArray(resp.translations) ? resp.translations : [];
  emitDebug("ai-batch-response", {
    regionIndex,
    requestStart,
    requestEnd,
    itemCount: Number(request.itemCount) || 0,
    urgent: ctx.urgent,
    modelDeferredIds: Array.isArray(resp.deferredIds) ? resp.deferredIds : [],
    errorCode: resp.errorCode || "",
    providerCode: resp.providerCode || "",
    httpDiagnostics: resp.httpDiagnostics || { attempts: [] }
  });
  emitCaptionStateTransition("semantic-response", "accepted", {
    requestId: ctx.requestId, translationCount: translations.length, partial: !!resp.partial
  });
  const finalStart = state.cursor;
  const finalTranslations = aiAlignedRecoveryInput(translations, finalStart);
  const maxRequestItems = Number(request.maxRequestItems) || aiMaxRequestItems();
  const requestItems = Number(request.itemCount) || Number(request.targetAwareItems) || 0;
  const limitEnd = typeof request.limitEnd === "number" ? request.limitEnd : requestEnd;
  const canExpand = requestEnd < limitEnd && requestItems < maxRequestItems;
  const nextCursor = commitAcceptedAiResponse(
    ctx, resp, finalStart, finalTranslations, ctx.urgent || !canExpand
  );
  if (nextCursor == null) return;
  if (nextCursor > finalStart) advanceAiCommitCursor(ctx, resp, nextCursor);
  else if (state.cursor > requestStart) {
    const deferredIds: string[] = Array.isArray(resp.deferredIds) ? resp.deferredIds : [];
    if (deferredIds.length > 0) {
      commitStateShrinkForDeferral(state,
        Math.min(aiConfiguredRequestItems(), AI_DEFERRAL_SHRINK_ITEMS));
    }
    if (typeof aiSkipCommittedBlock === "function") aiSkipCommittedBlock(regionIndex, state);
  }

  const madeProgress = state.cursor > requestStart;
  const noProgressRange = `${finalStart}:${requestEnd}`;
  const repeatedNoProgress = !madeProgress && state.noProgressRange === noProgressRange;
  if (!madeProgress) commitStateNoProgress(state, noProgressRange);
  if (madeProgress) {
    clearAiRegionRetryState(ctx);
  } else if (canExpand && !repeatedNoProgress) {
    clearAiRegionRetryState(ctx);
    const leadingUnitReachesEnd = aiLeadingUnitReachesRequestEnd(
      finalTranslations, finalStart, requestEnd
    );
    commitStateNoProgress(
      state,
      null,
      leadingUnitReachesEnd ? maxRequestItems : Math.min(maxRequestItems, requestItems + AI_NO_PROGRESS_EXPAND_STEP)
    );
    emitDebug("semantic-commit-window-expanded", {
      regionIndex,
      cursor: state.cursor,
      windowItems: state.windowItems,
      reason: leadingUnitReachesEnd ? "leading-unit-reaches-window-end" : "adaptive-no-progress"
    });
  } else {
    scheduleAiBatchRetry(
      requestStart, requestStart, requestEnd, ctx.reqVid, ctx.reqEpoch,
      "no immutable semantic prefix", {
        urgent: ctx.urgent,
        bypassCache: true,
        error: (resp && resp.error) || "",
        errorCode: (resp && resp.errorCode) || "AI_NO_PROGRESS",
        providerCode: resp && resp.providerCode
      }
    );
    repaintActiveAiTranslation();
    return;
  }
  repaintActiveAiTranslation();
  if (aiCommitPending(state)) queueAiCommitPump(ctx);
  else continueAiLookahead(state.cursor);
}

export function handleAiBatchResult(
  request: SemanticRequestMeta | null | undefined,
  resp: BatchResponsePayload | null | undefined,
  runtimeError?: unknown
): void {
  if (!request || typeof request.regionIndex !== "number" || !Number.isInteger(request.regionIndex)) return;
  const regionIndex = request.regionIndex;
  const requestId = String(request.requestId || "");
  const state = semanticCommitState(regionIndex);
  if (!state || !isCaptionSessionCurrent(request.sessionToken)) return;
  const ctx: BatchResultContext = {
    request,
    state,
    regionIndex,
    requestId,
    requestStart: Number(request.requestStart),
    // A request spanning later regions commits only inside its own region;
    // the rest is handed to those regions below.
    requestEnd: Math.min(
      Number(request.requestEnd),
      typeof request.limitEnd === "number" && Number.isInteger(request.limitEnd)
        ? request.limitEnd : Number(request.requestEnd)
    ),
    reqVid: String(request.reqVid || ""),
    reqEpoch: Number(request.reqEpoch),
    urgent: !!request.urgent
  };
  const originalRuntimeError = runtimeError;
  let effectiveResp = resp;
  let effectiveRuntimeError = runtimeError;
  const bufferedResponse = aiResponseWithBufferedProgress(request, effectiveResp, state);
  if (bufferedResponse && bufferedResponse !== effectiveResp) {
    effectiveResp = bufferedResponse;
    effectiveRuntimeError = null;
  }
  if (typeof aiUpdateDisplayError === "function") {
    aiUpdateDisplayError(
      regionIndex,
      request,
      originalRuntimeError,
      effectiveResp as Record<string, unknown> | null | undefined
    );
  }
  if (aiBatchCancelled(effectiveRuntimeError, effectiveResp)) {
    handleAiBatchCancelled(ctx);
    if (typeof resumeAiSpannedRegions === "function") resumeAiSpannedRegions(request);
    return;
  }
  if (effectiveRuntimeError) {
    handleAiBatchRuntimeError(ctx, effectiveRuntimeError);
    if (typeof resumeAiSpannedRegions === "function") resumeAiSpannedRegions(request);
    return;
  }
  if (ctx.reqEpoch !== captionSession.cueEpoch || ctx.reqVid !== captionSession.cueVideoId) return;
  if (!effectiveResp || !effectiveResp.ok || !Array.isArray(effectiveResp.translations)) {
    handleAiBatchRejected(ctx, effectiveResp);
    const errCode = aiErrorDescriptor(effectiveResp).code;
    const suppressSpanResume = !!(effectiveResp && effectiveResp.rateLimited) ||
      /^(?:AI_KEY_MISSING|AI_CONFIG_MISSING|AI_HOST_PERMISSION_MISSING|HTTP_401|HTTP_403)$/.test(errCode);
    if (!suppressSpanResume && typeof resumeAiSpannedRegions === "function") {
      resumeAiSpannedRegions(request);
    }
    return;
  }
  if (typeof distributeAiSpanResponse === "function") distributeAiSpanResponse(request, effectiveResp);
  handleAiBatchAccepted(ctx, effectiveResp);
}
