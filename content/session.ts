// Caption-session orchestration, diagnostics provider, and centralized semantic invalidation.
import { clearAiSeekSettle } from "./cue-playback.ts";
import { emitDebug, setContentDebugContextProvider } from "./diagnostics.ts";
import { resetSemanticCommitTimeline } from "./semantic.ts";
import { revokeAiRequestKeys } from "./semantic-requests.ts";
import {
  captionSession,
  captureCaptionSession,
  captureLedgerGeneration,
  createCaptionSessionState,
  emitCaptionSessionEvent,
  isCaptionSessionCurrent,
  isLedgerGenerationCurrent,
  onCaptionSessionEvent
} from "./session-state.ts";
import { extensionContextAlive, sendRuntimeMessage } from "./state-ui.ts";
import { resetAiTranslationLedger } from "./translation-ledger.ts";
import type { CaptionSessionToken, ContentDiagnosticContext } from "./types.ts";

export {
  captionSession,
  captureCaptionSession,
  captureLedgerGeneration,
  createCaptionSessionState,
  emitCaptionSessionEvent,
  isCaptionSessionCurrent,
  isLedgerGenerationCurrent,
  onCaptionSessionEvent
};

export function captionSessionDiagnosticContext(): ContentDiagnosticContext {
  return {
    sessionRevision: Math.max(0, Number(captionSession.revision) || 0),
    sessionReason: String((captionSession.token && captionSession.token.reason) || ""),
    cueEpoch: Math.max(0, Number(captionSession.cueEpoch) || 0),
    focusGeneration: Math.max(0, Number(captionSession.semanticFocusGeneration) || 0),
    requestSerial: Math.max(0, Number(captionSession.semanticRequestSerial) || 0),
    inflightRequests: captionSession.semanticRequestMeta.size,
    activeGroup: Number(captionSession.activeGroupIdx),
    activeCue: Number(captionSession.activeCueIdx)
  };
}

if (typeof setContentDebugContextProvider === "function") {
  setContentDebugContextProvider(captionSessionDiagnosticContext);
}

export function emitCaptionStateTransition(
  machine: string,
  transition: string,
  data?: Record<string, unknown>
): void {
  if (typeof emitDebug !== "function") return;
  emitDebug("state-transition", Object.assign({
    machine: String(machine || "caption-session"),
    transition: String(transition || "changed")
  }, data || {}));
}

export function invalidateCaptionSession(reason?: string): CaptionSessionToken {
  const previousToken = captionSession.token;
  const previousInflightRequests = captionSession.semanticRequestMeta.size;
  captionSession.revision++;
  captionSession.cueEpoch++;
  captionSession.token = Object.freeze({
    revision: captionSession.revision,
    reason: String(reason || "invalidated"),
    videoId: String(captionSession.cueVideoId || captionSession.currentVideoId || ""),
    focusGeneration: Math.max(0, Number(captionSession.semanticFocusGeneration) || 0)
  });
  emitCaptionStateTransition("caption-session", "invalidated", {
    reason: String(reason || "invalidated"),
    previousRevision: Math.max(0, Number(previousToken && previousToken.revision) || 0),
    nextRevision: captionSession.revision,
    previousReason: String((previousToken && previousToken.reason) || ""),
    revokedInflightRequests: previousInflightRequests
  });
  return captionSession.token;
}

export interface ResetCaptionSessionOptions {
  discardLedger?: boolean;
  cancelRemote?: boolean;
}

export function resetCaptionSessionState(
  reason?: string,
  options?: ResetCaptionSessionOptions
): CaptionSessionToken {
  const opts = options || {};
  const previousVideoId = String(
    captionSession.cueVideoId || captionSession.currentVideoId || ""
  );
  captionSession.ledgerGeneration++;
  if (typeof resetAiTranslationLedger === "function") {
    resetAiTranslationLedger({ discardPendingWrite: !!opts.discardLedger });
  }
  const token = invalidateCaptionSession(reason);

  if (opts.cancelRemote !== false && previousVideoId && extensionContextAlive()) {
    try { sendRuntimeMessage({ type: "cancelAiTranslation", videoId: previousVideoId }); }
    catch (_e) { /* worker unavailable */ }
  }
  captionSession.transCache.clear();
  captionSession.semanticUnitCache.clear();
  captionSession.semanticSourceCache.clear();
  captionSession.semanticAlignedChunksCache.clear();
  captionSession.semanticDisplayCache.clear();
  if (typeof revokeAiRequestKeys === "function") {
    revokeAiRequestKeys(() => true);
  } else {
    captionSession.semanticRequestMeta.clear();
    captionSession.transInflight.clear();
    if (captionSession.semanticRequestHolds) captionSession.semanticRequestHolds.clear();
  }
  captionSession.semanticRetryCounts.clear();
  captionSession.semanticExhaustedRegions.clear();
  captionSession.semanticVisibleErrors.clear();
  if (captionSession.semanticRegionAheadCache) captionSession.semanticRegionAheadCache.clear();
  captionSession.lastHotPrefetchAt = 0;
  captionSession.translateToEnd = false;
  if (typeof resetSemanticCommitTimeline === "function") resetSemanticCommitTimeline();
  if (captionSession.captionEnableTimer) {
    clearTimeout(captionSession.captionEnableTimer);
    captionSession.captionEnableTimer = null;
  }
  if (captionSession.autoDistillTimer) {
    clearTimeout(captionSession.autoDistillTimer);
    captionSession.autoDistillTimer = null;
  }
  captionSession.autoDistilledKey = "";
  if (typeof clearAiSeekSettle === "function") clearAiSeekSettle();
  if (captionSession.semanticReflowFrame != null) {
    if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(captionSession.semanticReflowFrame);
    captionSession.semanticReflowFrame = null;
  }
  captionSession.semanticReflowRepaint = false;
  captionSession.semanticFocusedBatchIndex = -1;
  captionSession.semanticLayoutWidth = 0;
  captionSession.activeGroupIdx = -1;
  if (captionSession.cueTimer) captionSession.activeCueIdx = -1;
  emitCaptionSessionEvent("session-reset", true, { reason: String(reason || "reset") });
  return token;
}
