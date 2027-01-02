// Background service-worker TypeScript interfaces.
import type { AiProviderType, TranslationItem, TranslationListResult } from "../shared/types.ts";

export interface AiExtendedError extends Error {
  errorCode?: string;
  providerCode?: string;
  httpStatus?: number;
  netfail?: boolean;
  netError?: string;
  cancelled?: boolean;
  timeout?: boolean;
  connectTimeout?: boolean;
  timedOut?: boolean;
  connectTimedOut?: boolean;
  phase?: string;
  elapsedMs?: number;
  needsKey?: boolean;
  needsConfig?: boolean;
  needsPermission?: boolean;
  rateLimited?: boolean;
  retryAfterMs?: number;
  limitReason?: string;
  segmentInvalid?: boolean;
  segmentReason?: string;
  segmentResponse?: string;
  httpDiagnostics?: { attempts: Record<string, unknown>[]; cacheHit?: boolean };
}

export interface AiControllerEntry {
  videoId: string;
  focusGeneration: number;
  requestId: string;
  urgent: boolean;
  controller: AbortController;
  onPromote: (() => void) | null;
}

export interface AiBatchSubscriber {
  signal?: AbortSignal | null;
  urgent: boolean;
  onProgress: ((translations: TranslationItem[]) => void) | null;
  onRegisterPromote: ((fn: () => void) => void) | null;
}

export interface InflightBatchEntry {
  controller: { signal?: AbortSignal | null; abort: () => void };
  aborted: boolean;
  subscribers: Set<AiBatchSubscriber>;
  emittedProgress: TranslationItem[][];
  promoters: Set<() => void>;
  promoted: boolean;
  promote(): void;
  promise: Promise<TranslationListResult> | null;
}

export interface AiRuntimeConfig {
  providerType?: AiProviderType;
  endpointKind: string;
  baseUrl: string;
  endpoint: string;
  model: string;
  extraBody: Record<string, unknown>;
  extraBodyCanonical: string;
  rateLimitRpm: number;
  contextPast: number;
  contextFuture: number;
}

export interface AiTokenUsageMeta {
  providerType?: AiProviderType;
  baseUrl?: string;
  model?: string;
  requestClass?: string;
}

export interface CleanBatchItem {
  id: string;
  cueId: string;
  text: string;
  startMs: number;
  endMs: number;
  pauseAfterMs: number;
  softAfter: boolean;
  hardAfter: boolean;
}

export interface DebugLogEntry {
  protocolVersion: number;
  sequence: number;
  ts: string;
  scope: string;
  event: string;
  data: unknown;
}
