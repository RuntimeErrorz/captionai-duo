// Pixel-aware subtitle display and pagination helpers.

import { parseFiniteNumber } from "./core.ts";
import { mergeTimedCueTexts } from "./cues.ts";
import { joinTranslatedParts, speakerSwitchSeparators } from "./translation.ts";
import type { CueGroup, CueItem } from "./types.ts";

const SEMANTIC_DISPLAY_CONTIGUITY_TOLERANCE_MS = 80;
// Match the hard timing boundary used by the content semantic timeline.
// Semantic ownership can smooth a short raw-cue hole, but it must not keep
// a completed caption visible through a real pause.
const SEMANTIC_DISPLAY_MAX_CUE_GAP_MS = 4000;

export function resolveFullscreenState(
  nativeApiAvailable: unknown,
  fullscreenElement: unknown,
  playerClassFullscreen: unknown
): boolean {
  // YouTube may remove its class after fullscreenchange; native state is authoritative.
  return nativeApiAvailable ? !!fullscreenElement : !!playerClassFullscreen;
}

export interface AlignedDisplayPage {
  source: string;
  translation: string;
  ids: string[];
  chunkCount: number;
  splitChunk?: boolean;
}

export interface DisplayTextSlice {
  text: string;
  start: number;
  end: number;
}

