// Cue timing and semantic window planning helpers.

import { aiRequestItemsLimit, parseFiniteNumber } from "./core.ts";
import type { CueItem } from "./types.ts";

export function cuePauseMs(cue: CueItem | null | undefined, nextCue: CueItem | null | undefined): number {
  const start = parseFiniteNumber(cue && cue.start);
  const nextStart = parseFiniteNumber(nextCue && nextCue.start);
  if (!Number.isFinite(start) || !Number.isFinite(nextStart)) return 0;
  const candidates = [start];
  const end = parseFiniteNumber(cue && cue.end);
  const dur = parseFiniteNumber(cue && cue.dur);
  const lastOff = parseFiniteNumber(cue && cue.lastOff);
  if (Number.isFinite(end)) candidates.push(end);
  if (Number.isFinite(dur) && dur >= 0) candidates.push(start + dur);
  if (Number.isFinite(lastOff)) candidates.push(lastOff);
  // Using the latest reliable endpoint prevents an ASR cue whose lastOff is
  // missing/early from turning a visibly overlapping next cue into a pause.
  return nextStart - Math.max(...candidates);
}

// Pause thresholds relative to this video's own speech rhythm. A pause is
// a boundary when it is long for this speaker, not only in absolute terms:
// the routine pauses of a slow lecture (its 90th percentile) are never
// hard, while the floors keep ordinary videos exactly as before.
const PAUSE_RHYTHM_PERCENTILE = 0.9;
const PAUSE_SOFT_MULTIPLE = 2;
const PAUSE_HARD_MULTIPLE = 4;

export function semanticPauseThresholds(
  pausesValue: unknown,
  softFloorValue?: unknown,
  hardFloorValue?: unknown
): { softMs: number; hardMs: number; rhythmMs: number } {
  const parsedSoft = parseFiniteNumber(softFloorValue);
  const parsedHard = parseFiniteNumber(hardFloorValue);
  const softFloor = Math.max(0, Number.isFinite(parsedSoft) ? parsedSoft : 900);
  const hardFloor = Math.max(softFloor, Number.isFinite(parsedHard) ? parsedHard : 4000);
  const pauses = (Array.isArray(pausesValue) ? pausesValue : [])
    .map(parseFiniteNumber)
    .filter((value) => Number.isFinite(value) && value >= 0)
    .sort((a, b) => a - b);
  if (pauses.length < 20) return { softMs: softFloor, hardMs: hardFloor, rhythmMs: 0 };
  const rhythmMs = pauses[Math.floor(PAUSE_RHYTHM_PERCENTILE * (pauses.length - 1))];
  const softMs = Math.max(softFloor, PAUSE_SOFT_MULTIPLE * rhythmMs);
  return { softMs, hardMs: Math.max(hardFloor, softMs, PAUSE_HARD_MULTIPLE * rhythmMs), rhythmMs };
}

export function semanticPauseKind(
  value: unknown,
  softMsValue?: unknown,
  hardMsValue?: unknown
): "hard" | "soft" | "none" {
  const parsedPause = parseFiniteNumber(value);
  const parsedSoft = parseFiniteNumber(softMsValue);
  const parsedHard = parseFiniteNumber(hardMsValue);
  const pauseMs = Math.max(0, Number.isFinite(parsedPause) ? parsedPause : 0);
  const softMs = Math.max(0, Number.isFinite(parsedSoft) ? parsedSoft : 900);
  const hardMs = Math.max(softMs, Number.isFinite(parsedHard) ? parsedHard : 4000);
  if (pauseMs >= hardMs) return "hard";
  if (pauseMs >= softMs) return "soft";
  return "none";
}

