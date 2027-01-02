// Content-runtime TypeScript types (shared across content/* modules).
import type {
  AlignedChunk,
  ChannelGlossaryEntry,
  CommitLaneState,
  CommitRegion,
  CueGroup,
  CueItem,
  ScheduleLatencyStats,
  TranslationItem,
  VideoMetadata
} from "../shared/types.ts";

export interface CaptionSessionToken {
  readonly revision: number;
  readonly reason: string;
  readonly videoId: string;
  readonly focusGeneration: number;
}

export interface CaptionTrackEntry {
  id: string;
  languageCode: string;
  label: string;
  kind: "asr" | "manual";
}

export interface SemanticSpanRegion {
  regionIndex: number;
  start: number;
  end: number;
  regionEnd: number;
}

export interface SemanticRequestMeta {
  key?: string;
  requestId: string;
  kind?: string;
  startIdx?: number;
  endIdx?: number;
  urgent: boolean;
  prefetch?: boolean;
  startedAt: number;
  promotedAt?: number;
  firstProgressAt?: number;
  firstProgressCursor?: number;
  lastProgressAt: number;
  progressCursor: number;
  focusGeneration?: number;
  progressTranslations: TranslationItem[];
  progressRecoveryTranslations: TranslationItem[];
  regionIndex?: number;
  requestStart?: number;
  requestEnd?: number;
  commitFloor?: number;
  limitEnd?: number;
  effectiveGuardItems?: number;
  reqVid?: string;
  reqEpoch?: number;
  sessionToken?: CaptionSessionToken | null;
  itemCount?: number;
  targetAwareItems?: number;
  maxRequestItems?: number;
  spanRegions?: SemanticSpanRegion[];
  reseedKept?: boolean;
}

export interface SemanticRequestHold {
  readonly inflightKey: string;
  readonly localWait: boolean;
  readonly urgent: boolean;
}

export interface VisibleErrorEntry {
  errorCode: string;
  providerCode: string;
  errorMessage: string;
  start: number;
  end: number;
  retrying?: boolean;
  retryAttempt?: number;
  retryMaxAttempts?: number;
}

export interface ExhaustedRegionEntry {
  start: number;
  end: number;
  videoId: string;
  epoch: number;
  reason: string;
  errorMessage: string;
  errorCode: string;
  providerCode: string;
  retrying?: boolean;
  retryAttempt?: number;
  retryMaxAttempts?: number;
}

export interface DisplayCacheEntry {
  widthPx?: number;
  source: string;
  translation: string;
  key?: string;
  members?: number[];
  unitIds?: string[];
  pending?: boolean;
}

export type LedgerChunkRecord = [number, number, string, 0 | 1];
export type LedgerUnitRecord = [number, number, string, string, LedgerChunkRecord[] | null];

export interface TranslationLedgerState {
  key: string;
  videoId: string;
  token: number | CaptionSessionToken | null;
  groups: number;
  units: Map<number, LedgerUnitRecord>;
  dirtyUnitStarts?: Set<number>;
  cacheRevision: number;
  cacheRevisionLoaded?: boolean;
  discarded: boolean;
  loading: boolean;
  startupGrace: boolean;
  timedOut: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  loadTimer: ReturnType<typeof setTimeout> | null;
  startupTimer: ReturnType<typeof setTimeout> | null;
}

export type CaptionSessionEventKind =
  | "units-committed"
  | "track-changed"
  | "metadata-changed"
  | "settings-changed"
  | "session-reset";

export interface CaptionSessionEvent {
  kind: CaptionSessionEventKind;
  immediate?: boolean;
  detail?: Record<string, unknown>;
}

export type CaptionSessionEventListener = (event: CaptionSessionEvent) => void;

export interface CommittedSemanticUnit {
  unitId: string;
  members: number[];
  translation: string;
  source?: string;
  alignedChunks: AlignedChunk[] | null;
}

export interface ContentGroup extends CueGroup {
  startIdx: number;
  endIdx: number;
  pauseAfterMs?: number;
  softAfter?: boolean;
  hardAfter?: boolean;
}