export function alignedChunkDisplayPlan(
  chunksValue: unknown,
  maxSourceWidthValue: unknown,
  maxTranslationWidthValue: unknown,
  measureSource?: ((text: string) => number) | null,
  measureTranslation?: ((text: string) => number) | null,
  targetLang?: unknown,
  sourceLocale?: unknown
): { pages: AlignedDisplayPage[]; memberPages: Record<string, number>; overflow: boolean } {
  const chunks = (Array.isArray(chunksValue) ? chunksValue : []).map((raw) => {
    const chunk = (raw || {}) as {
      ids?: unknown[];
      cues?: CueItem[];
      source?: unknown;
      translation?: unknown;
      sentenceBoundaryAfter?: boolean;
    };
    return {
      ids: Array.isArray(chunk.ids) ? chunk.ids.map(String) : [],
      cues: Array.isArray(chunk.cues) ? chunk.cues.filter(Boolean) : [],
      source: String(chunk.source || "").trim(),
      translation: String(chunk.translation || "").trim(),
      sentenceBoundaryAfter: chunk.sentenceBoundaryAfter === true
    };
  }).filter((chunk) => chunk.ids.length && chunk.translation);
  if (!chunks.length) return { pages: [], memberPages: {}, overflow: false };
  const sourceLimit = Math.max(1, Number(maxSourceWidthValue) || 1);
  const translationLimit = Math.max(1, Number(maxTranslationWidthValue) || 1);
  const sourceMeasure = typeof measureSource === "function"
    ? (text: string) => Math.max(0, Number(measureSource(text)) || 0)
    : (text: string) => String(text).length;
  const translationMeasure = typeof measureTranslation === "function"
    ? (text: string) => Math.max(0, Number(measureTranslation(text)) || 0)
    : (text: string) => String(text).length;
  const textFor = (pageChunks: typeof chunks) => {
    const cues = pageChunks.flatMap((chunk) => chunk.cues);
    const source = cues.length
      ? mergeTimedCueTexts(cues)
      : pageChunks.map((chunk) => chunk.source).filter(Boolean).join(" ").trim();
    const speakerSwitches = speakerSwitchSeparators(pageChunks, cues);
    const translation = joinTranslatedParts(pageChunks, targetLang, speakerSwitches);
    return { source, translation };
  };
  const memberPages: Record<string, number> = {};
  const pages: AlignedDisplayPage[] = [];
  let current: typeof chunks = [];
  const flushCurrent = () => {
    if (!current.length) return;
    const page = pages.length;
    const text = textFor(current);
    const ids = current.flatMap((chunk) => chunk.ids);
    for (const id of ids) memberPages[id] = page;
    pages.push({ ...text, ids, chunkCount: current.length });
    current = [];
  };

  const splitOversizedChunk = (chunk: (typeof chunks)[number]): AlignedDisplayPage[] | null => {
    if (chunk.ids.length < 2) return null;
    const text = textFor([chunk]);
    const sourceWidth = sourceMeasure(text.source);
    const translationWidth = translationMeasure(text.translation);
    const minimumPages = Math.max(2,
      Math.ceil(sourceWidth / sourceLimit),
      Math.ceil(translationWidth / translationLimit));
    const maximumPages = chunk.ids.length;
    const memberTexts = chunk.cues.length === chunk.ids.length
      ? chunk.cues.map((cue) => String(cue && cue.text || ""))
      : Array.from({ length: chunk.ids.length }, () => "x");
    let previousWorst = Infinity;
    for (let requested = Math.min(maximumPages, minimumPages);
         requested <= maximumPages; requested++) {
      const localPlan = semanticDisplayPlan(
        text.source,
        text.translation,
        memberTexts,
        requested,
        sourceMeasure,
        translationMeasure,
        sourceLocale,
        targetLang
      );
      const sourcePages = localPlan.sourcePages;
      const translationPages = localPlan.translationPages;
      const pageCount = Math.max(sourcePages.length, translationPages.length);
      if (pageCount < 2) continue;
      const localPages: AlignedDisplayPage[] = Array.from({ length: pageCount }, (_value, page) => {
        const sourcePage = sourcePages.length <= 1 ? 0
          : Math.round(page * (sourcePages.length - 1) / (pageCount - 1));
        const translationPage = translationPages.length <= 1 ? 0
          : Math.round(page * (translationPages.length - 1) / (pageCount - 1));
        return {
          source: (sourcePages[sourcePage] && sourcePages[sourcePage].text) || text.source,
          translation: (translationPages[translationPage] &&
            translationPages[translationPage].text) || text.translation,
          ids: [],
          chunkCount: 1,
          splitChunk: true
        };
      });
      for (let ordinal = 0; ordinal < chunk.ids.length; ordinal++) {
        const sourcePage = Number(localPlan.assignments[ordinal]);
        const page = sourcePages.length > 1 && Number.isInteger(sourcePage)
          ? Math.round(sourcePage * (pageCount - 1) / (sourcePages.length - 1))
          : Math.min(pageCount - 1,
            Math.floor(ordinal * pageCount / chunk.ids.length));
        localPages[page].ids.push(chunk.ids[ordinal]);
      }
      if (localPages.some((page) => !page.ids.length)) continue;
      const worstRatio = localPages.reduce((worst, page) => Math.max(
        worst,
        sourceMeasure(page.source) / sourceLimit,
        translationMeasure(page.translation) / translationLimit
      ), 0);
      if (worstRatio <= 1) return localPages;
      if (worstRatio >= previousWorst - 1e-6) break;
      previousWorst = worstRatio;
    }
    return null;
  };

  for (const chunk of chunks) {
    const chunkText = textFor([chunk]);
    const chunkOverflows = sourceMeasure(chunkText.source) > sourceLimit ||
      translationMeasure(chunkText.translation) > translationLimit;
    if (chunkOverflows) {
      flushCurrent();
      const splitPages = splitOversizedChunk(chunk);
      if (splitPages) {
        for (const splitPage of splitPages) {
          const page = pages.length;
          for (const id of splitPage.ids) memberPages[id] = page;
          pages.push(splitPage);
        }
      } else {
        const page = pages.length;
        for (const id of chunk.ids) memberPages[id] = page;
        pages.push({ ...chunkText, ids: chunk.ids.slice(), chunkCount: 1 });
      }
      continue;
    }
    const candidate = [...current, chunk];
    const candidateText = textFor(candidate);
    const candidateOverflows = sourceMeasure(candidateText.source) > sourceLimit ||
      translationMeasure(candidateText.translation) > translationLimit;
    if (current.length && candidateOverflows) flushCurrent();
    current.push(chunk);
  }
  flushCurrent();

  const overflow = pages.some((page) =>
    sourceMeasure(page.source) > sourceLimit ||
    translationMeasure(page.translation) > translationLimit
  );
  return { pages, memberPages, overflow };
}

interface TextRange {
  start: number;
  end: number;
}

