// When is a writer stuck? Decided from measured provider latency.
//
// Two measured quantities, per endpoint and model, replace the old fixed
// grace times (14 s startup, 4 s progress, 2.5 s stale prefetch) and the
// 48-item lag threshold:
//   firstMs         request start -> its first streamed, committed progress
//   itemsPerSecond  committed items per second once a stream is producing
// A writer is stuck when its wait exceeds OVERDUE_FACTOR times what the
// provider has recently needed. Only then is it replaced: a restart pays a
// fresh first byte, so restarting a healthy writer that is merely far behind
// cost 4-10% more requests in simulation without reducing stall.

import { parseFiniteNumber } from "./core.ts";
import type { ScheduleLatencyEstimate, ScheduleLatencyStats } from "./types.ts";

const SAMPLE_LIMIT = 8;
// Before anything is measured: a slow, rate-limited provider.
const PRIOR_FIRST_MS = 7000;
const MIN_FIRST_MS = 2000;
const MAX_FIRST_MS = 14000;
const PRIOR_ITEMS_PER_SECOND = 40;
// Simulated against the fixed thresholds: 1.5 was worse everywhere (up
// to +16% stall on slow providers), 2 cost requests, 3 matched or beat
// them on every provider profile.
const OVERDUE_FACTOR = 3;
// A sentence's worth of items: the next commit of a producing stream is
// due within this many items at the measured rate.
const UNIT_ITEMS = 32;
// A live stream that is already producing should not be cancelled on a
// brief 3 s inter-sentence pause: restarting pays a fresh first byte.
const MIN_PROGRESS_GAP_MS = 2500;

export function scheduleLatencyCreate(key?: string): ScheduleLatencyStats {
  return { key: String(key || ""), firstMs: [], rates: [] };
}

function trim<T>(list: T[]): void {
  if (list.length > SAMPLE_LIMIT) list.splice(0, list.length - SAMPLE_LIMIT);
}

// One request's measurements: how long until its first committed progress
// (once per request), and the items it has committed over the time it has
// been producing (updated in place as the same request streams on).
export function scheduleLatencyNote(
  stats: ScheduleLatencyStats | null | undefined,
  sample: { firstMs?: unknown; items?: unknown; ms?: unknown; id?: unknown } | null | undefined
): ScheduleLatencyStats | null | undefined {
  if (!stats || !sample) return stats;
  const firstMs = parseFiniteNumber(sample.firstMs);
  if (Number.isFinite(firstMs) && firstMs > 0) {
    stats.firstMs.push(firstMs);
    trim(stats.firstMs);
  }
  const items = parseFiniteNumber(sample.items);
  const ms = parseFiniteNumber(sample.ms);
  if (Number.isFinite(items) && items > 0 && Number.isFinite(ms) && ms >= 250) {
    const id = String(sample.id || "");
    const value = items * 1000 / ms;
    const existing = id ? stats.rates.find((rate) => rate.id === id) : null;
    if (existing) existing.value = value;
    else { stats.rates.push({ id, value }); trim(stats.rates); }
  }
  return stats;
}

function median(list: number[]): number {
  const sorted = list.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function upperQuartile(list: number[]): number {
  const sorted = list.slice().sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) * 0.75)];
}

// Conservative for the wait (upper quartile, bounded so one retry-inflated
// outlier cannot stretch the stuck threshold to ~80 s), typical for the
// rate (median).
export function scheduleLatencyEstimate(
  stats: ScheduleLatencyStats | null | undefined
): ScheduleLatencyEstimate {
  const firsts = stats && Array.isArray(stats.firstMs) ? stats.firstMs : [];
  const rates = stats && Array.isArray(stats.rates) ? stats.rates.map((rate) => rate.value) : [];
  const measuredFirst = firsts.length
    ? Math.max(MIN_FIRST_MS, Math.min(MAX_FIRST_MS, upperQuartile(firsts)))
    : PRIOR_FIRST_MS;
  return {
    firstMs: measuredFirst,
    itemsPerSecond: rates.length ? median(rates) : PRIOR_ITEMS_PER_SECOND,
    measured: firsts.length > 0
  };
}

export interface ScheduleCheckInput {
  estimate?: ScheduleLatencyEstimate | null;
  now?: unknown;
  lastProgressAt?: unknown;
  startedAt?: unknown;
  expectedOnly?: boolean;
  progressCursor?: unknown;
  requestStart?: unknown;
}

// A producing stream is still producing while its next commit is not
// overdue — and never replaced faster than a fresh first-progress wait.
export function scheduleProgressFresh(input?: ScheduleCheckInput | null): boolean {
  const estimate = (input && input.estimate) || scheduleLatencyEstimate(null);
  const now = parseFiniteNumber(input && input.now);
  const lastProgressAt = parseFiniteNumber(input && input.lastProgressAt);
  if (!Number.isFinite(now) || !Number.isFinite(lastProgressAt) || lastProgressAt <= 0) return false;
  const rawRate = parseFiniteNumber(estimate.itemsPerSecond);
  const rawFirst = parseFiniteNumber(estimate.firstMs);
  const itemsPerSecond = Number.isFinite(rawRate) && rawRate > 0 ? rawRate : PRIOR_ITEMS_PER_SECOND;
  const firstMs = Number.isFinite(rawFirst) && rawFirst > 0 ? rawFirst : PRIOR_FIRST_MS;
  const gapMs = UNIT_ITEMS * 1000 / Math.max(1, itemsPerSecond);
  const limitMs = Math.max(OVERDUE_FACTOR * Math.max(MIN_PROGRESS_GAP_MS, gapMs), firstMs);
  return now - lastProgressAt < limitMs;
}

// A request that has produced nothing yet is overdue once it has waited
// well past the provider's recent first progress. A request whose whole
// range playback has already passed gets only the usual wait
// (expectedOnly): its output can no longer be shown in time.
export function scheduleFirstOverdue(input?: ScheduleCheckInput | null): boolean {
  const estimate = (input && input.estimate) || scheduleLatencyEstimate(null);
  const rawFirst = parseFiniteNumber(estimate.firstMs);
  const firstMs = Number.isFinite(rawFirst) && rawFirst > 0 ? rawFirst : PRIOR_FIRST_MS;
  const elapsed = parseFiniteNumber(input && input.now) - parseFiniteNumber(input && input.startedAt);
  const factor = input && input.expectedOnly ? 1 : OVERDUE_FACTOR;
  return Number.isFinite(elapsed) && elapsed >= factor * firstMs;
}

// Is this writer stuck: overdue for its first progress, or a producing
// stream whose next commit is overdue?
export function scheduleWriterStuck(input?: ScheduleCheckInput | null): boolean {
  const progressCursor = parseFiniteNumber(input && input.progressCursor);
  const requestStart = parseFiniteNumber(input && input.requestStart);
  const lastProgressAt = parseFiniteNumber(input && input.lastProgressAt);
  const producing = Number.isInteger(progressCursor) && Number.isInteger(requestStart) &&
    progressCursor > requestStart && Number.isFinite(lastProgressAt) && lastProgressAt > 0;
  return producing ? !scheduleProgressFresh(input) : scheduleFirstOverdue(input);
}
