// AI latency history, RPM window-budget rate limiter, and tab request ownership.

import { aiExtraBodyUsesThinking, normalizeAiRateLimitRpm } from "../shared/core.ts";
import {
  AI_CONNECT_TIMEOUT_PREFETCH_MS,
  AI_CONNECT_TIMEOUT_URGENT_MS,
  AI_TIMEOUT_FAST_MS,
  AI_TIMEOUT_THINKING_MS,
  aiControllers,
  parseStrictFiniteNumber
} from "./state.ts";
import type { AiControllerEntry, AiExtendedError, AiRuntimeConfig } from "./state.ts";

// Provider request quotas (the profile's requests-per-minute limit) must be
// shared across tabs, not managed by a single YouTube tab. Space starts
// globally; larger content windows reduce the resulting latency.
interface RateQueueItem {
  isUrgent: boolean;
  signal: AbortSignal | null | undefined;
  resolve: (waitMs: number) => void;
  reject: (err: Error) => void;
  cleanupSignal: (() => void) | null;
  activeRef: RateActiveSlot | null;
}

interface RateActiveSlot {
  isUrgent: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  cleanupSignal: (() => void) | null;
  reject: (err: Error) => void;
  item: RateQueueItem;
}

interface RateBucketState {
  lastStartedAt: number | null;
  starts: number[];
  active: RateActiveSlot | null;
  queue: RateQueueItem[];
  cleanupTimer: ReturnType<typeof setTimeout> | null;
  rpm?: number;
}

const AI_REQUEST_RATE_STATE = new Map<string, RateBucketState>();

// Connect deadlines follow the provider's measured time to first byte: a
// thinking model can legitimately take 8 s before its headers, and killing
// it there costs a retry (and on a low-RPM plan, another quota slot).
const AI_FIRST_BYTE_HISTORY = new Map<string, number[]>();
const AI_FIRST_BYTE_HISTORY_SIZE = 8;
export const AI_MAX_CONNECT_TIMEOUT_MS = 30000;
const AI_CONNECT_TIMEOUT_FACTOR = 1.5;
export const AI_CONNECT_TIMEOUT_RETRY_FACTOR = 1.75;
// Until a provider's latency is known, wait as for a slow one: a premature
// connect timeout wastes a request (simulated: a 20 s cold deadline, tightened
// after four first-byte samples, beat both fixed 8/12 s and fixed 20 s).
const AI_COLD_CONNECT_TIMEOUT_MS = 20000;
const AI_FIRST_BYTE_SAMPLES_FOR_DEADLINE = 4;

function aiFirstByteHistoryKey(config: Partial<AiRuntimeConfig> | null | undefined): string {
  return `${(config && config.endpoint) || ""}\n${(config && config.model) || ""}`;
}

const AI_LATENCY_HISTORY_MAX_KEYS = 64;
function setBoundedHistory(map: Map<string, number[]>, key: string, history: number[]): void {
  if (!map.has(key) && map.size >= AI_LATENCY_HISTORY_MAX_KEYS) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, history);
}

export function recordAiFirstByte(config: Partial<AiRuntimeConfig> | null | undefined, firstByteMs: unknown): void {
  const value = Number(firstByteMs);
  if (!Number.isFinite(value) || value <= 0) return;
  const key = aiFirstByteHistoryKey(config);
  const history = AI_FIRST_BYTE_HISTORY.get(key) || [];
  history.push(value);
  if (history.length > AI_FIRST_BYTE_HISTORY_SIZE) history.shift();
  setBoundedHistory(AI_FIRST_BYTE_HISTORY, key, history);
}

// The whole-request deadline follows the same measured-latency rule as the
// content scheduler: a request is stuck after three times the longest
// recent complete response. The fixed 30 s (90 s with thinking enabled) is
// the prior and the floor; a provider that measurably needs longer, such as
// a reasoning model without a thinking flag, is no longer cut off and
// retried. Early-stopped responses are shorter by design and not sampled.
const AI_TOTAL_HISTORY = new Map<string, number[]>();
const AI_TOTAL_SAMPLES_FOR_DEADLINE = 4;
const AI_TOTAL_OVERDUE_FACTOR = 3;
const AI_MAX_TOTAL_TIMEOUT_MS = 180000;

