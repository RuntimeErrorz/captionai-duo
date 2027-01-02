// Semantic request ownership, cancellation and retry state machine.
import { commitStateResetLookahead } from "../shared/commit-state.ts";
import { aiErrorDescriptor, aiErrorMessage, parseFiniteNumber } from "../shared/core.ts";
import {
  scheduleFirstOverdue,
  scheduleLatencyCreate,
  scheduleLatencyEstimate,
  scheduleLatencyNote,
  scheduleProgressFresh,
  scheduleWriterStuck
} from "../shared/schedule.ts";
import type {
  CommitLaneState,
  ScheduleLatencyEstimate,
  ScheduleLatencyStats,
  TranslationItem
} from "../shared/types.ts";
import { sourceForDisplayedCue } from "./cue-playback.ts";
import { emitDebug } from "./diagnostics.ts";
import { aiTranslationErrorText } from "./display.ts";
import { aiRequestBatch, groupKey, pumpAiCommitRegion, semanticCommitState } from "./semantic.ts";
import {
  advanceAiLookahead,
  AI_LOOKAHEAD_ITEMS_PER_BATCH,
  aiCommitPending,
  aiLookaheadItems
} from "./semantic-lookahead.ts";
import {
  captureCaptionSession,
  captionSession,
  emitCaptionStateTransition,
  isCaptionSessionCurrent
} from "./session.ts";
import {
  AI_COLD_RETRY_DELAYS_MS,
  AI_RATE_RETRY_LIMIT,
  AI_SEEK_BACKTRACK_ITEMS,
  getVideo,
  sendRuntimeMessage,
  setTranslation,
  settings
} from "./state-ui.ts";
import type { SemanticRequestHold, SemanticRequestMeta } from "./types.ts";

// ---- ownership: the only writer of semanticRequestMeta / transInflight ----
// semanticRequestMeta maps an inflight key to its live request owner.
// transInflight is "this key is busy": every owner key, plus keys held by a
// pending retry. A retry hold is a token: only the timer that took it can
// release it, so a stale timer can never free a key a newer owner now holds.
export function aiRequestHolds(): Map<string, SemanticRequestHold> {
  if (!(captionSession.semanticRequestHolds instanceof Map)) captionSession.semanticRequestHolds = new Map();
  return captionSession.semanticRequestHolds;
}

export function claimAiRequestOwner(inflightKey: string, request: SemanticRequestMeta): void {
  aiRequestHolds().delete(inflightKey);
  captionSession.semanticRequestMeta.set(inflightKey, request);
  captionSession.transInflight.add(inflightKey);
}

// Releases the owner of a key; with `request`, only if it is still the owner.
export function releaseAiRequestOwner(inflightKey: string, request?: SemanticRequestMeta): boolean {
  if (request && captionSession.semanticRequestMeta.get(inflightKey) !== request) return false;
  const released = captionSession.semanticRequestMeta.delete(inflightKey);
  if (!aiRequestHolds().has(inflightKey)) captionSession.transInflight.delete(inflightKey);
  return released;
}

export function holdAiRequestKey(
  inflightKey: string,
  options?: { localWait?: boolean; urgent?: boolean }
): SemanticRequestHold {
  const hold: SemanticRequestHold = Object.freeze({
    inflightKey,
    localWait: !!(options && options.localWait),
    urgent: !!(options && options.urgent)
  });
  aiRequestHolds().set(inflightKey, hold);
  captionSession.transInflight.add(inflightKey);
  return hold;
}

export function preemptAiLocalConcurrencyHold(inflightKey: string): boolean {
  const hold = aiRequestHolds().get(inflightKey);
  if (!hold || !hold.localWait || captionSession.semanticRequestMeta.has(inflightKey)) return false;
  aiRequestHolds().delete(inflightKey);
  captionSession.transInflight.delete(inflightKey);
  return true;
}

export function captureLiveSameTrackRequests(): Map<string, SemanticRequestMeta> {
  const kept = new Map<string, SemanticRequestMeta>();
  if (!(captionSession.semanticRequestMeta instanceof Map)) return kept;
  for (const [key, request] of captionSession.semanticRequestMeta.entries()) {
    if (!request || request.reqVid !== captionSession.cueVideoId ||
        request.reqEpoch !== captionSession.cueEpoch ||
        !isCaptionSessionCurrent(request.sessionToken)) continue;
    kept.set(key, request);
  }
  return kept;
}

