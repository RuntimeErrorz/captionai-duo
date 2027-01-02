// Cue lookup, playback, seeking and prefetch coordination.
import { commitStateDropDemand } from "../shared/commit-state.ts";
import { isSameLanguage } from "../shared/core.ts";
import { shouldBridgeSemanticCueGap } from "../shared/display.ts";
import type { CueItem } from "../shared/types.ts";
import { manualTranslationSelected, manualTranslationTextAt } from "./bridge.ts";
import { armPendingTranslationIndicator } from "./cue-indicator.ts";
import { emitDebug } from "./diagnostics.ts";
import {
  aiDisplayErrorFor,
  aiTranslationErrorState,
  aiTranslationErrorText,
  ensureAiDisplayCached,
  maybeReflowSemanticDisplay
} from "./display.ts";
import { aiRequestBatch, groupKey } from "./semantic.ts";
import { advanceAiLookahead } from "./semantic-lookahead.ts";
import { aiPlaybackLookaheadFloor } from "./semantic-policy.ts";
import {
  adoptAiRequestsAfterSeek,
  adoptAiRequestsForSession,
  aiCommitRequestsWantedAfterSeek,
  captureLiveSameTrackRequests,
  revokeAiRequestKeys
} from "./semantic-requests.ts";
import { captionSession, invalidateCaptionSession } from "./session.ts";
import {
  AI_MAX_PREFETCH_BATCHES,
  AI_SEEK_SETTLE_MS,
  ensureOverlay,
  extensionContextAlive,
  getVideo,
  sendRuntimeMessage,
  setOriginal,
  setTranslation,
  settings,
  stopForInvalidatedExtensionContext
} from "./state-ui.ts";
import { aiLedgerAwaitingFirstPaint } from "./translation-ledger.ts";
import { syncTranscriptPlayback } from "./transcript-sidebar.ts";

// =========================================================================
// CUE MODE
// =========================================================================

// binary search: greatest index in a start-sorted cue list whose start <= t.
export function findCueIdxInList(list: CueItem[] | null | undefined, t: number): number {
  if (!Array.isArray(list) || !list.length) return -1;
  let lo = 0;
  let hi = list.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].start <= t) { ans = mid; lo = mid + 1; }
    else { hi = mid - 1; }
  }
  return ans;
}

export function findCueIdx(t: number): number {
  return findCueIdxInList(captionSession.cueList, t);
}

// Find the cue active at time t in a start-sorted list, tolerant of overlapping
// or zero-duration cues. Walks back over a bounded window to catch an earlier,
// longer cue still covering t before declaring a gap.
export function activeCueIdxInList(list: CueItem[] | null | undefined, t: number): number {
  const idx = findCueIdxInList(list, t);
  if (idx < 0 || !list) return -1;
  for (let i = idx; i >= 0 && idx - i <= 8; i--) {
    const end = list[i].end;
    if (end !== undefined && t < end) return i;
  }
  return -1;
}

export function activeCueIdxAt(t: number): number {
  return activeCueIdxInList(captionSession.cueList, t);
}

// YouTube can leave a short hole between two timed cues even when the semantic
// timeline has validated them as one continuous unit. Retain the preceding
// display page across that bounded open semantic boundary until the next
// member starts. A hard-sized raw-cue gap is a real display boundary even if
// the model temporarily assigns both sides to one semantic unit.
export function semanticGapCueIdxAt(t: number): number {
  if (!captionSession.cueList || !captionSession.cueToGroup) return -1;
  const previousCue = findCueIdx(t);
  const nextCue = previousCue + 1;
  if (previousCue < 0 || nextCue >= captionSession.cueList.length) return -1;
  const previous = captionSession.cueList[previousCue];
  const next = captionSession.cueList[nextCue];
  if (previous.end === undefined || t < previous.end || t >= next.start) return -1;
  const previousGroups = captionSession.cueToGroups && captionSession.cueToGroups[previousCue];
  const nextGroups = captionSession.cueToGroups && captionSession.cueToGroups[nextCue];
  const previousGroup = previousGroups && previousGroups.length
    ? previousGroups[previousGroups.length - 1] : captionSession.cueToGroup[previousCue];
  const nextGroup = nextGroups && nextGroups.length ? nextGroups[0] : captionSession.cueToGroup[nextCue];
  if (!Number.isInteger(previousGroup) || !Number.isInteger(nextGroup)) return -1;
  const previousUnit = captionSession.semanticUnitCache.get(groupKey(previousGroup));
  const nextUnit = captionSession.semanticUnitCache.get(groupKey(nextGroup));
  const previousAtom = captionSession.sentGroups && captionSession.sentGroups[previousGroup];
  const semanticBoundaryOpen = nextGroup === previousGroup + 1 &&
    !!previousAtom && previousAtom.hardAfter === false;
  return shouldBridgeSemanticCueGap(
    previous, next, t, previousUnit, nextUnit, semanticBoundaryOpen
  ) ? previousCue : -1;
}

