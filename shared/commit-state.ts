// Semantic commit-lane planning, monotonic prefix selection, concurrency status,
// and region commit-state transitions.

import { parseFiniteNumber } from "./core.ts";
import type { CommitLaneState, CommitRegion, TranslationItem } from "./types.ts";

const LOCAL_CONCURRENCY_RETRY_MS = 1500;

export function semanticEffectiveGuardItems(itemCountValue: unknown, guardLimitValue: unknown): number {
  const count = Math.max(0, Math.floor(parseFiniteNumber(itemCountValue) || 0));
  const limit = Math.max(0, Math.floor(parseFiniteNumber(guardLimitValue) || 0));
  return Math.min(limit, Math.floor(count / 3));
}

export function semanticCommitGuardStart(
  cursorValue: unknown,
  requestEndValue: unknown,
  regionEndValue: unknown,
  guardItemsValue: unknown,
  minimumRunwayValue?: unknown
): number {
  const cursor = Math.floor(parseFiniteNumber(cursorValue));
  const requestEnd = Math.floor(parseFiniteNumber(requestEndValue));
  const regionEnd = Math.floor(parseFiniteNumber(regionEndValue));
  const guardItems = Math.max(0, Math.floor(parseFiniteNumber(guardItemsValue) || 0));
  const minimumRunway = Math.max(0, Math.floor(parseFiniteNumber(minimumRunwayValue) || 0));
  if (!Number.isInteger(cursor) || !Number.isInteger(requestEnd) ||
      !Number.isInteger(regionEnd) || cursor < 0 || requestEnd < cursor ||
      regionEnd < requestEnd) {
    return cursor;
  }
  if (requestEnd >= regionEnd) return regionEnd + 1;
  const runway = Math.max(guardItems, minimumRunway);
  return Math.max(cursor, requestEnd - runway + 1);
}

export interface MonotonicCommitPlan {
  translations: TranslationItem[];
  units: Array<{ unitId: string; members: number[] }>;
  commitStart: number;
  commitThrough: number;
  carryStart: number;
  guardStart: number;
}

