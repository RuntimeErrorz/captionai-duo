// Cue timing normalization and semantic display cache.
import { aiErrorDescriptor, aiErrorMessage } from "../shared/core.ts";
import { mergeTimedCueTexts } from "../shared/cues.ts";
import {
  alignedChunkDisplayPlan,
  semanticDisplayClusters,
  semanticDisplayPlan
} from "../shared/display.ts";
import { joinTranslatedParts, speakerSwitchSeparators } from "../shared/translation.ts";
import type { AlignedChunk, CueItem } from "../shared/types.ts";
import { manualTranslationSelected } from "./bridge.ts";
import { armPendingTranslationIndicator } from "./cue-indicator.ts";
import { cueTick, sourceForDisplayedCue } from "./cue-playback.ts";
import { emitDebug } from "./diagnostics.ts";
import { contentHooks } from "./dom-hooks.ts";
import { groupKey } from "./semantic.ts";
import { captionSession } from "./session.ts";
import {
  fontStack,
  getPlayer,
  isPlayerFullscreen,
  SEMANTIC_MIN_DISPLAY_UNIT_MS,
  setOriginal,
  setTranslation,
  settings,
  t,
  uiDom,
  ZERO_DUR_FLOOR_MS
} from "./state-ui.ts";
import { aiLedgerAwaitingFirstPaint } from "./translation-ledger.ts";
import type { ExhaustedRegionEntry, VisibleErrorEntry } from "./types.ts";

// Mirrors content.css overlay layout (`width: 98%`, `padding: 2px 10px`).
export const SEMANTIC_DISPLAY_MIN_WIDTH_PX = 260;
export const SEMANTIC_DISPLAY_HORIZONTAL_PADDING_PX = 20;
export const SEMANTIC_DISPLAY_FALLBACK_WIDTH_PX = 1280;
export const SEMANTIC_DISPLAY_WIDTH_RATIO = 0.98;
export const SEMANTIC_TWO_LINE_WIDTH_FACTOR = 1.68;

// Compute an effective end for each (already start-sorted) cue. Handles
// zero/near-zero-duration cues (extend to the next cue's start, or a floor
// for the final cue) so they are not treated as a permanent gap.
export function computeCueEnds(list: CueItem[]): void {
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    const dur = Number(c.dur) || 0;
    let end = c.start + (dur > 0 ? dur : 0);
    if (dur <= 0) {
      if (i + 1 < list.length) end = list[i + 1].start;
      else end = c.start + ZERO_DUR_FLOOR_MS;
      // guard against a non-positive window if the next cue shares the start
      if (end <= c.start) end = c.start + ZERO_DUR_FLOOR_MS;
    }
    c.end = end;
  }
}

// Merge overlapping timed cue text without duplicating rolling-caption words.
export function mergeCueTexts(cues: Array<{ text?: string } | null | undefined>): string {
  return mergeTimedCueTexts(cues);
}

export function semanticDisplayWidth(): number {
  if (contentHooks.semanticDisplayWidth) return contentHooks.semanticDisplayWidth();
  if (uiDom.overlay && uiDom.overlay.isConnected && uiDom.overlay.clientWidth > 0) {
    return Math.max(
      SEMANTIC_DISPLAY_MIN_WIDTH_PX,
      Math.round(uiDom.overlay.clientWidth) - SEMANTIC_DISPLAY_HORIZONTAL_PADDING_PX
    );
  }
  const player = getPlayer();
  const width = (player && player.clientWidth) || window.innerWidth || SEMANTIC_DISPLAY_FALLBACK_WIDTH_PX;
  return Math.max(
    SEMANTIC_DISPLAY_MIN_WIDTH_PX,
    Math.round(width * SEMANTIC_DISPLAY_WIDTH_RATIO) - SEMANTIC_DISPLAY_HORIZONTAL_PADDING_PX
  );
}

const DISPLAY_MEASURE_CACHE_MAX = 4096;

export function clearDisplayMeasureCache(): void {
  if (captionSession.displayMeasureWidths) captionSession.displayMeasureWidths.clear();
  captionSession.displayMeasureFont = "";
}