export function startCueLoop(): void {
  stopCueLoop();
  captionSession.activeCueIdx = -1;
  captionSession.activeGroupIdx = -1;
  // Preserve live same-track requests when rebinding <video> or upgrading
  // from setInterval to requestVideoFrameCallback so they are not orphaned.
  const preservedRequests = typeof captureLiveSameTrackRequests === "function"
    ? captureLiveSameTrackRequests() : null;
  invalidateCaptionSession("cue-loop-start");
  if (typeof revokeAiRequestKeys === "function") {
    revokeAiRequestKeys((key) => typeof key === "string" && key.startsWith("dsb:"));
  }
  if (preservedRequests && preservedRequests.size && typeof adoptAiRequestsForSession === "function") {
    adoptAiRequestsForSession(preservedRequests);
  }
  ensureOverlay();
  // Clear any leftover cue text so a start during a gap does not leave a stale
  // line on screen.
  setOriginal("");
  setTranslation("", "");
  const video = getVideo();
  if (video && typeof video.requestVideoFrameCallback === "function") {
    captionSession.cueTimer = { kind: "video-frame" };
    captionSession.cueLoopVideo = video;
    const onFrame = (): void => {
      if (!captionSession.cueTimer || captionSession.cueLoopVideo !== video) return;
      cueTick();
      if (!captionSession.cueTimer || captionSession.cueLoopVideo !== video) return;
      captionSession.cueFrameId = video.requestVideoFrameCallback(onFrame);
    };
    captionSession.cueFrameId = video.requestVideoFrameCallback(onFrame);
    for (const event of ["timeupdate", "seeking", "seeked", "play", "ratechange", "loadedmetadata"]) {
      video.addEventListener(event, cueTick);
    }
  } else {
    captionSession.cueTimer = setInterval(cueTick, 120);
  }
  cueTick();                        // render the active cue NOW (no blank frame)
}

export function stopCueLoop(): void {
  clearAiSeekSettle();
  const loopVideo = captionSession.cueLoopVideo;
  if (loopVideo) {
    if (captionSession.cueFrameId != null && typeof loopVideo.cancelVideoFrameCallback === "function") {
      try { loopVideo.cancelVideoFrameCallback(captionSession.cueFrameId); } catch (_e) { /* ignore */ }
    }
    for (const event of ["timeupdate", "seeking", "seeked", "play", "ratechange", "loadedmetadata"]) {
      loopVideo.removeEventListener(event, cueTick);
    }
  } else if (captionSession.cueTimer &&
      !(typeof captionSession.cueTimer === "object" && "kind" in captionSession.cueTimer)) {
    clearInterval(captionSession.cueTimer);
  }
  captionSession.cueTimer = null;
  captionSession.cueFrameId = null;
  captionSession.cueLoopVideo = null;
  captionSession.activeCueIdx = -1;
}

export function clearAiSeekSettle(): void {
  if (captionSession.semanticSeekSettleTimer) {
    clearTimeout(captionSession.semanticSeekSettleTimer);
    captionSession.semanticSeekSettleTimer = null;
  }
  captionSession.semanticSeekSettling = false;
  captionSession.semanticPendingSeekTimeMs = 0;
}