export function mergeTimedCueTexts(cues: unknown): string {
  const list = (Array.isArray(cues) ? cues.filter(Boolean) : []) as CueItem[];
  if (!list.length) return "";
  let merged = String(list[0].text || "");
  let previous = list[0];
  const norm = (value: unknown) => String(value || "").toLocaleLowerCase()
    .replace(/^[\s.,!?;:'"“”‘’]+|[\s.,!?;:'"“”‘’]+$/g, "");
  const startOf = (cue: CueItem | null | undefined) =>
    parseFiniteNumber(cue && (cue.start != null ? cue.start : cue.startMs));
  const endOf = (cue: CueItem | null | undefined) => {
    const direct = parseFiniteNumber(cue && (cue.end != null ? cue.end : cue.endMs));
    if (Number.isFinite(direct)) return direct;
    const start = startOf(cue);
    const duration = parseFiniteNumber(cue && cue.dur);
    return Number.isFinite(start) && Number.isFinite(duration) ? start + duration : start;
  };

  let priorWords = merged.split(/\s+/).filter(Boolean);
  for (let i = 1; i < list.length; i++) {
    const cue = list[i];
    const words = String(cue.text || "").split(/\s+/).filter(Boolean);
    let overlap = 0;
    const cueStart = startOf(cue);
    const previousEnd = endOf(previous);
    const timedOverlap = Number.isFinite(cueStart) && Number.isFinite(previousEnd) &&
      cueStart < previousEnd - 80;
    if (timedOverlap && priorWords.length && words.length) {
      const maximum = Math.min(priorWords.length, words.length, 24);
      for (let count = maximum; count >= 1; count--) {
        let same = true;
        for (let offset = 0; offset < count; offset++) {
          if (norm(priorWords[priorWords.length - count + offset]) !== norm(words[offset])) {
            same = false;
            break;
          }
        }
        if (same) {
          overlap = count;
          break;
        }
      }
    }
    const novelWords = words.slice(overlap);
    const novel = novelWords.join(" ");
    if (novel) {
      const punctuation = /^[,.;:!?。，；：！？、)）\]】}」』]/.test(novel);
      const cjkJoin = /[\u2e80-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]$/.test(merged) &&
        /^[\u2e80-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/.test(novel);
      merged = `${merged}${punctuation || cjkJoin ? "" : " "}${novel}`
        .replace(/\s+/g, " ").trim();
      if ((punctuation || cjkJoin) && priorWords.length) {
        priorWords[priorWords.length - 1] += novelWords[0];
        for (let k = 1; k < novelWords.length; k++) priorWords.push(novelWords[k]);
      } else {
        for (let k = 0; k < novelWords.length; k++) priorWords.push(novelWords[k]);
      }
      if (priorWords.length > 48) priorWords = priorWords.slice(-24);
    }
    previous = cue;
  }
  return merged.trim();
}

const ONSET_OUTLIER_FLOOR_MS = 900;
const ONSET_OUTLIER_RATIO = 2.5;
const ONSET_MIN_SAMPLES = 3;
const ONSET_NEIGHBOR_WINDOW = 8;
const WORD_SEGMENTER = typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter(undefined, { granularity: "word" }) : null;

const UNSPACED_SCRIPT_PATTERN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

interface LexicalMatch {
  0: string;
  index: number;
}

function lexicalMatches(value: string, whitespaceDelimited: boolean): LexicalMatch[] {
  if (whitespaceDelimited || /\s/u.test(value) || !UNSPACED_SCRIPT_PATTERN.test(value)) {
    return Array.from(value.matchAll(/\S+/gu)).map((m) => ({ 0: m[0], index: m.index ?? 0 }));
  }
  if (WORD_SEGMENTER) {
    const segments = Array.from(WORD_SEGMENTER.segment(value));
    const visible = segments.filter((segment) => /\S/u.test(segment.segment));
    if (visible.length) {
      return visible.map((segment) => ({ 0: segment.segment, index: segment.index }));
    }
  }
  const chars: LexicalMatch[] = [];
  let index = 0;
  for (const char of Array.from(value)) {
    chars.push({ 0: char, index });
    index += char.length;
  }
  return chars;
}

function medianValue(values: number[]): number {
  if (!values.length) return 0;
  const ordered = values.slice().sort((a, b) => a - b);
  const middle = Math.floor(ordered.length / 2);
  return ordered.length % 2 ? ordered[middle] : (ordered[middle - 1] + ordered[middle]) / 2;
}