export function measureDisplayText(text: unknown, original: boolean): number {
  if (!captionSession.displayMeasureCanvas) {
    captionSession.displayMeasureCanvas = document.createElement("canvas");
    captionSession.displayMeasureContext = null;
    captionSession.displayMeasureFont = "";
  }
  let context = captionSession.displayMeasureContext;
  if (!context) {
    context = captionSession.displayMeasureCanvas.getContext("2d");
    captionSession.displayMeasureContext = context;
  }
  if (!context) return String(text || "").length * 12;
  const fullscreen = isPlayerFullscreen();
  const size = original
    ? (fullscreen ? settings.origFullscreenSize : settings.origSize)
    : (fullscreen ? settings.transFullscreenSize : settings.transSize);
  const family = fontStack(original ? settings.origFont : settings.transFont);
  const nextFont = `400 ${Math.max(8, Number(size) || 16)}px ${family}`;
  const value = String(text || "");
  const cache = captionSession.displayMeasureWidths;
  const cacheKey = cache ? `${nextFont}\0${value}` : "";
  if (cache && cache.has(cacheKey)) return cache.get(cacheKey)!;
  if (captionSession.displayMeasureFont !== nextFont) {
    context.font = nextFont;
    captionSession.displayMeasureFont = nextFont;
  }
  const width = context.measureText(value).width;
  if (cache) {
    if (cache.size >= DISPLAY_MEASURE_CACHE_MAX) cache.clear();
    cache.set(cacheKey, width);
  }
  return width;
}

export function semanticDisplayPageCount(source: string, translation: string, memberCount: number): number {
  if (memberCount < 2) return 1;
  // Leave headroom for proportional-font wrapping and the line padding. Each
  // page targets at most two rendered rows per language.
  const twoLineCapacity = semanticDisplayWidth() * SEMANTIC_TWO_LINE_WIDTH_FACTOR;
  const sourcePages = settings.showOriginal
    ? Math.ceil(measureDisplayText(source, true) / twoLineCapacity) : 1;
  const translationPages = settings.showTranslation
    ? Math.ceil(measureDisplayText(translation, false) / twoLineCapacity) : 1;
  return Math.max(1, Math.min(memberCount, Math.max(sourcePages, translationPages)));
}

export interface DisplayPlanResult {
  alignedBySentence: boolean;
  sourcePages: Array<{ text: string }>;
  translationPages: Array<{ text: string }>;
  assignments: number[];
}

export function buildAlignedChunkDisplayPlan(
  unitIds: string[],
  members: number[]
): DisplayPlanResult | null {
  const groups = captionSession.sentGroups;
  if (!groups) return null;
  const alignedChunks = unitIds.flatMap((unitId) =>
    captionSession.semanticAlignedChunksCache.get(unitId) || []);
  if (!Array.isArray(alignedChunks) || !alignedChunks.length) return null;
  const expectedIds = members.map(String);
  const displayChunks: AlignedChunk[] = [];
  const coveredIds: string[] = [];
  for (const chunk of alignedChunks) {
    const ids = Array.isArray(chunk && chunk.ids) ? chunk.ids.map(String) : [];
    const numericIds = ids.map(Number);
    const cues = numericIds.map((id) => groups[id]).filter(Boolean);
    if (!ids.length || cues.length !== ids.length || !chunk.translation) continue;
    coveredIds.push(...ids);
    displayChunks.push({
      ids,
      cues,
      translation: String(chunk.translation),
      sentenceBoundaryAfter: chunk.sentenceBoundaryAfter === true
    });
  }
  const exactCoverage = coveredIds.length === expectedIds.length &&
    coveredIds.every((id, index) => id === expectedIds[index]);
  if (!exactCoverage || !displayChunks.length) return null;
  const twoLineCapacity = semanticDisplayWidth() * SEMANTIC_TWO_LINE_WIDTH_FACTOR;
  const alignedPlan = alignedChunkDisplayPlan(
    displayChunks,
    settings.showOriginal ? twoLineCapacity : Number.MAX_SAFE_INTEGER,
    settings.showTranslation ? twoLineCapacity : Number.MAX_SAFE_INTEGER,
    (text) => measureDisplayText(text, true),
    (text) => measureDisplayText(text, false),
    settings.targetLang,
    captionSession.cueSourceLang
  );
  if (!alignedPlan.pages.length || alignedPlan.overflow) return null;
  return {
    alignedBySentence: false,
    sourcePages: alignedPlan.pages.map((page) => ({ text: page.source })),
    translationPages: alignedPlan.pages.map((page) => ({ text: page.translation })),
    assignments: members.map((id) => alignedPlan.memberPages[String(id)] || 0)
  };
}