export function aiGroupAtTime(timeMs: number): number {
  if (!captionSession.cueList || !captionSession.semanticBatchWindows.length) return -1;
  let cueIndex = activeCueIdxAt(timeMs);
  if (cueIndex < 0) cueIndex = Math.min(captionSession.cueList.length - 1, findCueIdx(timeMs) + 1);
  const group = aiGroupForCueAt(cueIndex, timeMs);
  return Number.isInteger(group) && group >= 0 ? group : -1;
}

export function focusAiAfterSeek(timeMs: number): void {
  const group = aiGroupAtTime(timeMs);
  const batchIndex = group >= 0 ? captionSession.semanticGroupToBatch[group] : -1;
  if (!Number.isInteger(batchIndex) || batchIndex < 0 ||
      batchIndex === captionSession.semanticFocusedBatchIndex) return;
  const previousBatchIndex = captionSession.semanticFocusedBatchIndex;
  // Commit writers the post-seek scheduler would send again unchanged are
  // kept instead of being cancelled and re-sent.
  const kept = aiCommitRequestsWantedAfterSeek(group);
  captionSession.semanticFocusedBatchIndex = batchIndex;
  captionSession.semanticFocusGeneration++;
  invalidateCaptionSession("seek-focus");
  revokeAiRequestKeys((key) => typeof key === "string" && key.startsWith("dsb:"));
  adoptAiRequestsAfterSeek(kept);
  for (const state of captionSession.semanticCommitStateByRegion.values()) {
    // Demand belongs to the focus that created it. The post-seek scheduler
    // rebuilds it from the new position; stale targets would otherwise make
    // the lookahead restart, urgently, the very work this seek cancelled.
    commitStateDropDemand(state);
  }
  captionSession.semanticRetryCounts.clear();
  captionSession.semanticExhaustedRegions.clear();
  if (captionSession.semanticVisibleErrors) captionSession.semanticVisibleErrors.clear();
  emitDebug("ai-focus-changed", {
    previousBatchIndex,
    batchIndex,
    focusGeneration: captionSession.semanticFocusGeneration,
    videoTimeMs: Math.round(Number(timeMs) || 0)
  });
  if (captionSession.cueVideoId) {
    sendRuntimeMessage({
      type: "cancelAiTranslation",
      videoId: captionSession.cueVideoId,
      beforeFocusGeneration: captionSession.semanticFocusGeneration,
      keepRequestIds: Array.from(kept.values(), (entry) => (entry && entry.request ? entry.request.requestId : ""))
    });
  }
}

export function scheduleAiSeekSettlement(timeMs: number, reason?: string): void {
  if (captionSession.semanticSeekSettleTimer) clearTimeout(captionSession.semanticSeekSettleTimer);
  captionSession.semanticSeekSettling = true;
  captionSession.semanticPendingSeekTimeMs = Math.max(0, Number(timeMs) || 0);
  captionSession.semanticSeekSettleTimer = setTimeout(() => {
    captionSession.semanticSeekSettleTimer = null;
    if (!captionSession.semanticSeekSettling) return;
    captionSession.semanticSeekSettling = false;
    const video = getVideo();
    const settledTimeMs = video
      ? video.currentTime * 1000 : captionSession.semanticPendingSeekTimeMs;
    captionSession.semanticPendingSeekTimeMs = 0;
    focusAiAfterSeek(settledTimeMs);
    emitDebug("ai-seek-settled", {
      reason: String(reason || "idle"),
      videoTimeMs: Math.round(Number(settledTimeMs) || 0)
    });
    cueTick({ type: "ai-seek-settled" });
  }, AI_SEEK_SETTLE_MS);
}

export function beginAiSeek(timeMs: number): void {
  scheduleAiSeekSettlement(timeMs, "seeking-idle");
}

export function finishAiSeek(timeMs: number): void {
  // YouTube can emit a rapid series of final `seeked` events while the user
  // scrubs. Treat both seeking and seeked as one trailing-edge transaction.
  scheduleAiSeekSettlement(timeMs, "seeked-stable");
}