// Produce addressable lexical reference atoms without making any semantic
// boundary decision. YouTube ASR word offsets are used when their token
// sequence matches the normalized cue; otherwise positions are interpolated
// inside the original cue. DeepSeek remains free to group any contiguous ids.
export function cueReferenceAtoms(cues: unknown): CueItem[] {
  const list = (Array.isArray(cues) ? cues : []) as CueItem[];
  const atoms: CueItem[] = [];
  for (let cueIndex = 0; cueIndex < list.length; cueIndex++) {
    const cue: Partial<CueItem> = list[cueIndex] || {};
    const text = String(cue.text || "").replace(/\s+/g, " ").trim();
    if (!text) continue;
    const whitespaceDelimited = /\s/u.test(text);
    const matches = lexicalMatches(text, whitespaceDelimited);
    if (!matches.length) continue;

    const timed: Array<{ word: string; offsetMs: number; durationMs: number }> = [];
    for (const part of Array.isArray(cue.parts) ? cue.parts : []) {
      const partText = String(part && part.text || "").replace(/\s+/g, " ").trim();
      if (!partText) continue;
      const words = lexicalMatches(partText, whitespaceDelimited);
      const offsetMs = parseFiniteNumber(part && part.offsetMs);
      const durationMs = parseFiniteNumber(part && part.durationMs);
      for (const word of words) {
        timed.push({ word: word[0], offsetMs, durationMs });
      }
    }
    const exactTimedSequence = timed.length === matches.length && timed.every((part, index) =>
      part.word === matches[index][0] && Number.isFinite(part.offsetMs) && part.offsetMs >= 0
    );

    const start = parseFiniteNumber(cue.start);
    const rawEnd = parseFiniteNumber(cue.end);
    const duration = parseFiniteNumber(cue.dur);
    const naturalEnd = Number.isFinite(rawEnd)
      ? (Number.isFinite(start) ? Math.max(start, rawEnd) : rawEnd)
      : Number.isFinite(start) && Number.isFinite(duration) ? start + Math.max(0, duration)
      : start;
    const nextStart = parseFiniteNumber(list[cueIndex + 1] && list[cueIndex + 1].start);
    // YouTube rolling cues usually overlap because each cue remains in the
    // two-line caption window after its text has been spoken. The next cue's
    // start is the actual replacement boundary for this cue's source text.
    const end = Number.isFinite(start) && Number.isFinite(nextStart) && nextStart > start
      ? Math.min(naturalEnd, nextStart) : naturalEnd;
    const span = Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : 0;
    const useTimedOffsets = exactTimedSequence && timed.every((part) => part.offsetMs <= span);
    const starts: number[] = [];
    for (let index = 0; index < matches.length; index++) {
      const fallback = Number.isFinite(start)
        ? start + span * matches[index].index / Math.max(1, text.length) : start;
      let value = useTimedOffsets ? start + timed[index].offsetMs : fallback;
      if (!Number.isFinite(value)) value = fallback;
      value = Math.max(start, Math.min(end, value));
      if (index && value <= starts[index - 1]) {
        if (starts[index - 1] < end) {
          const remaining = Math.max(1, matches.length - index);
          value = Math.min(end, starts[index - 1] + Math.max(1, (end - starts[index - 1]) / remaining));
        } else {
          value = starts[index - 1];
        }
      }
      starts.push(value);
    }

    const positiveIntervals: number[] = [];
    for (let index = 0; index + 1 < starts.length; index++) {
      const interval = starts[index + 1] - starts[index];
      if (Number.isFinite(interval) && interval > 0) positiveIntervals.push(interval);
    }
    const typicalInterval = medianValue(positiveIntervals);
    const pauseAfter = (index: number, atomStart: number, nextAtomStart: number): number => {
      if (!useTimedOffsets || index >= starts.length - 1) return 0;
      const interval = Math.max(0, nextAtomStart - atomStart);
      const durationMs = Number(timed[index] && timed[index].durationMs);
      if (Number.isFinite(durationMs) && durationMs > 0) {
        return Math.max(0, nextAtomStart - Math.min(end, atomStart + durationMs));
      }
      // JSON3 normally exposes word onsets but not word durations. Treat a
      // large outlier in those onsets as timing evidence. The robust local
      // baseline prevents uniformly slow speech from becoming a fabricated
      // boundary, while preserving a real one-second onset gap such as the
      // common ASR shape where the first segment has an implicit zero offset.
      if (positiveIntervals.length < ONSET_MIN_SAMPLES || !typicalInterval ||
          interval < Math.max(ONSET_OUTLIER_FLOOR_MS, typicalInterval * ONSET_OUTLIER_RATIO)) return 0;
      // Without word durations the exact silence is unknowable. Keep the
      // observed onset gap as the conservative signal sent to the model;
      // it must not be erased merely because the preceding word's duration
      // was omitted by JSON3.
      return interval;
    };

    for (let index = 0; index < matches.length; index++) {
      const atomStart = starts[index];
      const nextAtomStart = index + 1 < starts.length ? Math.max(atomStart, starts[index + 1]) : end;
      const durationMs = useTimedOffsets
        ? parseFiniteNumber(timed[index] && timed[index].durationMs) : NaN;
      const timedEnd = Number.isFinite(durationMs) && durationMs > 0
        ? Math.min(end, atomStart + durationMs) : nextAtomStart;
      const atomEnd = index + 1 < starts.length
        ? Math.max(atomStart, Math.min(nextAtomStart, timedEnd)) : Math.max(atomStart, end);
      atoms.push({
        ...cue,
        parts: undefined,
        text: matches[index][0],
        start: atomStart,
        end: atomEnd,
        dur: Math.max(0, atomEnd - atomStart),
        lastOff: atomEnd,
        sourceCueIndex: cueIndex,
        sourceCuePart: index,
        sourceCueParts: matches.length,
        timed: useTimedOffsets,
        pauseAfterMs: Math.round(pauseAfter(index, atomStart, nextAtomStart))
      });
    }
  }
  // JSON3 events are often split at caption-window edges even when the
  // spoken stream is continuous. When both adjacent events carry reliable
  // word onsets, preserve an isolated onset outlier across that edge too;
  // the raw display-cue duration is allowed to overlap and is not enough.
  for (let index = 0; index + 1 < atoms.length; index++) {
    const current = atoms[index];
    const next = atoms[index + 1];
    if (!current || !next || current.sourceCueIndex === next.sourceCueIndex ||
        current.timed !== true || next.timed !== true) continue;
    const interval = Number(next.start) - Number(current.start);
    if (!Number.isFinite(interval) || interval <= 0) continue;
    const nearbyIntervals: number[] = [];
    const from = Math.max(0, index - ONSET_NEIGHBOR_WINDOW);
    const through = Math.min(atoms.length - 2, index + ONSET_NEIGHBOR_WINDOW);
    for (let neighbor = from; neighbor <= through; neighbor++) {
      if (neighbor === index) continue;
      const left = atoms[neighbor];
      const right = atoms[neighbor + 1];
      if (!left || !right || left.sourceCueIndex !== right.sourceCueIndex) continue;
      const value = Number(right.start) - Number(left.start);
      if (Number.isFinite(value) && value > 0) nearbyIntervals.push(value);
    }
    if (nearbyIntervals.length < ONSET_MIN_SAMPLES) continue;
    const typicalInterval = medianValue(nearbyIntervals);
    if (!typicalInterval || interval < Math.max(ONSET_OUTLIER_FLOOR_MS, typicalInterval * ONSET_OUTLIER_RATIO)) continue;
    current.pauseAfterMs = Math.max(Number(current.pauseAfterMs) || 0,
      Math.round(interval));
  }
  return atoms;
}