export function adoptAiRequestsForSession(kept: Map<string, SemanticRequestMeta>): void {
  if (!(kept instanceof Map) || !kept.size) return;
  const token = captureCaptionSession();
  for (const [key, request] of kept.entries()) {
    if (!request) continue;
    request.sessionToken = token;
    request.reqEpoch = captionSession.cueEpoch;
    claimAiRequestOwner(key, request);
  }
}

export function releaseAiRequestHold(hold: SemanticRequestHold | null | undefined): boolean {
  if (!hold || aiRequestHolds().get(hold.inflightKey) !== hold) return false;
  aiRequestHolds().delete(hold.inflightKey);
  if (!captionSession.semanticRequestMeta.has(hold.inflightKey)) captionSession.transInflight.delete(hold.inflightKey);
  return true;
}

// Drops owners and holds of every key the predicate selects.
export function revokeAiRequestKeys(predicate: (key: string) => boolean): void {
  for (const key of Array.from(captionSession.transInflight)) {
    if (!predicate(key)) continue;
    captionSession.semanticRequestMeta.delete(key);
    aiRequestHolds().delete(key);
    captionSession.transInflight.delete(key);
  }
}

// Provider latency as this page measures it (request start -> first committed
// progress, committed items per second), kept across videos for one
// endpoint and model. Every "is this writer stuck / too slow" decision below
// is a predicted-time comparison in shared/schedule.ts; there are no
// per-provider, per-speed or per-item thresholds.
export function aiLatencyStats(): ScheduleLatencyStats {
  const key = `${settings.aiBaseUrl || ""}|${settings.aiModel || ""}`;
  if (!captionSession.semanticLatency || captionSession.semanticLatency.key !== key) {
    captionSession.semanticLatency = scheduleLatencyCreate(key);
  }
  return captionSession.semanticLatency;
}

export function aiLatencyEstimate(): ScheduleLatencyEstimate {
  return scheduleLatencyEstimate(aiLatencyStats());
}

// The one place a writer's committed progress is recorded. Only progress
// streamed from the provider measures its latency: a response cache hit or
// an adopted finished prefetch arrives at once and says nothing about it.
export function noteAiRequestProgress(
  request: SemanticRequestMeta,
  nextCursor: number,
  streamed?: boolean
): void {
  const now = Date.now();
  if (streamed) {
    const stats = aiLatencyStats();
    if (!(Number(request.firstProgressAt) > 0)) {
      request.firstProgressAt = now;
      request.firstProgressCursor = nextCursor;
      scheduleLatencyNote(stats, { firstMs: now - Number(request.startedAt) });
    } else {
      scheduleLatencyNote(stats, {
        id: request.requestId,
        items: nextCursor - Number(request.firstProgressCursor),
        ms: now - Number(request.firstProgressAt)
      });
    }
  }
  request.lastProgressAt = now;
  request.progressCursor = nextCursor;
}

export function aiRequestHasProgress(request: SemanticRequestMeta | null | undefined): boolean {
  if (!request) return false;
  const requestStart = Number(request.requestStart);
  const progressCursor = Number(request.progressCursor);
  if (!Number.isInteger(requestStart) || !Number.isInteger(progressCursor) ||
      progressCursor <= requestStart) return false;
  return scheduleProgressFresh({
    now: Date.now(),
    lastProgressAt: request.lastProgressAt,
    estimate: aiLatencyEstimate()
  });
}

export function aiRequestIsStaleForTarget(
  request: SemanticRequestMeta | null | undefined,
  targetGroup: number
): boolean {
  if (!request || request.urgent || aiRequestHasProgress(request)) return false;
  // Playback has passed its whole range: it keeps its slot only while its
  // first progress is still expected (the provider's usual wait).
  const target = Number(targetGroup);
  const requestEnd = Number(request.requestEnd);
  return Number.isInteger(target) && Number.isInteger(requestEnd) && target > requestEnd &&
    scheduleFirstOverdue({
      now: Date.now(),
      startedAt: request.startedAt,
      estimate: aiLatencyEstimate(),
      expectedOnly: true
    });
}