export const HOT_PATH_PREFETCH_THROTTLE_MS = 250;

export function cueTick(event?: Event | { type?: string }): void {
  if (!extensionContextAlive()) { stopForInvalidatedExtensionContext(); return; }
  if (!settings.enabled || !captionSession.cueList) return;
  const eventType = (event && event.type) || "";
  const loopVideo = captionSession.cueLoopVideo;
  const video = !eventType && loopVideo && loopVideo.isConnected === true
    ? loopVideo : getVideo();
  if (!video) return;
  // If startCueLoop fell back to setInterval before <video> mounted, or YouTube
  // swapped the <video> element in place, rebind frame/media listeners now.
  if (captionSession.cueTimer &&
      ((!captionSession.cueLoopVideo && typeof video.requestVideoFrameCallback === "function") ||
       (captionSession.cueLoopVideo &&
        (captionSession.cueLoopVideo !== video || captionSession.cueLoopVideo.isConnected === false)))) {
    startCueLoop();
    return;
  }
  const t = video.currentTime * 1000;
  const manualTranslation = manualTranslationSelected();
  if (!manualTranslation && eventType === "seeking") beginAiSeek(t);
  else if (!manualTranslation && eventType === "seeked") finishAiSeek(t);
  const seekJustSettled = eventType === "ai-seek-settled";
  const playbackRateChanged = eventType === "ratechange";

  let idx = activeCueIdxAt(t);
  if (idx < 0 && !manualTranslation) idx = semanticGapCueIdxAt(t);

  if (idx < 0) {
    if (typeof syncTranscriptPlayback === "function") syncTranscriptPlayback(t, -1);
    // The first caption often starts after a short intro. Use that otherwise
    // idle lead time to translate the upcoming batch before it is visible.
    if (!manualTranslation) {
      const now = Date.now();
      if (seekJustSettled || playbackRateChanged || eventType ||
          now - (Number(captionSession.lastHotPrefetchAt) || 0) >= HOT_PATH_PREFETCH_THROTTLE_MS) {
        captionSession.lastHotPrefetchAt = now;
        prefetchAiAtTime(t);
      }
    }
    if (captionSession.activeCueIdx !== -1) {
      captionSession.activeCueIdx = -1;
      captionSession.activeGroupIdx = -1;              // no cue ⟹ no group (explicit invariant)
      captionSession.lastDebugCueIdx = -1;
      setOriginal("");
      if (!manualTranslation) setTranslation("", "");
    }
    if (manualTranslation) {
      const manualText = typeof manualTranslationTextAt === "function" ? manualTranslationTextAt(t) : "";
      setTranslation(manualText, "");
    }
    return;
  }

  if (manualTranslation) {
    if (idx === captionSession.activeCueIdx && captionSession.activeGroupIdx === -1) {
      setTranslation(manualTranslationTextAt(t), captionSession.cueList[idx].text);
      return;
    }
    captionSession.activeCueIdx = idx;
    captionSession.activeGroupIdx = -1;
    const cue = captionSession.cueList[idx];
    const displaySource = cue.text;
    if (idx !== captionSession.lastDebugCueIdx || eventType === "seeking") {
      captionSession.lastDebugCueIdx = idx;
      emitDebug("cue-active", {
        cueIdx: idx, groupIdx: -1, cueStartMs: cue.start, cueEndMs: cue.end,
        source: cue.text, displaySource
      });
    }
    setOriginal(displaySource);
    setTranslation(manualTranslationTextAt(t), displaySource);
    if (typeof syncTranscriptPlayback === "function") syncTranscriptPlayback(t, -1);
    return;
  }

  const timedGroupIdx = aiGroupForCueAt(idx, t);
  if (typeof syncTranscriptPlayback === "function") syncTranscriptPlayback(t, timedGroupIdx);
  if (idx === captionSession.activeCueIdx && timedGroupIdx === captionSession.activeGroupIdx) {
    maybeReflowSemanticDisplay();
    const activeGroup = captionSession.activeGroupIdx;
    if (activeGroup >= 0 && !isSameLanguage(captionSession.cueSourceLang, settings.targetLang)) {
      const missing = !captionSession.transCache.has(groupKey(activeGroup));
      if (missing) {
        if ((seekJustSettled || playbackRateChanged) &&
            !(typeof aiDisplayErrorFor === "function" && aiDisplayErrorFor(activeGroup))) {
          armPendingTranslationIndicator(activeGroup);
        }
        // Throttle repeated same-cue polls on 60 FPS frame callbacks while
        // still responding immediately to seek settlement or rate changes.
        const now = Date.now();
        if (seekJustSettled || playbackRateChanged || eventType ||
            now - (Number(captionSession.lastHotPrefetchAt) || 0) >= HOT_PATH_PREFETCH_THROTTLE_MS) {
          captionSession.lastHotPrefetchAt = now;
          prefetchFrom(idx);
        }
      } else if (seekJustSettled || playbackRateChanged) {
        // After a seek settles or playback rate changes on an already-cached
        // atom, restart lookahead for upcoming uncached atoms.
        captionSession.lastHotPrefetchAt = Date.now();
        prefetchFrom(idx);
      }
    }
    return;                             // same sentence — no re-render, no jitter
  }
  captionSession.activeCueIdx = idx;
  captionSession.activeGroupIdx = timedGroupIdx;

  const cue = captionSession.cueList[idx];
  const displaySource = sourceForDisplayedCue(idx, cue);
  if (idx !== captionSession.lastDebugCueIdx || eventType === "seeking" || seekJustSettled) {
    captionSession.lastDebugCueIdx = idx;
    emitDebug("cue-active", {
      cueIdx: idx,
      groupIdx: captionSession.activeGroupIdx,
      cueStartMs: cue.start,
      cueEndMs: cue.end,
      source: cue.text,
      displaySource
    });
  }
  const awaitingLedger = captionSession.activeGroupIdx >= 0 &&
    typeof aiLedgerAwaitingFirstPaint === "function" &&
    aiLedgerAwaitingFirstPaint() &&
    !isSameLanguage(captionSession.cueSourceLang, settings.targetLang) &&
    !captionSession.transCache.has(groupKey(captionSession.activeGroupIdx));
  if (awaitingLedger) {
    prefetchFrom(idx);
    return;
  }
  setOriginal(displaySource);
  // Warm the current semantic region before the renderer promotes it to
  // visible work; starting the urgent request first would leave an already
  // live cold prefetch unable to widen. Simulated, this order beat the
  // render-first one at every playback speed.
  prefetchFrom(idx);
  renderTranslationForCue(idx, cue, displaySource);
}