// Select the immutable prefix that a rolling semantic request may commit.
// The caller deliberately derives any deferred suffix from validated
// coverage: every complete unit touching the trailing guard is carried to
// the next request as a whole. Only a contiguous prefix beginning at cursor
// can be returned, so no response can create a hole or overwrite an earlier
// decision.
export function monotonicSemanticCommitPlan(
  translations: unknown,
  cursorValue: unknown,
  requestEndValue: unknown,
  regionEndValue: unknown,
  guardItemsValue: unknown,
  commitFloorValue?: unknown,
  minimumRunwayItemsValue?: unknown
): MonotonicCommitPlan {
  const cursor = Math.floor(parseFiniteNumber(cursorValue));
  const requestEnd = Math.floor(parseFiniteNumber(requestEndValue));
  const regionEnd = Math.floor(parseFiniteNumber(regionEndValue));
  const guardItems = Math.max(0, Math.floor(parseFiniteNumber(guardItemsValue) || 0));
  const minimumRunwayItems = Math.max(0,
    Math.floor(parseFiniteNumber(minimumRunwayItemsValue) || 0));
  const rawCommitFloor = commitFloorValue == null ? cursor : Math.floor(parseFiniteNumber(commitFloorValue));
  const commitFloor = Number.isFinite(rawCommitFloor)
    ? Math.max(cursor, Math.min(requestEnd, rawCommitFloor)) : cursor;
  if (!Number.isInteger(cursor) || !Number.isInteger(requestEnd) ||
      !Number.isInteger(regionEnd) || cursor < 0 || requestEnd < cursor ||
      regionEnd < requestEnd) {
    return {
      translations: [],
      units: [],
      commitStart: cursor,
      commitThrough: cursor - 1,
      carryStart: cursor,
      guardStart: cursor
    };
  }
  const guardStart = semanticCommitGuardStart(
    cursor, requestEnd, regionEnd, guardItems, minimumRunwayItems
  );
  const ordered = (Array.isArray(translations) ? translations : []) as TranslationItem[];
  // A unit with a member outside [cursor, requestEnd] straddles the window
  // boundary: committing only its in-window fragment would repeat or truncate it.
  const straddling = new Set<string>();
  for (const item of ordered) {
    const id = parseFiniteNumber(item && item.id);
    if (Number.isInteger(id) && (id < cursor || id > requestEnd) && item.unitId) {
      straddling.add(String(item.unitId));
    }
  }
  const units: Array<{ unitId: string; items: TranslationItem[]; members: number[] }> = [];
  const unitById = new Map<string, { unitId: string; items: TranslationItem[]; members: number[] }>();
  for (const item of ordered) {
    const id = parseFiniteNumber(item && item.id);
    if (!Number.isInteger(id) || id < cursor || id > requestEnd || !item.translation) continue;
    if (item.unitId && straddling.has(String(item.unitId))) continue;
    const unitId = String(item.unitId || `semantic-${id}-${id}`);
    let unit = unitById.get(unitId);
    if (!unit) {
      unit = { unitId, items: [], members: [] };
      unitById.set(unitId, unit);
      units.push(unit);
    }
    unit.items.push(item);
    unit.members.push(id);
  }

  const committedUnits: Array<{ unitId: string; members: number[] }> = [];
  const committedTranslations: TranslationItem[] = [];
  let expected = commitFloor;
  let started = false;
  for (const unit of units) {
    unit.members.sort((a, b) => a - b);
    let contiguous = true;
    for (let i = 0; i < unit.members.length; i++) {
      if (unit.members[i] !== unit.members[0] + i) {
        contiguous = false;
        break;
      }
    }
    if (!contiguous) break;
    const first = unit.members[0];
    const last = unit.members[unit.members.length - 1];
    if (!started) {
      // Units wholly inside the left read-only guard, plus the one touching
      // its boundary, provide context but can never become committed output.
      // A recovered alignment chunk touches the guard when its sentence does.
      const sentenceStart = unit.items.reduce((lowest, item) => {
        const value = parseFiniteNumber(item && item.sentenceStart);
        return Number.isInteger(value) ? Math.min(lowest, value) : lowest;
      }, first);
      if (last < commitFloor || sentenceStart < commitFloor) continue;
      if (commitFloor === cursor && first !== cursor) break;
      expected = first;
      started = true;
    }
    if (first !== expected) break;
    if (last >= guardStart) break;
    unit.items.sort((a, b) => Number(a.id) - Number(b.id));
    committedUnits.push({ unitId: unit.unitId, members: unit.members.slice() });
    for (const item of unit.items) {
      const committed = { ...item };
      delete committed.sentenceStart;
      committedTranslations.push(committed);
    }
    expected = last + 1;
  }
  return {
    translations: committedTranslations,
    units: committedUnits,
    commitStart: committedUnits.length ? committedUnits[0].members[0] : commitFloor,
    commitThrough: expected - 1,
    carryStart: committedUnits.length ? expected : cursor,
    guardStart
  };
}

// A speculative look-ahead must never move the only commit cursor away from
// the subtitle currently being watched. It may extend targetThrough and be
// consumed sequentially by the existing island, but only an urgent playback
// request (or gap/intro prewarming with an idle safety island) may relocate it.
export function shouldReseedSemanticCommitState(
  currentMissing: unknown,
  targetGroup: unknown,
  state: Partial<CommitLaneState> | null | undefined,
  maxDistance: unknown,
  urgent: unknown,
  playbackActive: unknown
): boolean {
  if (!currentMissing || !state) return false;
  const target = parseFiniteNumber(targetGroup);
  const cursor = parseFiniteNumber(state.cursor);
  const commitFloor = parseFiniteNumber(state.commitFloor);
  const limitEnd = parseFiniteNumber(state.limitEnd);
  const distance = Math.max(1, Math.floor(parseFiniteNumber(maxDistance) || 1));
  if (![target, cursor, commitFloor, limitEnd].every(Number.isFinite)) return false;
  const outsideIsland = target < commitFloor || target >= cursor + distance || target > limitEnd;
  const targetThrough = parseFiniteNumber(state.targetThrough);
  const isIdle = !Number.isFinite(targetThrough) || targetThrough < cursor;
  return outsideIsland && (!!urgent || (!playbackActive && isIdle));
}