// Plan disjoint transport cores directly on lexical coordinates. Original
// YouTube cues can contain wildly different token counts, so cue-count caps
// do not bound API payloads. The core/request limits below are transport
// limits only; DeepSeek still owns every semantic boundary and may defer an
// incomplete suffix for the following rolling request.
export function referenceBatchWindows(
  _cues: unknown,
  atoms: unknown,
  _preferredSize?: unknown,
  _maxSize?: unknown,
  protectAdjacentWindows?: unknown,
  limitsValue?: unknown
): Array<{ start: number; end: number; requestStart: number; requestEnd: number }> {
  const atomList = Array.isArray(atoms) ? atoms : [];
  if (!atomList.length) return [];
  const limits = limitsValue && typeof limitsValue === "object"
    ? (limitsValue as { coreItems?: unknown; requestItems?: unknown }) : {};
  const maxItems = aiRequestItemsLimit();
  const coreItems = Math.max(1, Math.min(maxItems,
    Math.floor(Number(limits.coreItems) || atomList.length)));
  const requestItems = Math.max(coreItems, Math.min(maxItems,
    Math.floor(Number(limits.requestItems) ||
      (protectAdjacentWindows ? coreItems * 2 : coreItems))));
  const windows: Array<{ start: number; end: number; requestStart: number; requestEnd: number }> = [];
  for (let start = 0; start < atomList.length; start += coreItems) {
    const end = Math.min(atomList.length - 1, start + coreItems - 1);
    windows.push({
      start,
      end,
      requestStart: start,
      requestEnd: Math.min(atomList.length - 1, start + requestItems - 1)
    });
  }
  return windows;
}