export function cacheSemanticDisplayCluster(
  unitsValue: Array<{ unitId?: string; members?: number[] } | null | undefined>,
  logPages?: boolean
): void {
  const groups = captionSession.sentGroups;
  if (!groups) return;
  const units = (Array.isArray(unitsValue) ? unitsValue : [])
    .map((unit) => ({
      unitId: String((unit && unit.unitId) || ""),
      members: Array.isArray(unit && unit.members) ? unit!.members!.slice() : []
    })).filter((unit) => unit.members.length);
  const members = units.flatMap((unit) => unit.members);
  if (!members.length) return;
  const parts = members.map((id) => groups[id]).filter(Boolean);
  if (!parts.length) return;
  const source = mergeCueTexts(parts);
  const unitTranslations = units.map((unit) =>
    captionSession.transCache.get(groupKey(unit.members[0])) || ""
  );
  const unitSpeakerSwitches = speakerSwitchSeparators(
    units.map((unit) => ({ ids: unit.members })), parts
  );
  const translation = joinTranslatedParts(
    unitTranslations, settings.targetLang, unitSpeakerSwitches
  );
  if (!source || !translation) return;
  const unitIds = units.map((unit) => unit.unitId).filter(Boolean);
  let displayPlan = buildAlignedChunkDisplayPlan(unitIds, members);
  const alignedByChunks = !!displayPlan;
  if (!displayPlan) {
    // Whole-unit safety path for responses without usable aligned chunks and
    // the rare oversized chunk that cannot be locally paginated by its ids.
    const requestedPages = semanticDisplayPageCount(source, translation, members.length);
    displayPlan = semanticDisplayPlan(
      source,
      translation,
      parts.map((part) => part.text),
      requestedPages,
      (text) => measureDisplayText(text, true),
      (text) => measureDisplayText(text, false),
      captionSession.cueSourceLang,
      settings.targetLang
    );
  }
  const sourcePages = displayPlan.sourcePages;
  const translationPages = displayPlan.translationPages;
  if (!sourcePages.length || !translationPages.length) return;
  const pageAssignments = displayPlan.assignments;

  for (let ordinal = 0; ordinal < members.length; ordinal++) {
    const sourcePageIndex = pageAssignments[ordinal] == null ? 0 : pageAssignments[ordinal];
    const translationPageIndex = sourcePages.length > 1
      ? Math.round(sourcePageIndex * (translationPages.length - 1) / (sourcePages.length - 1))
      : 0;
    captionSession.semanticDisplayCache.set(groupKey(members[ordinal]), {
      source: sourcePages[sourcePageIndex].text,
      translation: translationPages[translationPageIndex].text
    });
  }
  if (logPages && sourcePages.length > 1) {
    emitDebug("semantic-display-pages", {
      unitIds,
      members,
      widthPx: semanticDisplayWidth(),
      alignedByChunks,
      alignedBySentence: displayPlan.alignedBySentence,
      memberPages: members.map((id, ordinal) => ({ id, page: pageAssignments[ordinal] || 0 })),
      sourcePages: sourcePages.map((page) => page.text),
      translationPages: translationPages.map((page) => page.text)
    });
  }
  if (logPages && units.length > 1) {
    const first = groups[members[0]];
    const last = groups[members[members.length - 1]];
    emitDebug("semantic-display-smoothed", {
      unitIds,
      members,
      sourceCueIndex: first && first.startIdx,
      durationMs: Math.max(0, Number(last && last.end) - Number(first && first.start)),
      minimumMs: SEMANTIC_MIN_DISPLAY_UNIT_MS
    });
  }
}

export function aiSemanticDisplayUnits(
  fromId?: number,
  toId?: number
): Array<{ unitId: string; members: number[] }> {
  const groups = captionSession.sentGroups;
  if (!groups || !groups.length) return [];
  let start = typeof fromId === "number" && Number.isInteger(fromId) ? Math.max(0, fromId) : 0;
  let end = typeof toId === "number" && Number.isInteger(toId) ? Math.min(groups.length - 1, toId) : groups.length - 1;
  // Expand the slice to include complete boundary units so local clustering
  // never sees a partial unit at either edge.
  if (start > 0) {
    const edgeUnit = captionSession.semanticUnitCache.get(groupKey(start));
    while (edgeUnit && start > 0 && captionSession.semanticUnitCache.get(groupKey(start - 1)) === edgeUnit) {
      start--;
    }
  }
  if (end < groups.length - 1) {
    const edgeUnit = captionSession.semanticUnitCache.get(groupKey(end));
    while (edgeUnit && end < groups.length - 1 && captionSession.semanticUnitCache.get(groupKey(end + 1)) === edgeUnit) {
      end++;
    }
  }
  const units = new Map<string, { unitId: string; members: number[] }>();
  for (let id = start; id <= end; id++) {
    const unitId = captionSession.semanticUnitCache.get(groupKey(id));
    if (!unitId) continue;
    const unit = units.get(unitId) || { unitId, members: [] };
    unit.members.push(id);
    units.set(unitId, unit);
  }
  return Array.from(units.values());
}