export interface ReferenceBatchWindow {
  start: number;
  end: number;
  coreStart?: number;
  coreEnd?: number;
}

export interface CaptionSessionState {
  revision: number;
  ledgerGeneration: number;
  ledger: TranslationLedgerState | null;
  ledgerWriteChain: Promise<void>;
  token: CaptionSessionToken;
  cueList: CueItem[] | null;
  cueVideoId: string;
  cueTimer: ReturnType<typeof setInterval> | { kind: "video-frame" } | null;
  cueFrameId: number | null;
  cueLoopVideo: HTMLVideoElement | null;
  activeCueIdx: number;
  cueEpoch: number;
  transCache: Map<string, string>;
  semanticUnitCache: Map<string, string>;
  semanticSourceCache: Map<string, string>;
  semanticAlignedChunksCache: Map<string, AlignedChunk[]>;
  semanticDisplayCache: Map<string, DisplayCacheEntry>;
  semanticRequestMeta: Map<string, SemanticRequestMeta>;
  semanticRequestSerial: number;
  semanticCommitRegions: CommitRegion[];
  semanticGroupToCommitRegion: number[];
  semanticCommitStateByRegion: Map<number, CommitLaneState>;
  semanticLayoutWidth: number;
  semanticResizeObserver: ResizeObserver | null;
  semanticReflowFrame: number | null;
  semanticReflowRepaint: boolean;
  displayMeasureCanvas: HTMLCanvasElement | null;
  displayMeasureContext: CanvasRenderingContext2D | null;
  displayMeasureFont: string;
  displayMeasureWidths: Map<string, number>;
  transInflight: Set<string>;
  semanticRequestHolds: Map<string, SemanticRequestHold>;
  semanticRetryCounts: Map<string, number>;
  semanticExhaustedRegions: Map<number, ExhaustedRegionEntry>;
  semanticVisibleErrors: Map<number, VisibleErrorEntry>;
  semanticFocusGeneration: number;
  semanticFocusedBatchIndex: number;
  semanticSeekSettleTimer: ReturnType<typeof setTimeout> | null;
  semanticSeekSettling: boolean;
  semanticLatency: ScheduleLatencyStats | null;
  semanticPendingSeekTimeMs: number;
  sentGroups: ContentGroup[] | null;
  cueToGroup: number[] | null;
  cueToGroups: number[][] | null;
  semanticBatchWindows: ReferenceBatchWindow[];
  semanticGroupToBatch: number[];
  activeGroupIdx: number;
  cueTrackKind: string;
  cueSourceLang: string;
  cueTrackSignature: string;
  availableCaptionTracks: CaptionTrackEntry[];
  preferredCaptionTrackId: string;
  selectedCaptionTrackId: string;
  selectedTranslationTrackId: string;
  translationCueList: CueItem[] | null;
  duplicateCueEvents: number;
  currentVideoId: string;
  configNonce: number;
  nonceFallback: number;
  cueRecoveryTimer: ReturnType<typeof setTimeout> | null;
  cueRecoveryDeferred: boolean;
  liveStreamUnsupported: boolean;
  translateToEnd: boolean;
  captionEnableTimer: ReturnType<typeof setTimeout> | null;
  forceReloadTimers: Array<ReturnType<typeof setTimeout>>;
  forceReloadInProgress: boolean;
  cueRecoveryAttempt: number;
  lastHotPrefetchAt: number;
  semanticRegionAheadCache: Set<number>;
  navigationPollTimer: ReturnType<typeof setInterval> | null;
  lastDebugCueIdx: number;
  weEnabledCC: boolean;
  videoMetadata: VideoMetadata | null;
  channelGlossary: ChannelGlossaryEntry[];
  channelGlossaryFingerprint: string;
  glossaryLoadSerial: number;
  autoDistillTimer: ReturnType<typeof setTimeout> | null;
  autoDistilledKey: string;
}

export interface ContentDiagnosticContext {
  sessionRevision: number;
  sessionReason: string;
  cueEpoch: number;
  focusGeneration: number;
  requestSerial: number;
  inflightRequests: number;
  activeGroup: number;
  activeCue: number;
}