// The visible writer is replaced only when it is stuck (see shared/schedule.ts).
export function aiRequestIsPlaybackLagging(
  request: SemanticRequestMeta | null | undefined,
  state: CommitLaneState | null | undefined,
  targetGroup: number
): boolean {
  if (!request || !request.urgent || !state || typeof getVideo !== "function") return false;
  if (typeof captionSession === "object" && captionSession && captionSession.transCache &&
      typeof groupKey === "function" && captionSession.transCache.has(groupKey(targetGroup))) {
    return false;
  }
  const target = Number(targetGroup);
  if (!Number.isInteger(target) || !Number.isInteger(Number(state.cursor)) ||
      target < Number(state.cursor)) return false;
  return scheduleWriterStuck({
    now: Date.now(),
    requestStart: Number(request.requestStart),
    progressCursor: Number(request.progressCursor),
    startedAt: Math.max(Number(request.startedAt) || 0, Number(request.promotedAt) || 0),
    lastProgressAt: request.lastProgressAt,
    estimate: aiLatencyEstimate()
  });
}

export function aiSeekBacktrackItems(): number {
  const base = Math.max(0, Math.floor(Number(AI_SEEK_BACKTRACK_ITEMS) || 0));
  const video = typeof getVideo === "function" ? getVideo() : null;
  const rate = Number(video && video.playbackRate);
  // Read-only lead-in before a seek target, shrinking with playback speed.
  return Math.round(base / Math.max(1, Number.isFinite(rate) ? rate : 1));
}

export function aiLeadingUnitReachesRequestEnd(
  translationsValue: TranslationItem[] | unknown,
  requestStartValue: number,
  requestEndValue: number
): boolean {
  const translations = Array.isArray(translationsValue) ? (translationsValue as TranslationItem[]) : [];
  const requestStart = Number(requestStartValue);
  const requestEnd = Number(requestEndValue);
  if (!Number.isInteger(requestStart) || !Number.isInteger(requestEnd) || requestEnd < requestStart) {
    return false;
  }
  const first = translations.find((item) => parseFiniteNumber(item && item.id) === requestStart);
  const unitId = String((first && first.unitId) || "");
  return !!unitId && translations.some((item) =>
    parseFiniteNumber(item && item.id) === requestEnd && String((item && item.unitId) || "") === unitId
  );
}

export function aiAlignedRecoveryInput(
  translationsValue: TranslationItem[] | unknown,
  requestStartValue: number
): TranslationItem[] {
  const translations = Array.isArray(translationsValue) ? (translationsValue as TranslationItem[]) : [];
  const requestStart = Number(requestStartValue);
  if (!Number.isInteger(requestStart) || requestStart < 0) return translations;
  const visibleUnitIds = new Set(translations
    .filter((item) => {
      const id = parseFiniteNumber(item && item.id);
      return Number.isInteger(id) && id >= requestStart;
    })
    .map((item) => String((item && item.unitId) || ""))
    .filter(Boolean));
  return translations.filter((item) => {
    const id = parseFiniteNumber(item && item.id);
    if (Number.isInteger(id) && id >= requestStart) return true;
    return visibleUnitIds.has(String((item && item.unitId) || ""));
  });
}

// Keep every item inside [start, end] plus all sibling members sharing the same
// unitId so monotonicSemanticCommitPlan can detect units straddling the boundary.
export function aiUnitPreservingSlice(
  translationsValue: TranslationItem[] | unknown,
  startValue: number,
  endValue: number
): TranslationItem[] {
  const translations = Array.isArray(translationsValue) ? (translationsValue as TranslationItem[]) : [];
  const start = Number(startValue);
  const end = Number(endValue);
  if (!Number.isInteger(start) || !Number.isInteger(end) || end < start) return [];
  const touchedUnitIds = new Set<string>();
  for (const item of translations) {
    const id = parseFiniteNumber(item && item.id);
    if (Number.isInteger(id) && id >= start && id <= end) {
      const unitId = String((item && item.unitId) || "");
      if (unitId) touchedUnitIds.add(unitId);
    }
  }
  return translations.filter((item) => {
    const id = parseFiniteNumber(item && item.id);
    if (!Number.isInteger(id)) return false;
    if (id >= start && id <= end) return true;
    const unitId = String((item && item.unitId) || "");
    return !!unitId && touchedUnitIds.has(unitId);
  });
}

export function aiBatchRetryKey(start: number, end: number, videoId: string, epoch: number): string {
  return `${videoId}:${epoch}:${start}:${end}`;
}

export function notifyAiRequestPromoted(request: SemanticRequestMeta | null | undefined): void {
  if (!request || !request.requestId || typeof sendRuntimeMessage !== "function") return;
  sendRuntimeMessage({
    type: "promoteAiTranslationRequest",
    videoId: captionSession.cueVideoId,
    requestId: request.requestId
  });
}