export function sourceForDisplayedCue(idx: number, cue: CueItem): string {
  if (!captionSession.cueToGroup) return cue.text;
  const group = idx === captionSession.activeCueIdx && captionSession.activeGroupIdx >= 0
    ? captionSession.activeGroupIdx : aiGroupForCueAt(idx);
  if (!Number.isInteger(group)) return cue.text;
  if (typeof ensureAiDisplayCached === "function") ensureAiDisplayCached(group);
  const display = captionSession.semanticDisplayCache.get(groupKey(group));
  if (display && display.source) return display.source;
  return captionSession.semanticSourceCache.get(groupKey(group)) || cue.text;
}

export function aiGroupForCueAt(cueIdx: number, timeMs?: number): number {
  if (!captionSession.cueToGroup || !Number.isInteger(cueIdx) || cueIdx < 0 ||
      cueIdx >= captionSession.cueToGroup.length) {
    return -1;
  }
  const groups = captionSession.cueToGroups && captionSession.cueToGroups[cueIdx];
  if (!Array.isArray(groups) || !groups.length || !captionSession.sentGroups) {
    const group = captionSession.cueToGroup[cueIdx];
    return Number.isInteger(group) ? group : -1;
  }
  const time = Number(timeMs);
  if (!Number.isFinite(time)) return groups[0];
  let selected = groups[0];
  for (const group of groups) {
    const atom = captionSession.sentGroups[group];
    if (!atom || Number(atom.start) > time) break;
    selected = group;
  }
  return selected;
}