// Urgent playback work is sized around the one subtitle currently needed.
// Speculative targetThrough may be much farther ahead and is resumed after
// that subtitle is covered. A separate target tail keeps the visible unit
// away from the trailing commit guard: without it, a seek target placed
// immediately before the guard forces any ordinary sentence continuing past
// the target into a second request. Very long units still use adaptive
// expansion and remain bounded by maxItems.
export function semanticCommitRequestPlan(
  state: Partial<CommitLaneState> | null | undefined,
  requestStartValue: unknown,
  guardItemsValue: unknown,
  maxItemsValue: unknown,
  urgent: unknown,
  initialUrgentItemsValue?: unknown,
  urgentTargetTailItemsValue?: unknown
): { targetThrough: number; itemCount: number } {
  const requestStart = Math.max(0, Math.floor(parseFiniteNumber(requestStartValue) || 0));
  const guardItems = Math.max(0, Math.floor(parseFiniteNumber(guardItemsValue) || 0));
  const maxItems = Math.max(1, Math.floor(parseFiniteNumber(maxItemsValue) || 1));
  const windowItems = Math.max(1, Math.floor(parseFiniteNumber(state && state.windowItems) || 1));
  const initialUrgentItems = Math.max(1,
    Math.floor(parseFiniteNumber(initialUrgentItemsValue) || maxItems));
  const urgentTargetTailItems = urgent
    ? Math.max(0, Math.floor(parseFiniteNumber(urgentTargetTailItemsValue) || 0)) : 0;
  const target = Math.floor(parseFiniteNumber(urgent
    ? state && state.urgentTarget : state && state.targetThrough));
  const targetThrough = Number.isFinite(target) ? Math.max(requestStart - 1, target) : requestStart - 1;
  const targetItems = Math.max(0, targetThrough - requestStart + 1) +
    guardItems + urgentTargetTailItems;
  // A speculative continuation may have enlarged windowItems while the
  // player was elsewhere. Keep urgent work bounded around its visible
  // target; an explicit guard-recovery expansion is marked by the content
  // owner and is allowed to use that larger window.
  const urgentWindowItems = urgent
    ? (state && state.recoveryWindowItems
      ? windowItems : Math.min(windowItems, initialUrgentItems))
    : windowItems;
  const effectiveMaxItems = urgent
    ? Math.min(maxItems, Math.max(urgentWindowItems, targetItems))
    : maxItems;
  return {
    targetThrough,
    itemCount: Math.min(effectiveMaxItems, Math.max(urgentWindowItems, targetItems))
  };
}

export interface SemanticCommitWindowInput {
  state?: Partial<CommitLaneState> | null;
  requestStart?: unknown;
  limitEnd?: unknown;
  guardItems?: unknown;
  minRunwayItems?: unknown;
  maxRequestItems?: unknown;
  targetTailItems?: unknown;
  urgent?: unknown;
  urgentWindowItems?: unknown;
  urgentRequestItems?: unknown;
  acceleratedPrefetchItems?: unknown;
}