export function promoteAiRequest(
  inflightKey: string,
  kind: string,
  start: number,
  end: number
): boolean {
  const existing = captionSession.semanticRequestMeta.get(inflightKey);
  if (!existing || existing.urgent) return false;
  existing.urgent = true;
  existing.promotedAt = Date.now();
  notifyAiRequestPromoted(existing);
  emitCaptionStateTransition("semantic-request", "promoted", {
    requestId: existing.requestId, kind, start, end
  });
  emitDebug("ai-request-promoted", {
    kind, start, end, reusedRequestId: existing.requestId
  });
  return true;
}

export function beginAiRequest(
  inflightKey: string,
  kind: string,
  start: number,
  end: number,
  urgent: boolean
): string {
  const existing = captionSession.semanticRequestMeta.get(inflightKey);
  if (existing) {
    if (urgent && !existing.urgent) promoteAiRequest(inflightKey, kind, start, end);
    return "";
  } else if (captionSession.transInflight.has(inflightKey)) {
    return "";
  }
  const requestId = `${kind}:${captionSession.semanticFocusGeneration}:${++captionSession.semanticRequestSerial}:${start}-${end}`;
  claimAiRequestOwner(inflightKey, {
    requestId,
    urgent: !!urgent,
    startedAt: Date.now(),
    lastProgressAt: 0,
    progressCursor: start,
    progressTranslations: [],
    progressRecoveryTranslations: []
  });
  emitCaptionStateTransition("semantic-request", "started", {
    requestId, kind, start, end, urgent: !!urgent
  });
  return requestId;
}

export function finishAiRequest(inflightKey: string, requestId: string): SemanticRequestMeta | null {
  const current = captionSession.semanticRequestMeta.get(inflightKey);
  if (!current || current.requestId !== requestId) {
    emitCaptionStateTransition("semantic-request", "discarded", {
      requestId: String(requestId || ""),
      reason: current ? "request-owner-changed" : "request-owner-missing"
    });
    return null;
  }
  releaseAiRequestOwner(inflightKey, current);
  emitCaptionStateTransition("semantic-request", "settled", {
    requestId,
    urgent: !!current.urgent
  });
  return current;
}

export function cancelAiRegionRequests(
  regionIndex: number,
  _preserveFromValue?: number,
  cancelReason?: string
): void {
  const wanted = Number(regionIndex);
  if (!Number.isInteger(wanted)) return;
  const inflightKey = `dsb:${wanted}`;
  const request = captionSession.semanticRequestMeta.get(inflightKey);
  if (request) {
    if (request.requestId) sendRuntimeMessage({
      type: "cancelAiTranslationRequest",
      videoId: captionSession.cueVideoId,
      requestId: request.requestId,
      ...(cancelReason ? { reason: cancelReason } : {})
    });
  }
  // Drop both any live owner and any pending retry hold for this region so
  // a freshly reseeded urgent writer is never blocked by an old backoff timer.
  revokeAiRequestKeys((key) => key === inflightKey);
  // Always prune `wanted` from any earlier spanning request when reseeding
  // this region; if it was replaced as stuck and no other unreached regions
  // remain on the spanning request, cancel the spanning request as well.
  for (const [ownerKey, ownerReq] of Array.from(captionSession.semanticRequestMeta.entries())) {
    if (!ownerReq || !Array.isArray(ownerReq.spanRegions)) continue;
    if (!ownerReq.spanRegions.some((span) => span && span.regionIndex === wanted)) continue;
    ownerReq.spanRegions = ownerReq.spanRegions.filter((span) => span && span.regionIndex !== wanted);
    if (cancelReason === "stuck-writer" && ownerReq.regionIndex !== undefined &&
        ownerReq.regionIndex < wanted && ownerReq.spanRegions.length === 0) {
      if (ownerReq.requestId) sendRuntimeMessage({
        type: "cancelAiTranslationRequest",
        videoId: captionSession.cueVideoId,
        requestId: ownerReq.requestId,
        reason: cancelReason
      });
      releaseAiRequestOwner(ownerKey, ownerReq);
    }
  }
}