export function recordAiCompleteResponse(
  config: Partial<AiRuntimeConfig> | null | undefined,
  totalMs: unknown
): void {
  const value = Number(totalMs);
  if (!Number.isFinite(value) || value <= 0) return;
  const key = aiFirstByteHistoryKey(config);
  const history = AI_TOTAL_HISTORY.get(key) || [];
  history.push(value);
  if (history.length > AI_FIRST_BYTE_HISTORY_SIZE) history.shift();
  setBoundedHistory(AI_TOTAL_HISTORY, key, history);
}

export function aiTotalTimeoutMs(config: Partial<AiRuntimeConfig> | null | undefined): number {
  const prior = aiExtraBodyUsesThinking(config && config.extraBody)
    ? AI_TIMEOUT_THINKING_MS : AI_TIMEOUT_FAST_MS;
  const history = AI_TOTAL_HISTORY.get(aiFirstByteHistoryKey(config)) || [];
  if (history.length < AI_TOTAL_SAMPLES_FOR_DEADLINE) return prior;
  return Math.min(AI_MAX_TOTAL_TIMEOUT_MS,
    Math.max(prior, Math.ceil(AI_TOTAL_OVERDUE_FACTOR * Math.max(...history))));
}

export function aiConnectTimeoutMs(
  config: Partial<AiRuntimeConfig> | null | undefined,
  urgent?: boolean
): number {
  const history = AI_FIRST_BYTE_HISTORY.get(aiFirstByteHistoryKey(config)) || [];
  if (history.length < AI_FIRST_BYTE_SAMPLES_FOR_DEADLINE) return AI_COLD_CONNECT_TIMEOUT_MS;
  const floor = urgent ? AI_CONNECT_TIMEOUT_URGENT_MS : AI_CONNECT_TIMEOUT_PREFETCH_MS;
  return Math.min(AI_MAX_CONNECT_TIMEOUT_MS,
    Math.max(floor, Math.ceil(Math.max(...history) * AI_CONNECT_TIMEOUT_FACTOR)));
}

export function aiRequestCancelledError(): AiExtendedError {
  const error = new Error("AI request cancelled") as AiExtendedError;
  error.name = "AbortError";
  error.cancelled = true;
  error.errorCode = "AI_CANCELLED";
  return error;
}

function attachAiRateQueueAbort(state: RateBucketState, item: RateQueueItem): void {
  const signal = item.signal;
  if (!signal || typeof signal.addEventListener !== "function") return;
  const onAbort = () => {
    const idx = state.queue.indexOf(item);
    if (idx >= 0) {
      state.queue.splice(idx, 1);
      if (item.cleanupSignal) item.cleanupSignal();
      item.reject(aiRequestCancelledError());
    }
  };
  signal.addEventListener("abort", onAbort, { once: true });
  item.cleanupSignal = () => {
    if (typeof signal.removeEventListener === "function") {
      signal.removeEventListener("abort", onAbort);
    }
  };
}

export function aiDelay(delayValue: unknown, signal?: AbortSignal | null): Promise<void> {
  const delay = Math.max(0, Math.ceil(Number(delayValue) || 0));
  if (!delay) {
    if (signal && signal.aborted) return Promise.reject(aiRequestCancelledError());
    return new Promise((resolve) => setTimeout(resolve, 0));
  }
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let onAbort: (() => void) | null = null;
    const cleanup = () => {
      if (timer != null) clearTimeout(timer);
      timer = null;
      if (signal && onAbort && typeof signal.removeEventListener === "function") {
        signal.removeEventListener("abort", onAbort);
      }
    };
    const done = () => { cleanup(); resolve(); };
    onAbort = () => { cleanup(); reject(aiRequestCancelledError()); };
    if (signal && typeof signal.addEventListener === "function") {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    timer = setTimeout(done, delay);
  });
}