export function renderTranslationForCue(_idx: number, cue: CueItem, displayedSource?: string): void {
  const origText = displayedSource || cue.text;

  if (isSameLanguage(captionSession.cueSourceLang, settings.targetLang)) {
    setTranslation("", origText);
    return;
  }

  if (captionSession.activeGroupIdx >= 0) {
    const gCached = captionSession.transCache.get(groupKey(captionSession.activeGroupIdx));
    if (gCached !== undefined) {
      if (typeof ensureAiDisplayCached === "function") ensureAiDisplayCached(captionSession.activeGroupIdx);
      const display = captionSession.semanticDisplayCache.get(groupKey(captionSession.activeGroupIdx));
      setTranslation((display && display.translation) || gCached, origText);
      return;
    }
    const displayError = aiDisplayErrorFor(captionSession.activeGroupIdx);
    if (displayError) {
      const errorState = typeof aiTranslationErrorState === "function"
        ? aiTranslationErrorState(displayError)
        : (displayError.retrying ? "error-retrying" : "error");
      setTranslation(aiTranslationErrorText(displayError), origText, errorState);
      return;
    }
    armPendingTranslationIndicator(captionSession.activeGroupIdx);
    return;
  }
  setTranslation("", origText);
}

export function prefetchFrom(startIdx: number): void {
  if (!settings.enabled || !captionSession.cueList) return;
  if (isSameLanguage(captionSession.cueSourceLang, settings.targetLang)) return;
  if (captionSession.cueToGroup && captionSession.sentGroups) {
    const at = Math.max(0, Math.min(startIdx, captionSession.cueToGroup.length - 1));
    const g0 = at === captionSession.activeCueIdx && captionSession.activeGroupIdx >= 0
      ? captionSession.activeGroupIdx : aiGroupForCueAt(at);
    if (g0 == null || g0 < 0) return;
    prefetchAiBatches(g0, true, true);
    return;
  }
}

export function aiPrefetchBatchCount(): number {
  const configured = Math.min(
    AI_MAX_PREFETCH_BATCHES,
    Math.max(0, Math.floor(Number(settings.aiPrefetchBatches) || 0))
  );
  const floor = typeof aiPlaybackLookaheadFloor === "function"
    ? aiPlaybackLookaheadFloor()
    : (() => {
        const video = getVideo();
        const rate = Number(video && video.playbackRate);
        return Math.round((Number.isFinite(rate) && rate > 0 ? rate : 1) + 1);
      })();
  return Math.min(AI_MAX_PREFETCH_BATCHES, Math.max(configured, floor));
}

export function prefetchAiBatches(gIdx: number, includeCurrent: boolean, currentUrgent = false): void {
  if (isSameLanguage(captionSession.cueSourceLang, settings.targetLang)) return;
  if (!captionSession.sentGroups || !captionSession.semanticBatchWindows.length) return;
  if (!Number.isInteger(gIdx) || gIdx < 0 || gIdx >= captionSession.sentGroups.length) return;
  if (includeCurrent) aiRequestBatch(gIdx, true, !!currentUrgent);
  // Commit lanes run ahead from their cursors (lookahead is never below
  // round(rate + 1) batches).
  advanceAiLookahead(gIdx);
}

export function prefetchAiAtTime(timeMs: number): void {
  if (!captionSession.cueList || !captionSession.cueList.length) return;
  let idx = activeCueIdxAt(timeMs);
  if (idx < 0) {
    // findCueIdx is the last cue that has started. Its successor is the first
    // future cue both before the track begins and inside a genuine cue gap.
    idx = Math.min(captionSession.cueList.length - 1, findCueIdx(timeMs) + 1);
  }
  const group = aiGroupForCueAt(idx, timeMs);
  if (Number.isInteger(group)) prefetchAiBatches(group, true);
}