export function cancelAiRequestsBeforeRegion(regionIndex: number): void {
  const wanted = Number(regionIndex);
  if (!Number.isInteger(wanted)) return;
  for (const [key, request] of Array.from(captionSession.semanticRequestMeta.entries())) {
    if (!request || typeof request.regionIndex !== "number" ||
        !Number.isInteger(request.regionIndex) || request.regionIndex >= wanted) continue;
    // Keep spanning requests that are still writing regions at or ahead of playback.
    if (Array.isArray(request.spanRegions) &&
        request.spanRegions.some((span) => Number(span && span.regionIndex) >= wanted)) {
      continue;
    }
    if (request.requestId) sendRuntimeMessage({
      type: "cancelAiTranslationRequest",
      videoId: captionSession.cueVideoId,
      requestId: request.requestId
    });
    emitCaptionStateTransition("semantic-request", "cancelled", {
      requestId: request.requestId,
      reason: "obsolete-region-priority",
      previousRegionIndex: request.regionIndex,
      regionIndex: wanted
    });
    releaseAiRequestOwner(key);
  }
  // Also revoke pending retry holds for obsolete regions so their timers
  // cannot resurrect old-region urgent work after playback has moved on.
  revokeAiRequestKeys((key) => {
    const match = /^dsb:(\d+)$/.exec(key);
    return !!(match && Number(match[1]) < wanted && !captionSession.semanticRequestMeta.has(key));
  });
}

export interface KeptSeekRequest {
  request: SemanticRequestMeta;
  coversTarget: boolean;
}

// Live commit writers the scheduler would send again right after a seek to
// `group`: the writer whose committable range covers the target, and every
// lookahead lane that runs from its region's cursor at or ahead of the target.
export function aiCommitRequestsWantedAfterSeek(group: number): Map<string, KeptSeekRequest> {
  const kept = new Map<string, KeptSeekRequest>();
  const target = Number(group);
  const groupToRegion = captionSession.semanticGroupToCommitRegion;
  const regions = captionSession.semanticCommitRegions;
  const targetRegion = groupToRegion && Number.isInteger(target) ? groupToRegion[target] : undefined;
  if (typeof targetRegion !== "number" || !Number.isInteger(targetRegion) || !regions) return kept;
  // One lookahead batch of hysteresis: playback keeps advancing after the
  // seek, so a lane just past the reach is wanted again within moments
  // (sim seed 9021: cancelled one item beyond reach, restarted 10 ms later).
  const batchItems = typeof AI_LOOKAHEAD_ITEMS_PER_BATCH === "number" ? AI_LOOKAHEAD_ITEMS_PER_BATCH : 32;
  const reach = target + (typeof aiLookaheadItems === "function" ? aiLookaheadItems() : 0) + batchItems;
  for (const [key, request] of captionSession.semanticRequestMeta.entries()) {
    if (!request || key !== `dsb:${request.regionIndex}` ||
        request.reqEpoch !== captionSession.cueEpoch ||
        !isCaptionSessionCurrent(request.sessionToken)) continue;
    const start = Number(request.requestStart);
    const state = request.regionIndex !== undefined && captionSession.semanticCommitStateByRegion
      ? captionSession.semanticCommitStateByRegion.get(request.regionIndex) : undefined;
    const commitStart = Math.max(
      start,
      Number.isInteger(Number(request.commitFloor)) ? Number(request.commitFloor) : start,
      state && Number.isInteger(Number(state.cursor)) ? Number(state.cursor) : start
    );
    const coversPrimary = request.regionIndex === targetRegion &&
      commitStart <= target && target <= Number(request.requestEnd);
    const coversSpan = Array.isArray(request.spanRegions) &&
      request.spanRegions.some((span) => {
        if (!span || span.regionIndex !== targetRegion || span.start > target || target > span.end) {
          return false;
        }
        const spanState = captionSession.semanticCommitStateByRegion &&
          captionSession.semanticCommitStateByRegion.get(span.regionIndex);
        return !spanState || spanState.cursor === span.start;
      });
    const covers = coversPrimary || coversSpan;
    const cursor = state ? Number(state.cursor) : NaN;
    const lookaheadLane = request.regionIndex !== undefined && request.regionIndex >= targetRegion &&
      Number.isInteger(cursor) && cursor >= start && cursor <= Number(request.requestEnd) &&
      cursor >= target && cursor <= reach;
    if (covers || lookaheadLane) {
      kept.set(key, { request, coversTarget: covers });
    }
  }
  return kept;
}