// Requests per minute are a budget over any 60 s window (plus a 5% margin),
// the way providers count them. Urgent playback/seek requests may use the full
// RPM burst immediately, while non-urgent prefetch reserves urgent headroom and
// paces steadily so full-video translation never drains the 60 s bucket and
// stalls subsequent seeks.
const AI_RATE_WINDOW_MS = 63000;
const AI_RATE_MIN_SPACING_MS = 250;
const AI_MAX_KEEP_REQUEST_IDS = 16;

function aiRateUrgentReserve(rpm: number): number {
  if (rpm >= 6) return Math.min(3, Math.floor(rpm * 0.2));
  if (rpm >= 3) return 1;
  return 0;
}

function aiRateWaitMs(state: RateBucketState, rpm: number, now: number, isUrgent = true): number {
  state.starts = state.starts.filter((t) => now - t < AI_RATE_WINDOW_MS);
  const reserve = isUrgent ? 0 : aiRateUrgentReserve(rpm);
  const budget = Math.max(1, rpm - reserve);
  let wait = 0;
  if (state.starts.length >= budget) {
    wait = state.starts[state.starts.length - budget] + AI_RATE_WINDOW_MS - now;
  }
  if (state.lastStartedAt != null && Number.isFinite(state.lastStartedAt)) {
    let spacing = AI_RATE_MIN_SPACING_MS;
    if (!isUrgent && state.starts.length >= Math.min(3, budget)) {
      spacing = Math.max(AI_RATE_MIN_SPACING_MS, Math.floor(AI_RATE_WINDOW_MS / budget));
    }
    wait = Math.max(wait, state.lastStartedAt + spacing - now);
  }
  return Math.max(0, wait);
}

function recordAiRateStart(state: RateBucketState, now: number): void {
  state.lastStartedAt = now;
  state.starts.push(now);
}

function aiRequestRateKey(config: Partial<AiRuntimeConfig> | null | undefined): string {
  return `${String((config && config.baseUrl) || (config && config.endpoint) || "")}\n` +
    `${String((config && config.model) || "")}`;
}

function getOrCreateAiRateState(key: string): RateBucketState {
  let state = AI_REQUEST_RATE_STATE.get(key);
  if (!state) {
    state = {
      lastStartedAt: null,
      starts: [],
      active: null,
      queue: [],
      cleanupTimer: null
    };
    AI_REQUEST_RATE_STATE.set(key, state);
  }
  if (state.cleanupTimer != null) {
    clearTimeout(state.cleanupTimer);
    state.cleanupTimer = null;
  }
  return state;
}

