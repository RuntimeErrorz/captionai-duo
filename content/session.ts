// Caption-session state, identity and centralized semantic invalidation.
import { clearAiSeekSettle } from "./cue-playback.ts";
import { emitDebug, setContentDebugContextProvider } from "./diagnostics.ts";
import { resetSemanticCommitTimeline } from "./semantic.ts";
import { revokeAiRequestKeys } from "./semantic-requests.ts";
import { extensionContextAlive, sendRuntimeMessage, videoIdFromLocation } from "./state-ui.ts";
import { resetAiTranslationLedger } from "./translation-ledger.ts";
import type {
  CaptionSessionState,
  CaptionSessionToken,
  ContentDiagnosticContext
} from "./types.ts";

export function createCaptionSessionState(initialVideoId?: string): CaptionSessionState {
  const state: CaptionSessionState = {
    revision: 0,
    ledgerGeneration: 0,
    ledger: null,
    ledgerWriteChain: Promise.resolve(),
    token: Object.freeze({
      revision: 0,
      reason: "boot",
      videoId: String(initialVideoId || ""),
      focusGeneration: 0
    }),
    cueList: null,
    cueVideoId: "",
    cueTimer: null,
    cueFrameId: null,
    cueLoopVideo: null,
    activeCueIdx: -1,
    cueEpoch: 0,
    transCache: new Map(),
    semanticUnitCache: new Map(),
    semanticSourceCache: new Map(),
    semanticAlignedChunksCache: new Map(),
    semanticDisplayCache: new Map(),
    semanticRequestMeta: new Map(),
    semanticRequestSerial: 0,
    semanticCommitRegions: [],
    semanticGroupToCommitRegion: [],
    semanticCommitStateByRegion: new Map(),
    semanticLayoutWidth: 0,
    semanticResizeObserver: null,
    semanticReflowFrame: null,
    semanticReflowRepaint: false,
    displayMeasureCanvas: null,
    displayMeasureContext: null,
    displayMeasureFont: "",
    displayMeasureWidths: new Map(),
    transInflight: new Set(),
    semanticRequestHolds: new Map(),
    semanticRetryCounts: new Map(),
    semanticExhaustedRegions: new Map(),
    semanticVisibleErrors: new Map(),
    semanticFocusGeneration: 0,
    semanticFocusedBatchIndex: -1,
    semanticSeekSettleTimer: null,
    semanticSeekSettling: false,
    // Measured provider latency (aiLatencyStats); outlives video resets.
    semanticLatency: null,
    semanticPendingSeekTimeMs: 0,
    sentGroups: null,
    cueToGroup: null,
    cueToGroups: null,
    semanticBatchWindows: [],
    semanticGroupToBatch: [],
    activeGroupIdx: -1,
    cueTrackKind: "",
    cueSourceLang: "",
    cueTrackSignature: "",
    availableCaptionTracks: [],
    preferredCaptionTrackId: "",
    selectedCaptionTrackId: "auto",
    selectedTranslationTrackId: "ai",
    translationCueList: null,
    duplicateCueEvents: 0,
    currentVideoId: String(initialVideoId || ""),
    configNonce: 0,
    nonceFallback: 0,
    cueRecoveryTimer: null,
    cueRecoveryDeferred: false,
    liveStreamUnsupported: false,
    captionEnableTimer: null,
    forceReloadTimers: [],
    forceReloadInProgress: false,
    cueRecoveryAttempt: 0,
    lastHotPrefetchAt: 0,
    semanticRegionAheadCache: new Set(),
    navigationPollTimer: null,
    lastDebugCueIdx: -1,
    weEnabledCC: false,
    videoMetadata: null,
    channelGlossary: [],
    channelGlossaryFingerprint: ""
  };
  return state;
}

export const captionSession: CaptionSessionState = createCaptionSessionState(
  typeof videoIdFromLocation === "function" ? videoIdFromLocation() : ""
);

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

export function captureCaptionSession(): CaptionSessionToken {
  return captionSession.token;
}

export function isCaptionSessionCurrent(token: unknown): boolean {
  return !!token && token === captionSession.token;
}

// Track-scoped ledger generation: survives cue-loop startup and in-video seeks,
// and rotates only when resetCaptionSessionState clears the translation cache.
export function captureLedgerGeneration(): number {
  return captionSession.ledgerGeneration;
}

export function isLedgerGenerationCurrent(generation: unknown): boolean {
  return typeof generation === "number" && Number.isInteger(generation) &&
    generation === captionSession.ledgerGeneration;
}

// Rotate one opaque identity for every event that revokes asynchronous repaint
// authority. Serialized fields remain transport identity and diagnostics only.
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

// All full semantic resets go through this owner. Track arrays themselves are
// intentionally left to the lifecycle that replaces or removes the track.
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
  if (typeof resetSemanticCommitTimeline === "function") resetSemanticCommitTimeline();
  if (captionSession.captionEnableTimer) {
    clearTimeout(captionSession.captionEnableTimer);
    captionSession.captionEnableTimer = null;
  }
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
  return token;
}