// The whole window decision of one commit-lane request, from plain
// numbers. The content scheduler, the simulator and the tests all run this
// one function, so a tuning change is measured exactly as it ships.
export function semanticCommitWindowPlan(input?: SemanticCommitWindowInput | null): {
  requestUrgent: boolean;
  requestEnd: number;
  targetAwareItems: number;
  targetThrough: number;
} {
  const value = input && typeof input === "object" ? input : {};
  const state: Partial<CommitLaneState> = value.state && typeof value.state === "object" ? value.state : {};
  const count = (raw: unknown, fallback: number): number => {
    const parsed = Math.floor(parseFiniteNumber(raw));
    return Number.isFinite(parsed) ? parsed : fallback;
  };
  const requestStart = count(value.requestStart, 0);
  const limitEnd = count(value.limitEnd, requestStart);
  const guardItems = Math.max(0, count(value.guardItems, 0));
  const minRunwayItems = Math.max(0, count(value.minRunwayItems, 0));
  const maxRequestItems = Math.max(1, count(value.maxRequestItems, 1));
  const targetTailItems = Math.max(0, count(value.targetTailItems, 0));
  const windowItems = Math.max(1, count(state.windowItems, 1));
  const recoveryWindow = !!state.recoveryWindowItems;
  const requestUrgent = !!value.urgent || count(state.urgentTarget, -1) >= requestStart;
  // Visible work uses its own window and keeps no target tail: the window
  // already reaches well past the subtitle. Only a recovery window, sized
  // by the failure it recovers from, plans its tail around the target.
  const windowedUrgent = requestUrgent && !recoveryWindow;
  const urgentWindowItems = Math.max(0, count(value.urgentWindowItems, 0));
  const urgentTailItems = windowedUrgent ? 0 : targetTailItems;
  const acceleratedPrefetchItems = requestUrgent
    ? 0 : Math.max(0, count(value.acceleratedPrefetchItems, 0));
  const planningWindowItems = Math.max(
    windowedUrgent ? Math.max(windowItems, urgentWindowItems) : windowItems,
    acceleratedPrefetchItems
  );
  const planningState = planningWindowItems > windowItems
    ? { ...state, windowItems: planningWindowItems } : state;
  const initialUrgentItems = windowedUrgent
    ? (urgentWindowItems > 0 ? urgentWindowItems : windowItems)
    : count(value.urgentRequestItems, maxRequestItems);
  const requestPlan = semanticCommitRequestPlan(
    planningState, requestStart, guardItems, maxRequestItems, requestUrgent,
    initialUrgentItems, urgentTailItems
  );
  let requestEnd = Math.min(limitEnd, requestStart + requestPlan.itemCount - 1);
  // The trailing runway is never committed, so a shorter window can only
  // buy a no-progress round trip; only the region's own end may cut it.
  const minUsefulItems = Math.min(maxRequestItems, 2 * Math.max(guardItems, minRunwayItems));
  if (requestEnd - requestStart + 1 < minUsefulItems) {
    requestEnd = Math.min(limitEnd, requestStart + minUsefulItems - 1);
  }
  return {
    requestUrgent,
    requestEnd,
    targetAwareItems: requestPlan.itemCount,
    targetThrough: requestPlan.targetThrough
  };
}

export function pendingTranslationScopeKey(groupIndex: unknown, groupToBatch: unknown): string {
  const group = Math.floor(parseFiniteNumber(groupIndex));
  if (!Number.isInteger(group) || group < 0) return "";
  const batch = Array.isArray(groupToBatch) ? parseFiniteNumber(groupToBatch[group]) : NaN;
  return Number.isInteger(batch) && batch >= 0
    ? `ai-batch:${batch}` : `ai-group:${group}`;
}

export function aiConcurrencyStatus(
  activeValue: unknown,
  maxActiveValue: unknown,
  urgentValue: unknown
): { allowed: boolean; reason: string; retryAfterMs: number } {
  const active = Math.max(0, Math.floor(parseFiniteNumber(activeValue) || 0));
  const maxActive = Math.max(1, Math.floor(parseFiniteNumber(maxActiveValue) || 1));
  // The local cap protects speculative prefetch only. The subtitle currently
  // being watched must never wait behind stale look-ahead work; remote 429s
  // are still handled by the real API retry path.
  if (urgentValue) return { allowed: true, reason: "urgent-bypass", retryAfterMs: 0 };
  return active < maxActive
    ? { allowed: true, reason: "", retryAfterMs: 0 }
    : { allowed: false, reason: "local-concurrency", retryAfterMs: LOCAL_CONCURRENCY_RETRY_MS };
}