export function aiSemanticDisplayClusters(units?: Array<{ unitId: string; members: number[] }>) {
  return semanticDisplayClusters(
    Array.isArray(units) ? units : aiSemanticDisplayUnits(),
    captionSession.sentGroups || [],
    SEMANTIC_MIN_DISPLAY_UNIT_MS
  );
}

export type DisplayErrorValue = VisibleErrorEntry | ExhaustedRegionEntry;

export function aiTranslationErrorState(value: DisplayErrorValue | null | undefined): "error-retrying" | "error" {
  return value && value.retrying ? "error-retrying" : "error";
}

export function aiTranslationErrorText(value: unknown): string {
  const details = aiErrorDescriptor(value);
  const code = [details.code, details.providerCode].filter(Boolean).join(" / ");
  const rawBase = String(t("translationError", "Translation failed [$1]", [code]));
  const base = rawBase.includes("$1") ? rawBase.replace(/\$1/g, () => code) : rawBase;
  // A reasoning model that used its whole output limit gets an actionable
  // hint instead of the provider-level message.
  const message = details.code === "AI_OUTPUT_EXHAUSTED"
    ? String(t("translationErrorOutputExhausted",
      "the model used its whole output limit thinking; turn thinking off in Request parameters (JSON)"))
    : details.code === "AI_PROVIDER_FILTERED"
      ? String(t("translationErrorProviderFiltered",
        "the provider's content filter blocked this passage; another model may translate it"))
      : aiErrorMessage(value, "");
  const summary = message && message !== code ? `${base} — ${message}` : base;
  const errObj = value && typeof value === "object" ? value as Record<string, unknown> : null;
  if (!errObj || !errObj.retrying) return summary;
  const attempt = Number(errObj.retryAttempt);
  const maxAttempts = Number(errObj.retryMaxAttempts);
  let retryLabel: string;
  if (Number.isInteger(attempt) && attempt > 0 &&
      Number.isInteger(maxAttempts) && maxAttempts > 0) {
    const rawRetry = String(t(
      "translationErrorRetryingCount", "Retrying ($1/$2)…",
      [String(attempt), String(maxAttempts)]
    ));
    retryLabel = rawRetry.includes("$1") || rawRetry.includes("$2")
      ? rawRetry.replace(/\$1/g, () => String(attempt)).replace(/\$2/g, () => String(maxAttempts))
      : rawRetry;
  } else {
    retryLabel = String(t("translationErrorRetrying", "Retrying…"));
  }
  return `${summary} · ${retryLabel}`;
}

export function aiUpdateDisplayError(
  regionIndex: number,
  request: { urgent?: boolean; requestStart?: unknown; requestEnd?: unknown } | null | undefined,
  runtimeError: unknown,
  response: Record<string, unknown> | null | undefined
): void {
  const runtimeInfo = runtimeError ? aiErrorDescriptor(runtimeError) : null;
  const responseHasError = !!(response && (response.ok === false || response.errorCode ||
    response.error || response.streamError));
  const responseInfo = responseHasError ? aiErrorDescriptor(response) : null;
  const cancelled = !!(runtimeInfo && runtimeInfo.code === "AI_CANCELLED") ||
    !!(responseInfo && responseInfo.code === "AI_CANCELLED");
  if (request && request.urgent === false) return;
  if (response && response.limitReason === "local-concurrency") return;
  const errors = captionSession.semanticVisibleErrors;
  if (!errors || !Number.isInteger(regionIndex)) return;
  const value = runtimeError || (responseHasError ? response : null);
  if (!value || cancelled) {
    errors.delete(regionIndex);
    return;
  }
  const strictBound = (raw: unknown): number => raw != null && typeof raw !== "boolean" &&
    !(typeof raw === "string" && raw.trim() === "") ? Number(raw) : NaN;
  const details = aiErrorDescriptor(value);
  errors.set(regionIndex, {
    errorCode: details.code,
    providerCode: details.providerCode,
    errorMessage: aiErrorMessage(value, ""),
    // The lines the failed request was for: its error is shown only there.
    start: strictBound(request && request.requestStart),
    end: strictBound(request && request.requestEnd)
  });
}

