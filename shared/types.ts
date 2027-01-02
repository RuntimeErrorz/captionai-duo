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

export type AiProviderType = "openai" | "anthropic" | "gemini" | "openai-responses";

export type ScriptFamily =
  | "latin"
  | "han"
  | "kana"
  | "hangul"
  | "cyrillic"
  | "arabic"
  | "devanagari"
  | "thai"
  | "greek"
  | "other";

export interface AiTokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
  reasoningTokens: number;
}

export interface AiTokenScopeUsage extends AiTokenUsage {
  scope: string;
  provider: AiProviderType;
  model: string;
  baseUrlHost: string;
  requests: number;
  reportedResponses: number;
  unreportedResponses: number;
  updatedAt: number;
}

export interface AiTokenPricing {
  inputPerMillion: number;
  outputPerMillion: number;
  cacheHitPerMillion?: number;
}

export interface CacheClearState {
  rev: number;
  allRev: number;
  videoId: string;
  byVideo: Record<string, number>;
  at: number;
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
  aiProviderType?: AiProviderType;
  aiBaseUrl: string;
  aiModel: string;
  aiExtraBodyRevision: number;
  aiContextPast: number;
  aiContextFuture: number;
  aiPrefetchBatches: number;
  aiRequestItems: number;
  aiRateLimitRpm: number;
  aiMaxConcurrency: number;
  autoGlossaryEnabled: boolean;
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

export interface VideoChapter {
  startMs: number;
  title: string;
}

export interface VideoMetadata {
  videoId: string;
  channelId: string;
  channelName: string;
  title: string;
  description: string;
  chapters: VideoChapter[];
  category?: string;
  keywords?: string[];
}

export interface ChannelGlossaryEntry {
  source: string;
  target: string;
  note?: string;
  origin?: "manual" | "auto";
  hits?: number;
  lastSeenAt?: number;
}

export interface ChannelGlossaryRecord {
  channelId: string;
  channelName: string;
  entries: ChannelGlossaryEntry[];
  updatedAt: number;
}

export type ChannelGlossaryStore = Record<string, ChannelGlossaryRecord>;

export interface TopicGlossaryRecord {
  topic: string;
  label: string;
  aliases: string[];
  entries: ChannelGlossaryEntry[];
  updatedAt: number;
}

export type TopicGlossaryStore = Record<string, TopicGlossaryRecord>;

export interface TranscriptEntry {
  id: string;
  startMs: number;
  endMs: number;
  firstGroup: number;
  lastGroup: number;
  source: string;
  translation: string;
  translated: boolean;
}