// ---- region commit state ---------------------------------------------------
// Each hard-boundary region has one commit lane state. These are its only
// transitions; callers never assign its fields directly. They mutate in
// place (the lane keeps its identity) and return whether anything changed.
function commitStateInt(value: unknown, fallback: number): number {
  const parsed = Math.floor(parseFiniteNumber(value));
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function commitStateCreate(
  region: Partial<CommitRegion> | null | undefined,
  windowItems?: unknown
): CommitLaneState {
  const start = commitStateInt(region && region.start, 0);
  const end = commitStateInt(region && region.end, start);
  return {
    cursor: start,
    commitFloor: start,
    limitEnd: end,
    targetThrough: start - 1,
    urgentTarget: start - 1,
    lookaheadThrough: start - 1,
    windowItems: Math.max(1, commitStateInt(windowItems, 1)),
    recoveryWindowItems: false,
    noProgressRange: ""
  };
}

// Committed units moved the cursor forward; a later cursor never moves back.
export function commitStateAdvance(
  state: CommitLaneState | null | undefined,
  nextCursor: unknown,
  windowItems?: unknown,
  deferralShrunk?: unknown
): boolean {
  const next = commitStateInt(nextCursor, NaN);
  if (!state || !Number.isInteger(next) || next <= state.cursor) return false;
  state.cursor = next;
  state.commitFloor = next;
  if (windowItems != null) state.windowItems = Math.max(1, commitStateInt(windowItems, state.windowItems));
  state.recoveryWindowItems = false;
  if (deferralShrunk) state.deferralShrunk = true;
  else delete state.deferralShrunk;
  state.noProgressRange = "";
  return true;
}

// A batch already advanced state.cursor via streaming progress, then finished
// with deferred items; shrink the next window without moving cursor backwards.
export function commitStateShrinkForDeferral(
  state: CommitLaneState | null | undefined,
  windowItems: unknown
): boolean {
  if (!state) return false;
  state.windowItems = Math.max(1, commitStateInt(windowItems, state.windowItems));
  state.recoveryWindowItems = false;
  state.deferralShrunk = true;
  state.noProgressRange = "";
  return true;
}

// A new random-access lane around a target: all old demand is dropped.
export function commitStateReseed(
  state: CommitLaneState | null | undefined,
  cursorValue: unknown,
  commitFloorValue: unknown,
  limitEndValue: unknown,
  windowItems?: unknown
): boolean {
  if (!state) return false;
  const cursor = commitStateInt(cursorValue, state.cursor);
  state.cursor = cursor;
  state.commitFloor = Math.max(cursor, commitStateInt(commitFloorValue, cursor));
  state.limitEnd = Math.max(state.commitFloor - 1, commitStateInt(limitEndValue, state.limitEnd));
  state.targetThrough = cursor - 1;
  state.urgentTarget = cursor - 1;
  state.lookaheadThrough = cursor - 1;
  state.windowItems = Math.max(1, commitStateInt(windowItems, state.windowItems));
  state.recoveryWindowItems = false;
  delete state.deferralShrunk;
  state.noProgressRange = "";
  return true;
}

// Every coordinate of the region is already translated.
export function commitStateComplete(
  state: CommitLaneState | null | undefined,
  region: Partial<CommitRegion> | null | undefined
): boolean {
  if (!state || !region) return false;
  const end = commitStateInt(region.end, state.limitEnd);
  state.cursor = end + 1;
  state.commitFloor = end + 1;
  state.limitEnd = end;
  state.targetThrough = end;
  state.urgentTarget = end;
  state.recoveryWindowItems = false;
  delete state.deferralShrunk;
  state.noProgressRange = "";
  return true;
}

// The ledger supplied a block: skip it, stopping before the next gap.
export function commitStateSkipCommitted(
  state: CommitLaneState | null | undefined,
  cursorValue: unknown,
  limitEndValue?: unknown
): boolean {
  const cursor = commitStateInt(cursorValue, NaN);
  if (!state || !Number.isInteger(cursor) || cursor < state.cursor) return false;
  const prevCursor = state.cursor;
  const prevFloor = state.commitFloor;
  const prevLimit = state.limitEnd;
  const moved = cursor > state.cursor;
  state.cursor = cursor;
  state.commitFloor = Math.max(cursor, state.commitFloor);
  state.limitEnd = Math.max(state.commitFloor - 1, commitStateInt(limitEndValue, state.limitEnd));
  if (moved) {
    state.recoveryWindowItems = false;
    state.noProgressRange = "";
  }
  return state.cursor !== prevCursor || state.commitFloor !== prevFloor || state.limitEnd !== prevLimit;
}

// Demand only grows within one focus; urgentTarget names the visible target.
export function commitStateRaiseDemand(
  state: CommitLaneState | null | undefined,
  throughValue: unknown,
  urgentTargetValue?: unknown
): boolean {
  if (!state) return false;
  const through = commitStateInt(throughValue, -Infinity);
  const before = state.targetThrough;
  const beforeUrgent = state.urgentTarget;
  state.targetThrough = Math.max(state.targetThrough, through);
  if (urgentTargetValue != null) state.urgentTarget = commitStateInt(urgentTargetValue, state.urgentTarget);
  return state.targetThrough !== before || state.urgentTarget !== beforeUrgent;
}

export function commitStateExtendLookahead(
  state: CommitLaneState | null | undefined,
  throughValue: unknown
): boolean {
  const through = commitStateInt(throughValue, NaN);
  if (!state || !Number.isInteger(through) ||
      (Number.isInteger(state.lookaheadThrough) && state.lookaheadThrough >= through)) return false;
  state.lookaheadThrough = through;
  return true;
}

// Trim lookahead demand down to maxThrough (or idle if the cursor is already past it)
// without touching active urgent playback demand.
export function commitStateTrimLookahead(
  state: CommitLaneState | null | undefined,
  maxThroughValue: unknown
): boolean {
  if (!state || !Number.isInteger(state.lookaheadThrough)) return false;
  const maxThrough = commitStateInt(maxThroughValue, -1);
  const idle = commitStateInt(state.cursor, 0) - 1;
  const cap = state.cursor > maxThrough ? idle : maxThrough;
  const next = Math.min(state.lookaheadThrough, cap);
  if (next === state.lookaheadThrough) return false;
  state.lookaheadThrough = next;
  return true;
}

// Demand belongs to the focus that created it; a focus change drops it.
export function commitStateDropDemand(state: CommitLaneState | null | undefined): boolean {
  if (!state) return false;
  const idle = commitStateInt(state.cursor, 0) - 1;
  const prevTarget = state.targetThrough;
  const prevUrgent = state.urgentTarget;
  const prevLookahead = state.lookaheadThrough;
  state.targetThrough = Math.min(commitStateInt(state.targetThrough, idle), idle);
  state.urgentTarget = Math.min(commitStateInt(state.urgentTarget, idle), idle);
  if (Number.isInteger(state.lookaheadThrough)) state.lookaheadThrough = Math.min(state.lookaheadThrough, idle);
  return state.targetThrough !== prevTarget || state.urgentTarget !== prevUrgent ||
    state.lookaheadThrough !== prevLookahead;
}

// A response that committed nothing: remember the range, and optionally
// widen the next window to recover past the unit that blocked it.
export function commitStateNoProgress(
  state: CommitLaneState | null | undefined,
  rangeKey?: unknown,
  recoveryWindowItems?: unknown
): boolean {
  if (!state) return false;
  const prevRange = state.noProgressRange;
  const prevWindow = state.windowItems;
  const prevRecovery = state.recoveryWindowItems;
  if (rangeKey != null) state.noProgressRange = String(rangeKey);
  if (recoveryWindowItems != null) {
    state.windowItems = Math.max(1, commitStateInt(recoveryWindowItems, state.windowItems));
    state.recoveryWindowItems = true;
  }
  return state.noProgressRange !== prevRange || state.windowItems !== prevWindow ||
    state.recoveryWindowItems !== prevRecovery;
}

// Structural invariants of one lane, as a list of violated rule names.
export function commitStateViolations(
  state: CommitLaneState | null | undefined,
  region: Partial<CommitRegion> | null | undefined
): string[] {
  if (!state || !region) return [];
  const problems: string[] = [];
  const start = commitStateInt(region.start, 0);
  const end = commitStateInt(region.end, start);
  if (!(state.cursor >= start && state.cursor <= end + 1)) problems.push("cursor-outside-region");
  if (state.commitFloor < state.cursor) problems.push("commit-floor-below-cursor");
  if (state.limitEnd > end) problems.push("limit-beyond-region");
  if (state.cursor <= end && state.commitFloor > state.limitEnd + 1) problems.push("commit-floor-beyond-limit");
  if (!(state.windowItems >= 1)) problems.push("empty-window");
  return problems;
}