export function aiRegionIsRetrying(regionIndex: number): boolean {
  if (!Number.isInteger(regionIndex)) return false;
  if (captionSession.semanticExhaustedRegions &&
      captionSession.semanticExhaustedRegions.has(regionIndex)) return false;
  const inflightKey = `dsb:${regionIndex}`;
  if (captionSession.transInflight && captionSession.transInflight.has(inflightKey)) return true;
  if (captionSession.semanticRequestMeta && captionSession.semanticRequestMeta.has(inflightKey)) return true;
  if (captionSession.semanticRequestHolds && captionSession.semanticRequestHolds.has(inflightKey)) return true;
  return false;
}

// The error to show for a visible group: its region gave up for good, or the
// failed request covered this very group. A request's error is never shown at
// a group it was not translating (a real log showed a prefetch failure at
// line 66 painted over a seek target at line 1596).
export function aiDisplayErrorFor(groupIndex: number): DisplayErrorValue | null {
  const group = Number(groupIndex);
  const regionIndex = captionSession.semanticGroupToCommitRegion &&
    captionSession.semanticGroupToCommitRegion[group];
  const exhausted = captionSession.semanticExhaustedRegions &&
    captionSession.semanticExhaustedRegions.get(regionIndex);
  if (exhausted) return exhausted;
  const visible = captionSession.semanticVisibleErrors &&
    captionSession.semanticVisibleErrors.get(regionIndex);
  if (!visible) return null;
  const covers = !Number.isFinite(visible.start) || !Number.isFinite(visible.end) ||
    (group >= visible.start && group <= visible.end);
  if (!covers) return null;
  return aiRegionIsRetrying(regionIndex) ? { ...visible, retrying: true } : visible;
}

const DISPLAY_NEIGHBORHOOD_MARGIN_ATOMS = 64;

export function cacheAiDisplayNeighborhood(changedMembers: number[], logPages?: boolean): void {
  const groups = captionSession.sentGroups;
  const ids = (Array.isArray(changedMembers) ? changedMembers : [])
    .map(Number).filter(Number.isInteger);
  if (!groups || !ids.length) return;
  const changed = new Set(ids);
  let minRaw = ids[0];
  let maxRaw = ids[0];
  for (let i = 1; i < ids.length; i++) {
    if (ids[i] < minRaw) minRaw = ids[i];
    if (ids[i] > maxRaw) maxRaw = ids[i];
  }
  const minId = Math.max(0, minRaw - DISPLAY_NEIGHBORHOOD_MARGIN_ATOMS);
  const maxId = Math.min(groups.length - 1, maxRaw + DISPLAY_NEIGHBORHOOD_MARGIN_ATOMS);
  const cueIndexes = new Set(ids.map((id) =>
    Number(groups[id] && groups[id].startIdx)).filter(Number.isInteger));
  const localUnits = aiSemanticDisplayUnits(minId, maxId);
  const unitById = new Map(localUnits.map((unit) => [unit.unitId, unit]));
  for (const cluster of aiSemanticDisplayClusters(localUnits)) {
    const relevant = cluster.members.some((id) => changed.has(id) ||
      cueIndexes.has(Number(groups[id] && groups[id].startIdx)));
    if (!relevant) continue;
    const units = cluster.unitIds
      .map((unitId) => unitById.get(unitId))
      .filter((unit): unit is { unitId: string; members: number[] } => !!unit);
    cacheSemanticDisplayCluster(units, logPages);
  }
}

export function ensureAiDisplayCached(groupIndex: number): void {
  const group = Number(groupIndex);
  if (!Number.isInteger(group) || group < 0 || !captionSession.sentGroups) return;
  const key = groupKey(group);
  if (captionSession.semanticDisplayCache.has(key) || !captionSession.semanticUnitCache.has(key)) return;
  cacheAiDisplayNeighborhood([group], false);
}