// Hand requests kept across a seek to the new session. Ownership moves to the
// new token; focusGeneration stays the transport identity the worker echoes.
export function adoptAiRequestsAfterSeek(
  kept: Map<string, KeptSeekRequest | SemanticRequestMeta>
): void {
  for (const [key, entry] of kept.entries()) {
    const wrapped = entry && "request" in entry ? (entry as KeptSeekRequest) : null;
    const request = wrapped ? wrapped.request : (entry as SemanticRequestMeta);
    const coversTarget = wrapped ? wrapped.coversTarget !== false : true;
    if (!request) continue;
    Object.assign(request, {
      sessionToken: captureCaptionSession(),
      reqEpoch: captionSession.cueEpoch,
      ...(coversTarget ? {} : { urgent: false })
    });
    claimAiRequestOwner(key, request);
    emitCaptionStateTransition("semantic-request", "adopted", {
      requestId: request.requestId,
      reason: "seek-target-covered",
      requestStart: request.requestStart,
      requestEnd: request.requestEnd
    });
  }
}

export function aiRequestById(
  requestId: unknown
): { inflightKey: string; request: SemanticRequestMeta } | null {
  const wanted = String(requestId || "");
  if (!wanted) return null;
  for (const [inflightKey, request] of captionSession.semanticRequestMeta.entries()) {
    if (request && request.requestId === wanted) return { inflightKey, request };
  }
  return null;
}

export function cancelAiPrefetchRequests(): void {
  for (const [inflightKey, request] of Array.from(captionSession.semanticRequestMeta.entries())) {
    if (!request || request.urgent) continue;
    sendRuntimeMessage({
      type: "cancelAiTranslationRequest",
      videoId: captionSession.cueVideoId,
      requestId: request.requestId
    });
    emitCaptionStateTransition("semantic-request", "cancelled", {
      requestId: request.requestId,
      reason: "prefetch-disabled"
    });
    releaseAiRequestOwner(inflightKey);
  }
  for (const [, hold] of Array.from(aiRequestHolds().entries())) {
    if (hold && !hold.urgent) releaseAiRequestHold(hold);
  }
  if (captionSession.semanticCommitStateByRegion instanceof Map) {
    for (const state of captionSession.semanticCommitStateByRegion.values()) {
      commitStateResetLookahead(state);
    }
  }
}

export interface RetryBatchOptions {
  rateLimited?: boolean;
  retryAfterMs?: number;
  urgent?: boolean;
  bypassCache?: boolean;
  error?: unknown;
  errorCode?: string;
  providerCode?: string;
}

