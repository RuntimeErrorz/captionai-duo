// Caption-session state, identity and centralized semantic invalidation.
"use strict";

function createCaptionSessionState(initialVideoId) {
  const state = {
    revision: 0,
    ledgerGeneration: 0,
    ledger: null,
    ledgerWriteChain: Promise.resolve(),
    token: null,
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
    displayMeasureCanvas: null,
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
    cueTrackId: "",
    cueTrackSignature: "",
    availableCaptionTracks: [],
    preferredCaptionTrackId: "",
    selectedCaptionTrackId: "auto",
    selectedTranslationTrackId: "ai",
    translationCueList: null,
    translationCueVideoId: "",
    translationCueTrackKind: "",
    translationCueSourceLang: "",
    translationCueTrackId: "",
    translationCueSignature: "",
    duplicateCueEvents: 0,
    pendingTimer: null,
    pendingIndicatorKey: "",
    currentVideoId: String(initialVideoId || ""),
    configNonce: 0,
    nonceFallback: 0,
    cueRecoveryTimer: null,
    captionEnableTimer: null,
    cueRecoveryAttempt: 0,
    navigationPollTimer: null,
    lastDebugCueIdx: -1,
    weEnabledCC: false
  };
  state.token = Object.freeze({
    revision: state.revision,
    reason: "boot",
    videoId: state.currentVideoId,
    focusGeneration: state.semanticFocusGeneration
  });
  return state;
}

let captionSession = createCaptionSessionState(videoIdFromLocation());

function captionSessionDiagnosticContext() {
  return {
    sessionRevision: Math.max(0, Number(captionSession.revision) || 0),
    sessionReason: String(captionSession.token && captionSession.token.reason || ""),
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

function emitCaptionStateTransition(machine, transition, data) {
  if (typeof emitDebug !== "function") return;
  emitDebug("state-transition", Object.assign({
    machine: String(machine || "caption-session"),
    transition: String(transition || "changed")
  }, data || {}));
}

function captureCaptionSession() {
  return captionSession.token;
}

function isCaptionSessionCurrent(token) {
  return !!token && token === captionSession.token;
}

// Track-scoped ledger generation: survives cue-loop startup and in-video seeks,
// and rotates only when resetCaptionSessionState clears the translation cache.
function captureLedgerGeneration() {
  return captionSession.ledgerGeneration;
}

function isLedgerGenerationCurrent(generation) {
  return Number.isInteger(generation) && generation === captionSession.ledgerGeneration;
}

// Rotate one opaque identity for every event that revokes asynchronous repaint
// authority. Serialized fields remain transport identity and diagnostics only.
function invalidateCaptionSession(reason) {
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
    previousReason: String(previousToken && previousToken.reason || ""),
    revokedInflightRequests: previousInflightRequests
  });
  return captionSession.token;
}

// All full semantic resets go through this owner. Track arrays themselves are
// intentionally left to the lifecycle that replaces or removes the track.
function resetCaptionSessionState(reason, options) {
  const opts = options || {};
  const previousVideoId = String(
    captionSession.cueVideoId || captionSession.currentVideoId || ""
  );
  captionSession.ledgerGeneration++;
  if (typeof resetAiTranslationLedger === "function") resetAiTranslationLedger();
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
  if (typeof resetSemanticCommitTimeline === "function") resetSemanticCommitTimeline();
  if (captionSession.captionEnableTimer) {
    clearTimeout(captionSession.captionEnableTimer);
    captionSession.captionEnableTimer = null;
  }
  clearAiSeekSettle();
  clearPendingTimer();
  captionSession.semanticFocusedBatchIndex = -1;
  captionSession.semanticLayoutWidth = 0;
  captionSession.activeGroupIdx = -1;
  if (captionSession.cueTimer) captionSession.activeCueIdx = -1;
  return token;
}