export function repaintActiveAiTranslation(): void {
  if (manualTranslationSelected()) {
    if (captionSession.cueList) cueTick();
    return;
  }
  const activeTranslation = captionSession.activeGroupIdx >= 0
    ? captionSession.transCache.get(groupKey(captionSession.activeGroupIdx)) : "";
  if (!activeTranslation || captionSession.activeCueIdx < 0 || !captionSession.cueList) {
    if (captionSession.activeGroupIdx >= 0 && captionSession.activeCueIdx >= 0 && captionSession.cueList) {
      const source = sourceForDisplayedCue(
        captionSession.activeCueIdx, captionSession.cueList[captionSession.activeCueIdx]
      );
      if (typeof setOriginal === "function") setOriginal(source);
      const displayError = aiDisplayErrorFor(captionSession.activeGroupIdx);
      if (displayError) {
        setTranslation(aiTranslationErrorText(displayError), source, aiTranslationErrorState(displayError));
        return;
      }
      armPendingTranslationIndicator(captionSession.activeGroupIdx);
    }
    return;
  }
  ensureAiDisplayCached(captionSession.activeGroupIdx);
  const activeSource = sourceForDisplayedCue(
    captionSession.activeCueIdx, captionSession.cueList[captionSession.activeCueIdx]
  );
  const activeDisplay = captionSession.semanticDisplayCache.get(groupKey(captionSession.activeGroupIdx));
  setOriginal(activeSource);
  setTranslation((activeDisplay && activeDisplay.translation) || activeTranslation, activeSource);
}

export function rebuildAiDisplayCache(repaint?: boolean): void {
  captionSession.semanticDisplayCache.clear();
  captionSession.semanticLayoutWidth = semanticDisplayWidth();
  if (!captionSession.sentGroups) return;
  // Lazily paginate only the active neighborhood on resize/slider frames;
  // off-screen clusters paginate on demand via ensureAiDisplayCached().
  if (captionSession.activeGroupIdx >= 0) {
    const start = Math.max(0, captionSession.activeGroupIdx - 32);
    const end = Math.min(captionSession.sentGroups.length - 1, captionSession.activeGroupIdx + 32);
    const neighborhood: number[] = [];
    for (let id = start; id <= end; id++) {
      if (captionSession.semanticUnitCache.has(groupKey(id))) neighborhood.push(id);
    }
    if (neighborhood.length) cacheAiDisplayNeighborhood(neighborhood, false);
  }
  const awaitingFirstPaint = typeof aiLedgerAwaitingFirstPaint === "function" &&
    aiLedgerAwaitingFirstPaint();
  if (repaint && !awaitingFirstPaint && captionSession.activeCueIdx >= 0 &&
      captionSession.activeGroupIdx >= 0 && captionSession.cueList) {
    const cue = captionSession.cueList[captionSession.activeCueIdx];
    const source = sourceForDisplayedCue(captionSession.activeCueIdx, cue);
    const display = captionSession.semanticDisplayCache.get(groupKey(captionSession.activeGroupIdx));
    const translation = (display && display.translation) ||
      captionSession.transCache.get(groupKey(captionSession.activeGroupIdx));
    setOriginal(source);
    if (translation) setTranslation(translation, source);
  }
}

// Coalesce live slider/font/layout changes to one rebuild per animation
// frame. Measuring the connected overlay keeps pagination in lockstep with
// its real content width instead of a separately estimated percentage.
export function scheduleAiDisplayReflow(repaint?: boolean): void {
  if (repaint !== false) captionSession.semanticReflowRepaint = true;
  if (captionSession.semanticReflowFrame != null) return;
  captionSession.semanticReflowFrame = requestAnimationFrame(() => {
    const shouldRepaint = captionSession.semanticReflowRepaint;
    captionSession.semanticReflowFrame = null;
    captionSession.semanticReflowRepaint = false;
    rebuildAiDisplayCache(shouldRepaint);
  });
}

export function observeSemanticLayout(): void {
  if (captionSession.semanticResizeObserver) captionSession.semanticResizeObserver.disconnect();
  captionSession.semanticResizeObserver = null;
  if (typeof ResizeObserver !== "function" || !uiDom.overlay) return;
  captionSession.semanticResizeObserver = new ResizeObserver(() => {
    const width = semanticDisplayWidth();
    if (!captionSession.semanticLayoutWidth || width !== captionSession.semanticLayoutWidth) {
      scheduleAiDisplayReflow(true);
    }
  });
  captionSession.semanticResizeObserver.observe(uiDom.overlay);
}

export function maybeReflowSemanticDisplay(): void {
  if (!captionSession.semanticUnitCache.size) return;
  // Once ResizeObserver is attached and layout width is initialized, width
  // changes arrive via ResizeObserver/resize/fullscreenchange without polling
  // clientWidth at 60 FPS inside cueTick().
  if (captionSession.semanticLayoutWidth && captionSession.semanticResizeObserver) return;
  const width = semanticDisplayWidth();
  if (!captionSession.semanticLayoutWidth || width !== captionSession.semanticLayoutWidth) {
    scheduleAiDisplayReflow(true);
  }
}
