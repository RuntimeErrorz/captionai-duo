// Shared domain types for CaptionAI Duo across extension worlds.

export interface CuePart {
  text: string;
  offsetMs: number;
  durationMs?: number;
}

export interface CueItem {
  start: number;
  end?: number;
  dur?: number;
  lastOff?: number;
  text: string;
  parts?: CuePart[];
  sourceCueIndex?: number;
  sourceCuePart?: number;
  sourceCueParts?: number;
  timed?: boolean;
  pauseAfterMs?: number;
  softAfter?: boolean;
  hardAfter?: boolean;
  startMs?: number;
  endMs?: number;
}

export interface CueGroup {
  startIdx: number;
  endIdx: number;
  text: string;
  start: number;
  end?: number;
  lastOff?: number;
  dur?: number;
  pauseAfterMs?: number;
  softAfter?: boolean;
  hardAfter?: boolean;
}

export interface PromptCueItem {
  id: string | number;
  text: string;
  startMs?: number;
  endMs?: number;
  pauseAfterMs?: number;
  softAfter?: boolean;
  hardAfter?: boolean;
}

export interface PromptContextEntry {
  id?: string | number;
  text: string;
}

export interface AlignedChunk {
  ids: string[];
  translation: string;
  sentenceBoundaryAfter?: boolean;
  cues?: CueItem[];
  source?: string;
}

export interface TranslationItem {
  id: string;
  translation: string;
  unitId: string;
  alignedChunks?: AlignedChunk[];
  sentenceStart?: number;
  sentenceBoundaryAfter?: boolean;
}

export type TranslationListResult = TranslationItem[] & {
  deferredIds?: string[];
  streamPartial?: boolean;
  streamError?: string;
  recoverableJsonlError?: string;
};

export interface CommitRegion {
  start: number;
  end: number;
}

export interface CommitLaneState {
  cursor: number;
  commitFloor: number;
  limitEnd: number;
  targetThrough: number;
  urgentTarget: number;
  lookaheadThrough: number;
  windowItems: number;
  recoveryWindowItems: boolean;
  noProgressRange: string;
  deferralShrunk?: boolean;
}

export interface ScheduleLatencyRate {
  id: string;
  value: number;
}

export interface ScheduleLatencyStats {
  key: string;
  firstMs: number[];
  rates: ScheduleLatencyRate[];
}

export interface ScheduleLatencyEstimate {
  firstMs: number;
  itemsPerSecond: number;
  measured: boolean;
}

export interface AiTokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
  reasoningTokens: number;
}

export interface AiExtraBodyResult {
  ok: boolean;
  value: Record<string, unknown>;
  canonical: string;
  error: string;
  key: string;
}

export interface AiErrorDescriptor {
  readonly code: string;
  readonly providerCode: string;
}

export interface ExtensionSettings {
  enabled: boolean;
  targetLang: string;
  aiBaseUrl: string;
  aiModel: string;
  aiExtraBodyRevision: number;
  aiContextPast: number;
  aiContextFuture: number;
  aiPrefetchBatches: number;
  aiRequestItems: number;
  aiRateLimitRpm: number;
  aiMaxConcurrency: number;
  debugEnabled: boolean;
  order: string;
  rowGap: number;
  position: string;
  posMode: string;
  posXpct: number;
  posYpct: number;
  showOriginal: boolean;
  origFont: string;
  origSize: number;
  origFullscreenSize: number;
  origColor: string;
  origBg: string;
  origBgOpacity: number;
  origStroke: string;
  origStrokeOpacity: number;
  origStrokeWidth: number;
  showTranslation: boolean;
  transFont: string;
  transSize: number;
  transFullscreenSize: number;
  transColor: string;
  transBg: string;
  transBgOpacity: number;
  transStroke: string;
  transStrokeOpacity: number;
  transStrokeWidth: number;
  [key: string]: unknown;
}

export interface JsonlUnitRecord {
  type: "unit";
  chunks: unknown[];
}

export interface JsonlDoneRecord {
  type: "done";
}

export type JsonlRecord = JsonlUnitRecord | JsonlDoneRecord;