export function scheduleAiBatchRetry(
  gIdx: number,
  start: number,
  end: number,
  videoId: string,
  epoch: number,
  reason: string,
  retryOptions?: RetryBatchOptions
): void {
  const key = aiBatchRetryKey(start, end, videoId, epoch);
  const attempt = captionSession.semanticRetryCounts.get(key) || 0;
  const rateLimited = !!(retryOptions && retryOptions.rateLimited);
  const errorInput = retryOptions && retryOptions.error && typeof retryOptions.error === "object"
    ? retryOptions.error : (retryOptions || { message: reason });
  const errorInfo = aiErrorDescriptor(errorInput);
  const errorMessage = aiErrorMessage(errorInput, reason);
  const maxAttempts = rateLimited ? AI_RATE_RETRY_LIMIT
    : /^(?:HTTP_\d+|AI_CONFIG_MISSING|AI_KEY_MISSING|AI_HOST_PERMISSION_MISSING|AI_OUTPUT_EXHAUSTED|AI_PROVIDER_FILTERED)$/.test(errorInfo.code)
      ? 0 : AI_COLD_RETRY_DELAYS_MS.length;
  // The worker's local concurrency cap only means "wait for a free slot";
  // nothing failed, so it must never exhaust the region's retry budget.
  const errRecord = retryOptions && retryOptions.error && typeof retryOptions.error === "object"
    ? (retryOptions.error as Record<string, unknown>) : null;
  const localWait = rateLimited && String((errRecord && errRecord.limitReason) || "") === "local-concurrency";
  if (!localWait && attempt >= maxAttempts) {
    const regionIndex = captionSession.semanticGroupToCommitRegion[gIdx];
    if (Number.isInteger(regionIndex)) {
      captionSession.semanticExhaustedRegions.set(regionIndex, {
        start, end, videoId, epoch, reason: String(reason || ""), errorMessage,
        errorCode: errorInfo.code, providerCode: errorInfo.providerCode
      });
    }
    emitCaptionStateTransition("semantic-retry", "exhausted", {
      start, end, attempts: attempt, reason: String(reason || "")
    });
    emitDebug("batch-retry-exhausted", {
      start, end, reason: String(reason || ""), errorCode: errorInfo.code
    });
    const activeCached = captionSession.activeGroupIdx >= 0 && captionSession.transCache &&
      typeof groupKey === "function" && captionSession.transCache.has(groupKey(captionSession.activeGroupIdx));
    if (!activeCached && captionSession.activeGroupIdx >= 0 &&
        captionSession.semanticGroupToCommitRegion[captionSession.activeGroupIdx] === regionIndex &&
        captionSession.activeCueIdx >= 0 && captionSession.cueList) {
      const source = sourceForDisplayedCue(
        captionSession.activeCueIdx, captionSession.cueList[captionSession.activeCueIdx]
      );
      setTranslation(
        aiTranslationErrorText(captionSession.semanticExhaustedRegions.get(regionIndex)), source, "error"
      );
    }
    return;
  }
  const requestedDelay = Number(retryOptions && retryOptions.retryAfterMs);
  const delayMs = rateLimited
    ? Math.max(500, Math.min(61000, Number.isFinite(requestedDelay) && requestedDelay > 0 ? Math.ceil(requestedDelay) : 1500))
    : AI_COLD_RETRY_DELAYS_MS[attempt];
  const regionIndex = captionSession.semanticGroupToCommitRegion[gIdx];
  if (!Number.isInteger(regionIndex)) return;
  const inflightKey = `dsb:${regionIndex}`;
  const scheduledFocusGeneration = captionSession.semanticFocusGeneration;
  const scheduledSessionToken = captureCaptionSession();
  if (!localWait) captionSession.semanticRetryCounts.set(key, attempt + 1);
  const visibleError = captionSession.semanticVisibleErrors &&
    captionSession.semanticVisibleErrors.get(regionIndex);
  if (visibleError) {
    visibleError.retryAttempt = localWait ? 0 : attempt + 1;
    visibleError.retryMaxAttempts = localWait ? 0 : maxAttempts;
  }
  const retryUrgent = !!(retryOptions && retryOptions.urgent);
  const retryHold = holdAiRequestKey(inflightKey, { localWait, urgent: retryUrgent });
  emitDebug("batch-retry", {
    start, end, attempt: attempt + 1, delayMs, rateLimited,
    reason: String(reason || "")
  });
  emitCaptionStateTransition("semantic-retry", "scheduled", {
    start, end, attempt: attempt + 1, delayMs, reason: String(reason || "")
  });
  setTimeout(() => {
    const ownedHold = releaseAiRequestHold(retryHold);
    if (!ownedHold || !isCaptionSessionCurrent(scheduledSessionToken) ||
        epoch !== captionSession.cueEpoch || videoId !== captionSession.cueVideoId) {
      captionSession.semanticRetryCounts.delete(key);
      emitCaptionStateTransition("semantic-retry", "discarded", {
        start, end, attempt: attempt + 1,
        reason: ownedHold ? "session-or-track-invalidated" : "hold-revoked"
      });
      return;
    }
    if (scheduledFocusGeneration !== captionSession.semanticFocusGeneration) {
      captionSession.semanticRetryCounts.delete(key);
      emitCaptionStateTransition("semantic-retry", "discarded", {
        start, end, attempt: attempt + 1, reason: "focus-invalidated"
      });
      return;
    }
    emitCaptionStateTransition("semantic-retry", "resumed", { start, end, attempt: attempt + 1 });
    const opts = { bypassCache: !!(retryOptions && retryOptions.bypassCache) };
    if (retryUrgent) {
      aiRequestBatch(gIdx, true, true, opts);
    } else {
      const state = typeof semanticCommitState === "function" ? semanticCommitState(regionIndex) : null;
      if (state && typeof aiCommitPending === "function" && aiCommitPending(state) &&
          typeof pumpAiCommitRegion === "function") {
        const urgentNow = typeof state.urgentTarget === "number" &&
          Number.isInteger(state.urgentTarget) && state.urgentTarget >= state.cursor;
        pumpAiCommitRegion(regionIndex, urgentNow, opts);
      } else if (typeof advanceAiLookahead === "function" && captionSession.activeGroupIdx >= 0) {
        advanceAiLookahead(captionSession.activeGroupIdx);
      }
    }
  }, delayMs);
}