function pumpAiRateQueue(key: string, state: RateBucketState, rpmValue?: number): void {
  const rpm = Number.isFinite(Number(rpmValue)) && Number(rpmValue) > 0
    ? Number(rpmValue) : Number(state.rpm) || 0;
  state.rpm = rpm;
  if (state.active) {
    if (!state.active.isUrgent && state.queue.some((item) => item.isUrgent)) {
      const preempted = state.active;
      state.active = null;
      if (preempted.timer != null) clearTimeout(preempted.timer);
      if (preempted.cleanupSignal) preempted.cleanupSignal();
      const item = preempted.item;
      if (item) {
        item.activeRef = null;
        item.cleanupSignal = null;
        if (item.signal && item.signal.aborted) {
          item.reject(aiRequestCancelledError());
        } else {
          attachAiRateQueueAbort(state, item);
          state.queue.unshift(item);
        }
      }
    } else {
      return;
    }
  }

  if (state.queue.length === 0) {
    if (state.cleanupTimer == null && state.lastStartedAt != null && Number.isFinite(state.lastStartedAt)) {
      const scheduleCleanup = (delayMs: number) => {
        state.cleanupTimer = setTimeout(() => {
          state.cleanupTimer = null;
          if (state.active != null || state.queue.length > 0) return;
          const elapsed = Date.now() - (state.lastStartedAt ?? 0);
          if (elapsed >= AI_RATE_WINDOW_MS) {
            AI_REQUEST_RATE_STATE.delete(key);
          } else {
            scheduleCleanup(Math.max(10, AI_RATE_WINDOW_MS - elapsed));
          }
        }, delayMs);
      };
      // Keep the start history until it can no longer count against the window.
      scheduleCleanup(AI_RATE_WINDOW_MS);
    }
    return;
  }

  const urgentIndex = state.queue.findIndex((item) => item.isUrgent);
  const nextIndex = urgentIndex >= 0 ? urgentIndex : 0;
  const next = state.queue.splice(nextIndex, 1)[0];
  if (next.cleanupSignal) next.cleanupSignal();

  if (next.signal && next.signal.aborted) {
    next.reject(aiRequestCancelledError());
    pumpAiRateQueue(key, state, state.rpm);
    return;
  }

  const effectiveRpm = Number(state.rpm) || rpm;
  const waitMs = aiRateWaitMs(state, effectiveRpm, Date.now(), next.isUrgent);

  if (waitMs <= 0) {
    recordAiRateStart(state, Date.now());
    next.resolve(0);
    pumpAiRateQueue(key, state, state.rpm);
    return;
  }

  const active: RateActiveSlot = {
    isUrgent: next.isUrgent,
    timer: null,
    cleanupSignal: null,
    reject: next.reject,
    item: next
  };
  next.activeRef = active;
  state.active = active;

  const onAbort = () => {
    if (state.active === active) {
      state.active = null;
      if (active.timer != null) clearTimeout(active.timer);
      if (active.cleanupSignal) active.cleanupSignal();
      next.reject(aiRequestCancelledError());
      pumpAiRateQueue(key, state, state.rpm);
    }
  };

  if (next.signal && typeof next.signal.addEventListener === "function") {
    if (next.signal.aborted) {
      onAbort();
      return;
    }
    next.signal.addEventListener("abort", onAbort, { once: true });
    active.cleanupSignal = () => {
      if (typeof next.signal!.removeEventListener === "function") {
        next.signal!.removeEventListener("abort", onAbort);
      }
    };
  }

  active.timer = setTimeout(() => {
    if (state.active === active) {
      state.active = null;
      if (active.cleanupSignal) active.cleanupSignal();
      recordAiRateStart(state, Date.now());
      next.resolve(waitMs);
      pumpAiRateQueue(key, state, state.rpm);
    }
  }, waitMs);
}

export function waitForAiRequestSlot(
  config: Partial<AiRuntimeConfig> | null | undefined,
  signal?: AbortSignal | null,
  isUrgent = false,
  onRegisterPromote: ((fn: () => void) => void) | null = null
): Promise<number> {
  if (signal && signal.aborted) return Promise.reject(aiRequestCancelledError());
  const rpm = normalizeAiRateLimitRpm(config && config.rateLimitRpm, 0);
  if (rpm <= 0) return Promise.resolve(0);

  const key = aiRequestRateKey(config);
  const state = getOrCreateAiRateState(key);

  return new Promise((resolve, reject) => {
    const item: RateQueueItem = {
      isUrgent: !!isUrgent,
      signal,
      resolve,
      reject,
      cleanupSignal: null,
      activeRef: null
    };
    if (typeof onRegisterPromote === "function") {
      onRegisterPromote(() => {
        if (item.isUrgent) return;
        item.isUrgent = true;
        if (item.activeRef) item.activeRef.isUrgent = true;
        if (state.queue.includes(item)) pumpAiRateQueue(key, state, state.rpm);
      });
    }
    attachAiRateQueueAbort(state, item);
    state.queue.push(item);
    pumpAiRateQueue(key, state, rpm);
  });
}

