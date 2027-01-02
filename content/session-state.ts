// Zero-upward-dependency leaf module owning captionSession state, token/generation
// identity helpers, groupKey, and a lightweight typed session event bus.

import { videoIdFromUrl } from "../shared/youtube-url.ts";
import type {
  CaptionSessionEvent,
  CaptionSessionEventKind,
  CaptionSessionEventListener,
  CaptionSessionState,
  CaptionSessionToken
} from "./types.ts";

function initialLocationVideoId(): string {
  try {
    return typeof location === "object" && location ? videoIdFromUrl(location.href) : "";
  } catch (_e) {
    return "";
  }
}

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
    translateToEnd: false,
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
    channelGlossaryFingerprint: "",
    glossaryLoadSerial: 0,
    autoDistillTimer: null,
    autoDistilledKey: ""
  };
  return state;
}

export const captionSession: CaptionSessionState = createCaptionSessionState(
  initialLocationVideoId()
);

export function captureCaptionSession(): CaptionSessionToken {
  return captionSession.token;
}

export function isCaptionSessionCurrent(token: unknown): boolean {
  return !!token && token === captionSession.token;
}

export function captureLedgerGeneration(): number {
  return captionSession.ledgerGeneration;
}

export function isLedgerGenerationCurrent(generation: unknown): boolean {
  return typeof generation === "number" && Number.isInteger(generation) &&
    generation === captionSession.ledgerGeneration;
}

const sessionListeners = new Set<CaptionSessionEventListener>();

export function onCaptionSessionEvent(listener: CaptionSessionEventListener): () => void {
  if (typeof listener !== "function") return () => {};
  sessionListeners.add(listener);
  return () => { sessionListeners.delete(listener); };
}

export function emitCaptionSessionEvent(
  kind: CaptionSessionEventKind,
  immediate = false,
  detail?: Record<string, unknown>
): void {
  if (!sessionListeners.size) return;
  const event: CaptionSessionEvent = { kind, immediate, detail };
  for (const listener of Array.from(sessionListeners)) {
    try { listener(event); } catch (_e) { /* listener errors must not break pipeline */ }
  }
}