function mergeDisplayProtectedRanges(rangesValue: TextRange[]): TextRange[] {
  const ranges = (Array.isArray(rangesValue) ? rangesValue : [])
    .filter((range) => Number.isInteger(range && range.start) &&
      Number.isInteger(range && range.end) && range.end > range.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: TextRange[] = [];
  for (const range of ranges) {
    const previous = merged[merged.length - 1];
    if (previous && range.start <= previous.end) {
      previous.end = Math.max(previous.end, range.end);
      continue;
    }
    merged.push({ start: range.start, end: range.end });
  }
  return merged;
}

// Mark lexical spans whose internal punctuation or whitespace is not a safe
// display-page boundary. These are shapes, not phrase/name exceptions.
function displayProtectedRanges(value: unknown): TextRange[] {
  const text = String(value || "");
  const patterns = [
    // URLs and email addresses.
    /\b(?:https?:\/\/|www\.)[^\s]+|\b[\p{L}\p{N}.%_+\-]+@[\p{L}\p{N}.\-]+\.[\p{L}]{2,}\b/giu,
    // Initial/acronym chains plus an optional proper-name word:
    // J.D. Vance, J. D. Vance, U.S. Government, Ph.D.
    // Keep each dotted token to initial/abbreviation shape (1 letter, or
    // capital + 1 letter, or 2 capitals) so short sentences like "Yes. No."
    // are never merged into one protected span.
    /(?:\b(?:\p{L}\.|\p{Lu}\p{Ll}\.|\p{Lu}{2}\.)\s*){2,}(?:\p{Lu}[\p{L}\p{M}'’\-]+)?/gu,
    // Undotted initialisms followed by a capitalized name/title.
    /\b\p{Lu}{2,}\s+\p{Lu}[\p{L}\p{M}'’\-]+/gu,
    // Decimal numbers, times, dates and versions.
    /\bv?[+\-]?\p{N}+(?:[.,:/\-]\p{N}+)+(?:[%°]|\p{L}+)?/giu,
    // An ellipsis is one punctuation token, not several sentence endings.
    /\.{2,}|…+/g
  ];
  const ranges: TextRange[] = [];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const idx = match.index ?? 0;
      ranges.push({ start: idx, end: idx + match[0].length });
    }
  }
  return mergeDisplayProtectedRanges(ranges);
}

function displayBoundaryIsProtected(position: number, ranges: TextRange[]): boolean {
  return ranges.some((range) => position > range.start && position < range.end);
}

const DISPLAY_SEGMENTERS = new Map<string, Intl.Segmenter>();

function cachedDisplaySegmenter(
  locale: unknown,
  granularity: "grapheme" | "word" | "sentence"
): Intl.Segmenter | null {
  if (typeof Intl !== "object" || typeof Intl.Segmenter !== "function") return null;
  const normalizedLocale = typeof locale === "string"
    ? locale.trim().replace(/_/g, "-") : "";
  const key = `${normalizedLocale}|${granularity}`;
  let segmenter = DISPLAY_SEGMENTERS.get(key);
  if (!segmenter) {
    if (DISPLAY_SEGMENTERS.size >= 16) {
      const oldest = DISPLAY_SEGMENTERS.keys().next().value;
      if (oldest !== undefined) DISPLAY_SEGMENTERS.delete(oldest);
    }
    try {
      segmenter = new Intl.Segmenter(normalizedLocale || undefined, { granularity });
    } catch (_e) {
      try {
        segmenter = new Intl.Segmenter(undefined, { granularity });
      } catch (_fallbackErr) {
        return null;
      }
    }
    DISPLAY_SEGMENTERS.set(key, segmenter);
  }
  return segmenter;
}

function displaySegmentBoundaries(
  text: string,
  locale: unknown,
  granularity: "grapheme" | "word" | "sentence",
  getBoundary: (segment: Intl.SegmentData, end: number) => number
): Set<number> | null {
  const segmenter = cachedDisplaySegmenter(locale, granularity);
  if (!segmenter) return null;
  try {
    const boundaries = new Set<number>();
    const segments = segmenter.segment(text);
    for (const segment of segments) {
      const end = getBoundary(segment, segment.index + segment.segment.length);
      if (end > 0 && end < text.length) boundaries.add(end);
    }
    return boundaries;
  } catch (_e) {
    return null;
  }
}

function displaySentenceBoundaries(text: string, locale: unknown): Set<number> | null {
  return displaySegmentBoundaries(text, locale, "sentence", (segment, end) => {
    while (end > segment.index && /\s/.test(text[end - 1])) end--;
    return end;
  });
}

function displayWordBoundaries(text: string, locale: unknown): Set<number> | null {
  return displaySegmentBoundaries(text, locale, "word",
    (segment, end) => segment.isWordLike === false ? 0 : end);
}

function displayGraphemeBoundaries(text: string, locale: unknown): Set<number> | null {
  return displaySegmentBoundaries(text, locale, "grapheme", (_segment, end) => end);
}

// Pixel-aware safety pagination for responses without aligned model chunks
// and for the interior of a single oversized chunk. Locale-aware sentence,
// clause and word boundaries are the safe choices. Grapheme boundaries are
// admitted only when there are too few safe points to make the requested
// pages. Lexical protected spans are never split to balance widths.
export function splitTextForDisplay(
  value: unknown,
  pageCount: unknown,
  measureText?: ((text: string) => number) | null,
  locale?: unknown
): DisplayTextSlice[] {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  const requested = Math.max(1, Math.floor(Number(pageCount) || 1));
  if (!text || requested === 1) return text ? [{ text, start: 0, end: text.length }] : [];
  const measure = typeof measureText === "function"
    ? (part: string) => Math.max(0, Number(measureText(part)) || 0)
    : (part: string) => part.length;
  const safeCandidates: Array<{ at: number; penalty: number }> = [];
  const emergencyCandidates: Array<{ at: number; penalty: number }> = [];
  const terminal = /[.!?…。！？]/;
  const clause = /[,;:，；：、]/;
  const cjk = /[\u2e80-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;
  const lexical = /[\p{L}\p{M}\p{N}]/u;
  const protectedRanges = displayProtectedRanges(text);
  const sentenceBoundaries = displaySentenceBoundaries(text, locale);
  const wordBoundaries = displayWordBoundaries(text, locale);
  const graphemeBoundaries = displayGraphemeBoundaries(text, locale);
  for (let i = 1; i < text.length; i++) {
    if (displayBoundaryIsProtected(i, protectedRanges)) continue;
    const prev = text[i - 1];
    const next = text[i];
    let penalty: number | null = null;
    if (sentenceBoundaries && sentenceBoundaries.has(i)) penalty = 0;
    else if (terminal.test(prev)) penalty = sentenceBoundaries ? 0.28 : 0;
    else if (clause.test(prev)) penalty = 0.12;
    else if (/\s/.test(prev)) {
      const last = safeCandidates[safeCandidates.length - 1];
      if (last && last.at === i - 1) continue;
      penalty = 0.42;
    } else if (wordBoundaries && wordBoundaries.has(i) &&
        lexical.test(prev) && lexical.test(next)) penalty = 0.62;
    else if (!wordBoundaries && cjk.test(prev) && cjk.test(next)) penalty = 0.62;
    if (penalty == null) {
      if (graphemeBoundaries && graphemeBoundaries.has(i)) {
        emergencyCandidates.push({ at: i, penalty: 2.2 });
      }
      continue;
    }
    const left = text.slice(0, i).trimEnd();
    const lastWord = (left.match(/([A-Za-z']+)$/) || [])[1];
    if (lastWord && /^(?:a|an|the|on|in|at|to|of|for|from|with|by|and|or|but|as)$/i.test(lastWord)) {
      penalty += 1.4;
    }
    safeCandidates.push({ at: i, penalty });
  }
  const candidates = safeCandidates.length >= requested - 1
    ? safeCandidates
    : [...safeCandidates, ...emergencyCandidates].sort((a, b) => a.at - b.at);
  if (candidates.length < requested - 1) {
    return [{ text, start: 0, end: text.length }];
  }

  const pages: DisplayTextSlice[] = [];
  let start = 0;
  for (let page = 0; page < requested - 1; page++) {
    const pagesLeft = requested - page;
    const available = candidates.filter((candidate) => candidate.at > start);
    if (available.length < pagesLeft - 1) break;
    const target = Math.max(1, measure(text.slice(start)) / pagesLeft);
    let best: { at: number; penalty: number; score: number } | null = null;
    let fallbackBest: { at: number; penalty: number; score: number } | null = null;
    for (let i = 0; i < available.length; i++) {
      const candidate = available[i];
      const afterCount = available.length - i - 1;
      if (afterCount < pagesLeft - 2) continue;
      const width = measure(text.slice(start, candidate.at).trim());
      const ratio = width / target;
      const score = Math.abs(1 - ratio) + candidate.penalty;
      if (!fallbackBest || score < fallbackBest.score) fallbackBest = { ...candidate, score };
      if (ratio < 0.32 || ratio > 1.75) continue;
      if (!best || score < best.score) best = { ...candidate, score };
    }
    const chosen = best || fallbackBest || available[Math.max(0, available.length - (pagesLeft - 1))];
    let end = chosen.at;
    while (end > start && /\s/.test(text[end - 1])) end--;
    if (end <= start) break;
    pages.push({ text: text.slice(start, end).trim(), start, end });
    start = chosen.at;
    while (start < text.length && /\s/.test(text[start])) start++;
  }
  if (start < text.length) pages.push({ text: text.slice(start).trim(), start, end: text.length });
  return pages.filter((page) => page.text);
}

function sentenceSlicesForDisplay(value: unknown, locale: unknown): { text: string; slices: DisplayTextSlice[] } {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  if (!text) return { text, slices: [] };
  const protectedRanges = displayProtectedRanges(text);
  const sentenceSegmenter = cachedDisplaySegmenter(locale, "sentence");
  if (sentenceSegmenter) {
    try {
      const slices: DisplayTextSlice[] = [];
      const segments = sentenceSegmenter.segment(text);
      let start = 0;
      for (const segment of segments) {
        const rawEnd = segment.index + segment.segment.length;
        let end = rawEnd;
        while (end > start && /\s/.test(text[end - 1])) end--;
        // ICU can still expose an abbreviation boundary for an unfamiliar
        // name. Join adjacent sentence segments when that boundary lies
        // inside a protected lexical span.
        if (rawEnd < text.length && displayBoundaryIsProtected(end, protectedRanges)) {
          continue;
        }
        let trimmedStart = start;
        while (trimmedStart < end && /\s/.test(text[trimmedStart])) trimmedStart++;
        if (end > trimmedStart) {
          slices.push({ text: text.slice(trimmedStart, end), start: trimmedStart, end });
        }
        start = rawEnd;
      }
      if (slices.length) return { text, slices };
    } catch (_e) { /* fall through to punctuation scanner */ }
  }
  const slices: DisplayTextSlice[] = [];
  let start = 0;
  const closing = /["'”’」』》】)）\]]/;
  for (let i = 0; i < text.length; i++) {
    if (!/[.!?…。！？]/.test(text[i])) continue;
    let end = i + 1;
    if (displayBoundaryIsProtected(end, protectedRanges)) continue;
    while (end < text.length && closing.test(text[end])) end++;
    const part = text.slice(start, end).trim();
    if (part) {
      const trimmedStart = start + (text.slice(start, end).match(/^\s*/) || [""])[0].length;
      slices.push({ text: part, start: trimmedStart, end });
    }
    start = end;
    while (start < text.length && /\s/.test(text[start])) start++;
    i = start - 1;
  }
  if (start < text.length) {
    const part = text.slice(start).trim();
    if (part) slices.push({ text: part, start, end: text.length });
  }
  return { text, slices };
}

function pagesFromSentenceSlices(
  text: string,
  slices: DisplayTextSlice[],
  pageCount: number
): DisplayTextSlice[] {
  const pages: DisplayTextSlice[] = [];
  let from = 0;
  for (let page = 0; page < pageCount; page++) {
    const remainingSlices = slices.length - from;
    const remainingPages = pageCount - page;
    const take = page === pageCount - 1
      ? remainingSlices
      // Keep early, already-completed sentences aligned one-for-one and put
      // surplus source fragments into later pages. Models often join a final
      // incomplete source tail to the preceding translated sentence; round()
      // incorrectly pulled that preceding source sentence onto the old page.
      : Math.max(1, Math.floor(remainingSlices / remainingPages));
    const to = Math.min(slices.length, from + take);
    const start = slices[from].start;
    const end = slices[to - 1].end;
    pages.push({ text: text.slice(start, end).trim(), start, end });
    from = to;
  }
  return pages;
}

// Paginate both languages by sentence order, not by their unrelated glyph
// widths. This keeps a source sentence and its translation on the same page
// even when fullscreen font metrics make Chinese wrap very differently.
export function splitAlignedSentencesForDisplay(
  sourceValue: unknown,
  translationValue: unknown,
  pageCount: unknown,
  sourceLocale?: unknown,
  targetLocale?: unknown
): { sourcePages: DisplayTextSlice[]; translationPages: DisplayTextSlice[] } | null {
  const count = Math.max(1, Math.floor(Number(pageCount) || 1));
  const source = sentenceSlicesForDisplay(sourceValue, sourceLocale);
  const translation = sentenceSlicesForDisplay(translationValue, targetLocale);
  if (count <= 1 || source.slices.length < count || translation.slices.length < count) {
    return null;
  }
  return {
    sourcePages: pagesFromSentenceSlices(source.text, source.slices, count),
    translationPages: pagesFromSentenceSlices(translation.text, translation.slices, count)
  };
}

// Assign each timed cue/member to a display page. A member can straddle a
// sentence boundary and therefore overlap two pages. Once the earlier page
// has been shown by the preceding member, advance the straddling member to
// the later page. The minimum-page rule also guarantees that no generated
// page is left with zero members when pages <= members.
export function displayPageAssignments(
  pages: DisplayTextSlice[],
  ranges: Array<Partial<TextRange>>
): number[] {
  if (!Array.isArray(pages) || !pages.length || !Array.isArray(ranges)) return [];
  const assignments: number[] = [];
  let previousPage = 0;
  for (let ordinal = 0; ordinal < ranges.length; ordinal++) {
    const range = ranges[ordinal] || {};
    const start = Number(range.start);
    const end = Number(range.end);
    const safeStart = Number.isFinite(start) ? start : 0;
    const safeEnd = Number.isFinite(end) && end > safeStart ? end : safeStart + 1;
    const anchor = safeStart + (safeEnd - safeStart) * 0.24;
    const overlaps: number[] = [];
    for (let page = 0; page < pages.length; page++) {
      if (safeEnd > Number(pages[page].start) && safeStart < Number(pages[page].end)) {
        overlaps.push(page);
      }
    }
    let selected = pages.findIndex((page) => anchor >= Number(page.start) && anchor < Number(page.end));
    if (selected < 0) selected = Math.min(pages.length - 1,
      Math.floor(ordinal * pages.length / Math.max(1, ranges.length)));
    if (overlaps.length > 1 && ordinal > 0) {
      const later = overlaps.find((page) => page > previousPage);
      if (later != null && overlaps.includes(previousPage)) selected = later;
    }
    const minimumPage = Math.max(0, pages.length - (ranges.length - ordinal));
    selected = Math.max(previousPage, minimumPage, selected);
    selected = Math.min(pages.length - 1, selected);
    assignments.push(selected);
    previousPage = selected;
  }
  return assignments;
}

function findDisplayNeedleFrom(lowerSource: string, lowerNeedle: string, searchFrom: number): number {
  const startAt = Math.max(0, Math.min(lowerSource.length, Number(searchFrom) || 0));
  let pos = lowerSource.indexOf(lowerNeedle, startAt);
  if (pos < 0) return -1;
  const wordLike = /^[\p{L}\p{N}]/u.test(lowerNeedle) && /[\p{L}\p{N}]$/u.test(lowerNeedle);
  if (!wordLike) return pos;
  const firstMatch = pos;
  while (pos >= 0) {
    const before = pos > 0 ? lowerSource[pos - 1] : "";
    const after = pos + lowerNeedle.length < lowerSource.length
      ? lowerSource[pos + lowerNeedle.length] : "";
    if ((!before || !/[\p{L}\p{N}]/u.test(before)) && (!after || !/[\p{L}\p{N}]/u.test(after))) {
      return pos;
    }
    pos = lowerSource.indexOf(lowerNeedle, pos + 1);
  }
  return firstMatch;
}

function sourceRangeForDisplayMember(
  sourceValue: unknown,
  memberText: unknown,
  ordinal: number,
  memberCount: number,
  searchFrom: number
): TextRange {
  const source = String(sourceValue || "").replace(/\s+/g, " ").trim();
  const needle = String(memberText || "").replace(/\s+/g, " ").trim();
  if (needle) {
    const at = findDisplayNeedleFrom(
      source.toLocaleLowerCase(), needle.toLocaleLowerCase(), searchFrom
    );
    if (at >= 0) return { start: at, end: at + needle.length };
  }
  const count = Math.max(1, Number(memberCount) || 1);
  const start = Math.round(source.length * (Number(ordinal) || 0) / count);
  const end = Math.max(start + 1,
    Math.round(source.length * ((Number(ordinal) || 0) + 1) / count));
  return { start, end };
}

// Production display pipeline in one pure function. Keeping sentence
// alignment, fallback pagination, source-range discovery and cue-to-page
// assignment together lets tests exercise the exact behavior used by the
// content script rather than reimplementing pieces of it in test code.
export function semanticDisplayPlan(
  sourceValue: unknown,
  translationValue: unknown,
  memberTexts: unknown,
  pageCount: unknown,
  measureSource?: ((text: string) => number) | null,
  measureTranslation?: ((text: string) => number) | null,
  sourceLocale?: unknown,
  targetLocale?: unknown
) {
  const source = String(sourceValue || "").replace(/\s+/g, " ").trim();
  const translation = String(translationValue || "").replace(/\s+/g, " ").trim();
  const members = Array.isArray(memberTexts) ? memberTexts.map(String) : [];
  const requested = Math.max(1, Math.min(members.length || 1, Math.floor(Number(pageCount) || 1)));
  const aligned = splitAlignedSentencesForDisplay(
    source, translation, requested, sourceLocale, targetLocale
  );
  const sourcePages = aligned ? aligned.sourcePages
    : splitTextForDisplay(source, requested, measureSource, sourceLocale);
  const translationPages = aligned ? aligned.translationPages
    : splitTextForDisplay(translation, requested, measureTranslation, targetLocale);
  let searchFrom = 0;
  const ranges = members.map((text, ordinal) => {
    const range = sourceRangeForDisplayMember(source, text, ordinal, members.length, searchFrom);
    if (range.end > searchFrom) searchFrom = range.end;
    return range;
  });
  const assignments = displayPageAssignments(sourcePages, ranges);
  return {
    alignedBySentence: !!aligned,
    sourcePages,
    translationPages,
    ranges,
    assignments
  };
}

export function shouldBridgeSemanticCueGap(
  previous: Partial<CueGroup> | null | undefined,
  next: Partial<CueGroup> | null | undefined,
  timeMs: unknown,
  previousUnit: unknown,
  nextUnit: unknown,
  semanticBoundaryOpen: unknown
): boolean {
  if (!previous || !next || !previousUnit || previousUnit !== nextUnit ||
      semanticBoundaryOpen !== true) return false;
  const time = parseFiniteNumber(timeMs);
  const previousEnd = parseFiniteNumber(previous.end);
  const nextStart = parseFiniteNumber(next.start);
  if (![time, previousEnd, nextStart].every(Number.isFinite)) return false;
  const gap = nextStart - previousEnd;
  return gap >= 0 && gap < SEMANTIC_DISPLAY_MAX_CUE_GAP_MS &&
    time >= previousEnd && time < nextStart;
}

// AI semantic boundaries describe meaning, not how long a player will keep a
// subtitle on screen. A trailing semantic unit can therefore receive only a
// few frames when it occupies the end of an overlapping YouTube cue.
// Adjacent units from one continuous raw caption form a display continuity
// island even when neither unit is short; checking the two boundary atoms
// still prevents a real timed gap or hard boundary from being bridged.
// Translation/cache ownership stays unchanged; this is only a display plan.
export function semanticDisplayClusters(
  unitsValue: unknown,
  groupsValue: unknown,
  minVisibleMsValue: unknown
) {
  const groups = (Array.isArray(groupsValue) ? groupsValue : []) as Partial<CueGroup>[];
  const minimum = Math.max(0, parseFiniteNumber(minVisibleMsValue) || 0);
  const units = (Array.isArray(unitsValue) ? unitsValue : [])
    .map((raw) => {
      const unit = (raw || {}) as { unitId?: unknown; members?: unknown[] };
      const members = Array.from(new Set((Array.isArray(unit.members)
        ? unit.members : []).map(parseFiniteNumber).filter(Number.isInteger))).sort((a, b) => a - b);
      return { unitId: String(unit.unitId || ""), members };
    })
    .filter((unit) => unit.members.length)
    .sort((a, b) => a.members[0] - b.members[0]);

  const cueIndexFor = (members: number[]): number | null => {
    let cueIndex: number | null = null;
    for (const id of members) {
      const group = groups[id];
      const value = parseFiniteNumber(group && group.startIdx);
      if (!Number.isInteger(value)) return null;
      if (cueIndex == null) cueIndex = value;
      else if (cueIndex !== value) return null;
    }
    return cueIndex;
  };
  const durationFor = (members: number[]): number => {
    if (!members.length) return Number.POSITIVE_INFINITY;
    const first = groups[members[0]];
    const last = groups[members[members.length - 1]];
    const start = parseFiniteNumber(first && first.start);
    const end = parseFiniteNumber(last && last.end);
    return Number.isFinite(start) && Number.isFinite(end)
      ? Math.max(0, end - start) : Number.POSITIVE_INFINITY;
  };
  const canJoin = (left: { members: number[] }, right: { members: number[] }): boolean => {
    const leftLast = left.members[left.members.length - 1];
    const rightFirst = right.members[0];
    if (leftLast + 1 !== rightFirst) return false;
    const previous = groups[leftLast];
    const next = groups[rightFirst];
    if (!previous || !next || previous.hardAfter === true) return false;
    const previousEnd = parseFiniteNumber(previous.end);
    const nextStart = parseFiniteNumber(next.start);
    if (![previousEnd, nextStart].every(Number.isFinite)) return false;
    // Atom construction normally makes adjacent boundaries exact. Allow a
    // small rounding or overlap tolerance, but never bridge a real pause.
    const gap = nextStart - previousEnd;
    return gap >= -SEMANTIC_DISPLAY_CONTIGUITY_TOLERANCE_MS &&
      gap <= SEMANTIC_DISPLAY_CONTIGUITY_TOLERANCE_MS;
  };

  const clusters: Array<{ unitIds: string[]; members: number[]; cueIndex: number | null }> = [];
  for (const unit of units) {
    const next = {
      unitIds: [unit.unitId],
      members: unit.members.slice(),
      cueIndex: cueIndexFor(unit.members)
    };
    const previous = clusters[clusters.length - 1];
    const sameRawCue = previous && previous.cueIndex != null && next.cueIndex != null &&
      previous.cueIndex === next.cueIndex;
    if (previous && canJoin(previous, next) &&
        (sameRawCue || durationFor(previous.members) < minimum ||
          durationFor(next.members) < minimum)) {
      previous.unitIds.push(...next.unitIds);
      previous.members.push(...next.members);
      previous.cueIndex = sameRawCue ? previous.cueIndex : null;
    } else {
      clusters.push(next);
    }
  }
  return clusters.map((cluster) => ({
    unitIds: cluster.unitIds,
    members: cluster.members,
    cueIndex: cluster.cueIndex,
    durationMs: durationFor(cluster.members),
    smoothed: cluster.unitIds.length > 1
  }));
}

export interface VisibleElementLike {
  isConnected?: boolean;
  closest?: (selector: string) => unknown;
  getBoundingClientRect?: () => { width: number; height: number } | null;
}

export function isVisibleElementBox(el: VisibleElementLike | null | undefined): boolean {
  if (!el || el.isConnected === false) return false;
  if (typeof el.closest === "function" && el.closest("[hidden]")) return false;
  if (typeof el.getBoundingClientRect === "function") {
    const rect = el.getBoundingClientRect();
    if (rect && rect.width === 0 && rect.height === 0) return false;
  }
  return true;
}