export function registerAiController(
  sender: chrome.runtime.MessageSender | null | undefined,
  videoId: unknown,
  controller: AbortController,
  focusGeneration: unknown,
  requestId: unknown,
  urgent: unknown,
  onPromote?: (() => void) | null
): () => void {
  const tabId = sender && sender.tab && sender.tab.id;
  if (!Number.isInteger(tabId)) return () => {};
  const parsedGen = typeof parseStrictFiniteNumber === "function"
    ? parseStrictFiniteNumber(focusGeneration)
    : (focusGeneration != null && typeof focusGeneration !== "boolean" &&
       !(typeof focusGeneration === "string" && focusGeneration.trim() === "")
       ? Number(focusGeneration) : NaN);
  const entry: AiControllerEntry = {
    videoId: String(videoId || ""),
    focusGeneration: Number.isFinite(parsedGen) ? Math.max(0, Math.floor(parsedGen)) : 0,
    requestId: String(requestId || ""),
    urgent: !!urgent,
    controller,
    onPromote: typeof onPromote === "function" ? onPromote : null
  };
  const set = aiControllers.get(tabId!) || new Set<AiControllerEntry>();
  set.add(entry);
  aiControllers.set(tabId!, set);
  return () => {
    set.delete(entry);
    if (!set.size) aiControllers.delete(tabId!);
  };
}

export function promoteAiRequestForSender(
  sender: chrome.runtime.MessageSender | null | undefined,
  videoId: unknown,
  requestId: unknown
): boolean {
  const tabId = sender && sender.tab && sender.tab.id;
  if (tabId == null) return false;
  const set = aiControllers.get(tabId);
  const wanted = String(requestId || "");
  if (!set || !wanted) return false;
  let promoted = false;
  for (const entry of Array.from(set)) {
    if (entry.videoId === String(videoId || "") && entry.requestId === wanted) {
      entry.urgent = true;
      if (typeof entry.onPromote === "function") entry.onPromote();
      promoted = true;
    }
  }
  return promoted;
}

export function cancelAiRequestForSender(
  sender: chrome.runtime.MessageSender | null | undefined,
  videoId: unknown,
  requestId: unknown
): boolean {
  const tabId = sender && sender.tab && sender.tab.id;
  if (tabId == null) return false;
  const set = aiControllers.get(tabId);
  const wanted = String(requestId || "");
  if (!set || !wanted) return false;
  let cancelled = false;
  for (const entry of Array.from(set)) {
    if (entry.videoId === String(videoId || "") && entry.requestId === wanted) {
      entry.controller.abort();
      cancelled = true;
    }
  }
  return cancelled;
}

// keepRequestIds names requests the page carried across a seek because their
// range still covers the new playback target.
export function cancelAiForSender(
  sender: { tab?: { id?: number } } | null | undefined,
  videoId?: unknown,
  beforeFocusGeneration?: unknown,
  keepRequestIds?: unknown
): void {
  const tabId = sender && sender.tab && sender.tab.id;
  if (tabId == null) return;
  const set = aiControllers.get(tabId);
  if (!set) return;
  const cutoff = typeof parseStrictFiniteNumber === "function"
    ? parseStrictFiniteNumber(beforeFocusGeneration)
    : (beforeFocusGeneration != null && typeof beforeFocusGeneration !== "boolean" &&
       !(typeof beforeFocusGeneration === "string" && beforeFocusGeneration.trim() === "")
       ? Number(beforeFocusGeneration) : NaN);
  const keep = new Set(Array.isArray(keepRequestIds)
    ? keepRequestIds.slice(0, AI_MAX_KEEP_REQUEST_IDS).filter((id): id is string => typeof id === "string" && !!id)
    : []);
  for (const entry of Array.from(set)) {
    const matchesVideo = !videoId || entry.videoId === String(videoId);
    const isOlderFocus = !Number.isFinite(cutoff) || entry.focusGeneration < cutoff;
    if (matchesVideo && isOlderFocus && !keep.has(entry.requestId)) entry.controller.abort();
  }
}

// Cancel in-flight and queued requests as soon as a YouTube tab closes so it
// stops spending paid API tokens and cross-tab RPM budget.
if (typeof chrome !== "undefined" && chrome.tabs && chrome.tabs.onRemoved &&
    typeof chrome.tabs.onRemoved.addListener === "function") {
  chrome.tabs.onRemoved.addListener((tabId) => {
    cancelAiForSender({ tab: { id: tabId } });
  });
}
