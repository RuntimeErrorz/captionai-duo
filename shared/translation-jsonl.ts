// Streaming JSONL translation state machine and protocol helpers.

import { isBicameralScript, parseFiniteNumber, scriptFamilyOf } from "./core.ts";
import { compactJsonlCoordinate } from "./jsonl.ts";
import {
  aiJsonlRangeIds,
  aiUnitOversized,
  endsWithSentenceStop,
  hasOwn,
  isSpeakerSwitchMarker,
  joinTranslatedParts,
  normalizeTranslatedText,
  protocolLeakReason,
  speakerSwitchSeparators,
  untranslatedRangeReason
} from "./translation.ts";
import type {
  AlignedChunk,
  PromptCueItem,
  TranslationItem,
  TranslationListResult
} from "./types.ts";

export interface AiJsonlTranslationState {
  items: PromptCueItem[];
  expected: string[];
  targetLang: string;
  sourceLang: string;
  cursor: number;
  translations: TranslationItem[];
  pendingMarkerChunks: AlignedChunk[];
  pendingTrimmedCount: number;
  done: boolean;
  error: string;
  recoverableError: string;
}

export function createAiJsonlTranslationState(
  itemsValue: unknown,
  targetLang?: unknown,
  sourceLang?: unknown
): AiJsonlTranslationState {
  const items = (Array.isArray(itemsValue) ? itemsValue.filter(Boolean) : []) as PromptCueItem[];
  return {
    items,
    expected: items.map((item) => String(item && item.id)),
    targetLang: String(targetLang || ""),
    sourceLang: String(sourceLang || ""),
    cursor: 0,
    translations: [],
    // Hold marker-only units until a spoken unit can carry their coverage.
    pendingMarkerChunks: [],
    pendingTrimmedCount: 0,
    done: false,
    error: "",
    recoverableError: ""
  };
}

function aiJsonlChunkTranslation(chunkValue: unknown): string {
  return Array.isArray(chunkValue)
    ? normalizeTranslatedText(chunkValue[2])
    : "";
}

function isNonSpeechAnnotation(value: unknown): boolean {
  const text = String(value == null ? "" : value).trim();
  return /^\[[^\[\]]{1,40}\]$/.test(text);
}

function aiJsonlChunkMayBeEmpty(
  stateValue: Partial<ChunkValidationContext> | null | undefined,
  idsValue: unknown,
  offsetValue: unknown
): boolean {
  const state = stateValue && typeof stateValue === "object" ? stateValue : null;
  const ids = Array.isArray(idsValue) ? idsValue : [];
  const offset = Math.max(0, Math.floor(Number(offsetValue) || 0));
  if (!state || !Array.isArray(state.items) || !ids.length) return false;
  return ids.every((_id, index) => {
    const source = String(state.items![offset + index] &&
      state.items![offset + index].text || "").trim();
    return isSpeakerSwitchMarker(source) || isNonSpeechAnnotation(source) ||
      !source || /^[\p{P}\s]+$/u.test(source);
  });
}

// A model may omit a standalone speaker marker while still returning the
// surrounding spoken chunks. It is safe to advance over only marker/blank
// source rows; a skipped word, number or punctuation remains a protocol
// error because its meaning cannot be reconstructed from the response.
function aiJsonlSafeOmittedMarkerIds(
  stateValue: Partial<ChunkValidationContext> | null | undefined,
  startValue: unknown,
  offsetValue: unknown
): string[] | null {
  const state = stateValue && typeof stateValue === "object" ? stateValue : null;
  const offset = Math.max(0, Math.floor(Number(offsetValue) || 0));
  const start = compactJsonlCoordinate(startValue);
  if (!state || !Array.isArray(state.expected) || !Array.isArray(state.items) ||
      start == null || start <= offset || start > state.expected.length) return null;
  const ids = state.expected.slice(offset, start);
  if (!ids.length || !ids.every((_id, index) => {
    const source = String(state.items![offset + index] &&
      state.items![offset + index].text || "").trim();
    return isSpeakerSwitchMarker(source) || !source;
  })) return null;
  for (let index = offset; index < start; index++) {
    if (state.items[index] && state.items[index].hardAfter) return null;
  }
  return ids;
}

function aiJsonlChunkHasSentenceBoundary(chunkValue: unknown): boolean {
  return Array.isArray(chunkValue) && endsWithSentenceStop(chunkValue[2]);
}

// A chunk that ends one item past a source sentence end took the next
// sentence's opening word. Real Gemini replays: 15-17% of chunks do this,
// and leaving it uncorrected dropped the judged segmentation score from
// 4.98 to 4.18. The test is the shape of the source, not a word list: the
// previous item closes a sentence and the item itself opens a capitalized
// word that does not close one. An abbreviation-shaped token (a capital
// and at most two more letters before the period, like a title, or an
// initials chain) is not a sentence end; a short lowercase word ("is.",
// "it.") is.
const SENTENCE_CLOSE = /[.!?…。！？]["'”’」』》】)）\]]*$/u;

function isSourceSentenceClose(text: string): boolean {
  return !!text && !/\.{2,}|…/.test(text) && SENTENCE_CLOSE.test(text) &&
    !/^\p{Lu}\p{Ll}{0,2}\.$/u.test(text) && !/(?:\p{L}\.){2,}/u.test(text);
}

function aiJsonlIsSentenceBoundaryOverrun(
  itemsValue: unknown,
  endValue: unknown,
  sourceLang?: unknown
): boolean {
  const srcLang = String(sourceLang || "").trim();
  if (srcLang && !isBicameralScript(scriptFamilyOf(srcLang))) return false;
  const items = Array.isArray(itemsValue) ? (itemsValue as PromptCueItem[]) : [];
  const end = compactJsonlCoordinate(endValue);
  if (end == null || end <= 0 || end >= items.length) return false;
  const prevText = String(items[end - 1] && items[end - 1].text || "").trim();
  const currText = String(items[end] && items[end].text || "").trim();
  if (!isSourceSentenceClose(prevText) || !currText) return false;
  if (/\s/u.test(currText) || !/^["'“‘(]?\p{Lu}/u.test(currText)) return false;
  return !SENTENCE_CLOSE.test(currText);
}

export interface ChunkValidationContext {
  items: PromptCueItem[];
  expected: string[];
  cursor: number;
  pendingMarkerChunks?: AlignedChunk[];
  pendingTrimmedCount: number;
  sourceLang?: unknown;
  targetLang?: unknown;
}

function aiJsonlAdjustUnitChunks(
  stateValue: Partial<ChunkValidationContext> | null | undefined,
  chunksValue: unknown
): { chunks: unknown[]; trimmedCount: number } {
  const state = stateValue && typeof stateValue === "object" ? stateValue : null;
  const chunks = (Array.isArray(chunksValue) ? chunksValue : [])
    .map((chunk) => Array.isArray(chunk) ? chunk.slice() : chunk);
  if (!state || !chunks.length) return { chunks, trimmedCount: 0 };
  const pendingMarkerChunks = Array.isArray(state.pendingMarkerChunks)
    ? state.pendingMarkerChunks : [];
  const pendingMarkerIds = pendingMarkerChunks.flatMap((chunk) =>
    Array.isArray(chunk && chunk.ids) ? chunk.ids : []);
  const chunkBaseOffset = (state.cursor ?? 0) + pendingMarkerIds.length;
  // End-only chunks carry no start: each one begins right after the
  // previous chunk, the first one at the stream cursor.
  let impliedStart = chunkBaseOffset;
  for (let index = 0; index < chunks.length; index++) {
    const chunk = chunks[index];
    if (!Array.isArray(chunk) || chunk.length !== 3) break;
    const end = compactJsonlCoordinate(chunk[1]);
    if (end == null) break;
    // An end-only chunk repeating the previous chunk's end splits that
    // chunk's translation in two; join it back instead of failing.
    const previous = chunks[index - 1];
    if (chunk[0] === null && index > 0 && end === impliedStart - 1 &&
        Array.isArray(previous) && typeof previous[2] === "string" && typeof chunk[2] === "string") {
      const preserveCjkStop = /。["'”’」』）)\]]*(?:\s|>>)*$/u.test(chunk[2]);
      const joined = joinTranslatedParts([previous[2], chunk[2]], state.targetLang);
      previous[2] = preserveCjkStop && joined && !endsWithSentenceStop(joined)
        ? `${joined}。` : joined;
      chunks.splice(index, 1);
      index--;
      continue;
    }
    if (chunk[0] === null) chunk[0] = impliedStart;
    impliedStart = end + 1;
  }
  // The previous unit's overrun word was trimmed: the next unit, which
  // the model started after that word, starts at it instead.
  if ((state.pendingTrimmedCount ?? 0) > 0 && Array.isArray(chunks[0]) &&
      compactJsonlCoordinate(chunks[0][0]) === chunkBaseOffset + (state.pendingTrimmedCount ?? 0)) {
    chunks[0][0] = chunkBaseOffset;
  }
  let trimmedCount = 0;
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    if (!Array.isArray(chunk) || chunk.length < 2) continue;
    const start = compactJsonlCoordinate(chunk[0]);
    const end = compactJsonlCoordinate(chunk[1]);
    if (start == null || end == null || end <= start ||
        !aiJsonlIsSentenceBoundaryOverrun(state.items, end, state.sourceLang)) continue;
    chunk[1] = end - 1;
    if (i + 1 < chunks.length) {
      if (Array.isArray(chunks[i + 1]) && compactJsonlCoordinate((chunks[i + 1] as unknown[])[0]) === end + 1) {
        (chunks[i + 1] as unknown[])[0] = end;
      }
    } else {
      trimmedCount = 1;
    }
  }
  return { chunks, trimmedCount };
}

function mergeEmptyAlignedChunks(chunksValue: unknown): AlignedChunk[] {
  const chunks = Array.isArray(chunksValue) ? chunksValue : [];
  const merged: AlignedChunk[] = [];
  let leadingIds: string[] = [];
  for (const chunkValue of chunks) {
    const chunk = (chunkValue && typeof chunkValue === "object"
      ? chunkValue : {}) as Partial<AlignedChunk>;
    const ids = Array.isArray(chunk.ids) ? chunk.ids.slice() : [];
    if (!chunk.translation) {
      if (merged.length) {
        const previous = merged[merged.length - 1];
        previous.ids.push(...ids);
        if (chunk.sentenceBoundaryAfter) previous.sentenceBoundaryAfter = true;
      } else {
        leadingIds.push(...ids);
      }
      continue;
    }
    merged.push({ ...chunk, translation: chunk.translation, ids: leadingIds.concat(ids) });
    leadingIds = [];
  }
  if (leadingIds.length && merged.length) merged[0].ids.unshift(...leadingIds);
  return merged;
}

// The model uses zero-based positions within the current request. Expand a
// validated local range against the caller's expected sequence so a skipped,
// duplicated or invented position is rejected while internal absolute IDs
// remain available to playback, caching and rendering.
function aiJsonlChunkIds(
  stateValue: unknown,
  chunkValue: unknown,
  offsetValue: unknown
): { ids: string[]; error: string } {
  const chunk = Array.isArray(chunkValue) ? chunkValue : null;
  const offset = Math.max(0, Math.floor(Number(offsetValue) || 0));
  if (!chunk || chunk.length !== 3) {
    return { ids: [], error: `invalid JSONL chunk at offset ${offset}` };
  }
  return aiJsonlRangeIds(stateValue, chunk[0], chunk[1], offset);
}

// A translation that opens with clause punctuation right after a source
// sentence ended continues text that belongs to that sentence: the model's
// positions drifted. After a source clause ("To me," -> "对我来说" /
// "，这有点烦人。") the comma only moved across the chunk edge, which is
// harmless (real Gemini replay), so it is not a misalignment.
const CONTINUATION_START = /^\s*[，,、；;：:]/u;

function aiJsonlChunkContinuesPrevious(
  chunkValue: unknown,
  itemsValue: unknown,
  offsetValue: unknown
): boolean {
  if (!Array.isArray(chunkValue) || typeof chunkValue[2] !== "string" ||
      !CONTINUATION_START.test(chunkValue[2])) return false;
  const items = Array.isArray(itemsValue) ? (itemsValue as PromptCueItem[]) : [];
  const previous = items[Math.floor(Number(offsetValue)) - 1];
  return SENTENCE_CLOSE.test(String(previous && previous.text || "").trim());
}

function aiJsonlChunkStartOffset(chunkValue: unknown): number {
  const chunk = Array.isArray(chunkValue) ? chunkValue : null;
  if (!chunk || chunk.length !== 3) return -1;
  const start = compactJsonlCoordinate(chunk[0]);
  return start == null ? -1 : start;
}

export interface ValidateChunkUnitOptions {
  modeLabel?: string;
  unitLabel?: string;
  offsetLabel?: string;
  relativeOffset?: boolean;
  completedCount?: number;
  allowOmittedMarkers?: boolean;
  checkContinuation?: boolean;
  allowMarkerOnly?: boolean;
  splitSentences?: boolean;
}

export type ValidateChunkUnitResult =
  | { ok: false; error: string }
  | { ok: true; markerOnly: true; ids: string[]; alignedChunks: AlignedChunk[]; trimmedCount: number }
  | {
      ok: true;
      markerOnly: false;
      ids: string[];
      translations: TranslationItem[];
      nextCursor: number;
      trimmedCount: number;
    };

// Shared chunk-unit validator used by both streaming JSONL (pushAiJsonlTranslationRecord)
// and complete aligned JSON (shared/alignment.ts) so range, marker, leak,
// untranslated, hard-boundary, and oversized-unit invariants stay identical.
export function validateAlignedChunkUnit(
  ctx: ChunkValidationContext,
  rawChunks: unknown[],
  options?: ValidateChunkUnitOptions | null
): ValidateChunkUnitResult {
  const opts = options && typeof options === "object" ? options : {};
  const modeLabel = opts.modeLabel || "JSONL";
  const unitLabel = opts.unitLabel || "JSONL unit";
  const pendingMarkerChunks = Array.isArray(ctx.pendingMarkerChunks)
    ? ctx.pendingMarkerChunks : [];
  const pendingMarkerIds = pendingMarkerChunks.flatMap((chunk) =>
    Array.isArray(chunk && chunk.ids) ? chunk.ids : []);
  const chunkBaseOffset = ctx.cursor + pendingMarkerIds.length;
  const completedCount = Number.isInteger(opts.completedCount)
    ? (opts.completedCount as number) : ctx.expected.length;
  const { chunks, trimmedCount } = aiJsonlAdjustUnitChunks(ctx, rawChunks);
  const alignedChunks: AlignedChunk[] = [];
  const ids: string[] = [];
  let hasVisibleTranslation = false;

  for (const chunk of chunks) {
    let chunkOffset = chunkBaseOffset + ids.length;
    let chunkResult = aiJsonlChunkIds(ctx, chunk, chunkOffset);
    if (chunkResult.error && opts.allowOmittedMarkers) {
      const omittedIds = aiJsonlSafeOmittedMarkerIds(
        ctx, Array.isArray(chunk) ? chunk[0] : undefined, chunkOffset
      );
      if (omittedIds && omittedIds.length) {
        alignedChunks.push({ ids: omittedIds, translation: "" });
        ids.push(...omittedIds);
        chunkOffset += omittedIds.length;
        chunkResult = aiJsonlChunkIds(ctx, chunk, chunkOffset);
      }
    }
    if (!chunkResult.error && opts.checkContinuation && chunkOffset > 0 &&
        aiJsonlChunkContinuesPrevious(chunk, ctx.items, chunkOffset)) {
      return { ok: false, error: `${modeLabel} chunk at offset ${chunkOffset} continues the previous chunk` };
    }
    const chunkIds = chunkResult.ids;
    const translation = aiJsonlChunkTranslation(chunk);
    const protocolLeak = protocolLeakReason(
      ctx.items, chunkOffset, chunkIds.length, Array.isArray(chunk) ? chunk[2] : ""
    );
    const markerOnly = !translation && aiJsonlChunkMayBeEmpty(
      ctx, chunkIds, chunkOffset
    );
    const untranslated = translation && untranslatedRangeReason(
      ctx.items, chunkOffset, chunkIds.length, translation,
      ctx.sourceLang, ctx.targetLang
    );
    if (chunkResult.error || !chunkIds.length || protocolLeak || (!translation && !markerOnly) || untranslated) {
      const rawErr = chunkResult.error
        ? (modeLabel === "JSONL" ? chunkResult.error : chunkResult.error.replace(/JSONL/g, modeLabel))
        : "";
      return {
        ok: false,
        error: rawErr || protocolLeak || untranslated ||
          `invalid ${modeLabel} chunk at ${opts.offsetLabel || "offset"} ${opts.relativeOffset ? ids.length : ctx.cursor + ids.length}`
      };
    }
    if (translation) hasVisibleTranslation = true;
    if (chunkBaseOffset + ids.length + chunkIds.length > completedCount) {
      return {
        ok: false,
        error: `${modeLabel} chunk crosses deferred suffix at ${opts.offsetLabel || "offset"} ${ids.length}`
      };
    }
    ids.push(...chunkIds);
    alignedChunks.push({
      ids: chunkIds,
      translation,
      ...(aiJsonlChunkHasSentenceBoundary(chunk) ? { sentenceBoundaryAfter: true } : {})
    });
  }
  if (!ids.length || chunkBaseOffset + ids.length > completedCount) {
    return { ok: false, error: `empty ${unitLabel} at offset ${ctx.cursor}` };
  }
  if (!hasVisibleTranslation) {
    if (opts.allowMarkerOnly) {
      return { ok: true, markerOnly: true, ids, alignedChunks, trimmedCount };
    }
    return { ok: false, error: `empty ${modeLabel} segment at cue offset ${ctx.cursor}` };
  }
  const allIds = pendingMarkerIds.concat(ids);
  const allChunks = mergeEmptyAlignedChunks(pendingMarkerChunks.concat(alignedChunks));
  const allStart = ctx.cursor;
  const allEnd = allStart + allIds.length;
  for (let index = allStart; index < allEnd - 1; index++) {
    if (ctx.items[index] && ctx.items[index].hardAfter) {
      return { ok: false, error: `${unitLabel} crosses hard boundary after cue ${ctx.expected[index]}` };
    }
  }
  const firstItem = ctx.items[allStart] || ({} as Partial<PromptCueItem>);
  const lastItem = ctx.items[allEnd - 1] || ({} as Partial<PromptCueItem>);
  const durationMs = parseFiniteNumber(lastItem.endMs) - parseFiniteNumber(firstItem.startMs);
  const sourceChars = ctx.items.slice(allStart, allEnd)
    .reduce((sum, item) => sum + String(item && item.text || "").length, 0);
  // Multiple ordered chunks provide recovery boundaries; keep the ceiling
  // for a monolithic over-merged unit.
  const translatedChunkCount = allChunks.filter((chunk) => chunk && chunk.translation).length;
  if (allIds.length > 1 && translatedChunkCount <= 1 && aiUnitOversized(durationMs, sourceChars)) {
    return {
      ok: false,
      error: `oversized ${unitLabel} ${allIds[0]}-${allIds[allIds.length - 1]}: ${durationMs}ms, ${sourceChars} chars`
    };
  }
  const groups = opts.splitSentences
    ? sentenceChunkGroups(allChunks, ctx.items, allStart)
    : [allChunks];
  const translations: TranslationItem[] = [];
  let itemOffset = allStart;
  for (const group of groups) {
    const groupIds = group.flatMap((chunk) => chunk.ids);
    const groupItems = ctx.items.slice(itemOffset, itemOffset + groupIds.length);
    itemOffset += groupIds.length;
    const translation = joinTranslatedParts(
      group, ctx.targetLang, speakerSwitchSeparators(group, groupItems)
    );
    const unitId = `semantic-${groupIds[0]}-${groupIds[groupIds.length - 1]}`;
    translations.push(...groupIds.map((id, index) => index === 0
      ? { id, translation, unitId, alignedChunks: group }
      : { id, translation, unitId }));
  }
  return {
    ok: true,
    markerOnly: false,
    ids: allIds,
    translations,
    nextCursor: chunkBaseOffset + ids.length,
    trimmedCount
  };
}

export function pushAiJsonlTranslationRecord(
  stateValue: AiJsonlTranslationState | null | undefined,
  recordValue: unknown
) {
  const state = stateValue && typeof stateValue === "object" ? stateValue : null;
  const record = recordValue && typeof recordValue === "object"
    ? (recordValue as Record<string, unknown>) : null;
  const reject = (reason: string) => {
    if (state && !state.error) state.error = reason;
    return { ok: false as const, type: "error" as const, error: reason, translations: [] as TranslationItem[] };
  };
  if (!state || !Array.isArray(state.items) || !Array.isArray(state.expected)) {
    return reject("invalid JSONL translation state");
  }
  if (state.error) return reject(state.error);
  if (state.done) return reject("JSONL record appears after done");
  if (!record) return reject("missing JSONL record");
  if (hasOwn(record, "ids") || hasOwn(record, "deferred_ids")) {
    return reject("legacy ids fields are not supported; use start/end ranges");
  }

  if (record.type === "done") {
    state.pendingTrimmedCount = 0;
    const remaining = state.expected.slice(state.cursor);
    state.done = true;
    // The stream cursor is the source of truth; a done record never supplies
    // coverage information of its own.
    return { ok: true as const, type: "done" as const, deferredIds: remaining, translations: [] as TranslationItem[] };
  }

  if (record.type !== "unit") return reject("unknown JSONL record type");
  const rawChunks = Array.isArray(record.chunks) ? record.chunks : [];
  if (!rawChunks.length) return reject(`missing JSONL unit chunks at offset ${state.cursor}`);
  const built = validateAlignedChunkUnit(state, rawChunks, {
    modeLabel: "JSONL",
    unitLabel: "JSONL unit",
    allowOmittedMarkers: true,
    checkContinuation: true,
    allowMarkerOnly: true,
    splitSentences: true
  });
  if (!built.ok) return reject(built.error);
  if (built.markerOnly) {
    // Keep the cursor before the marker suffix so the next spoken unit can
    // carry it; an unfinished suffix remains deferred without an error.
    state.pendingMarkerChunks.push(...built.alignedChunks);
    return {
      ok: true as const,
      type: "marker-only" as const,
      ids: built.ids,
      translations: [] as TranslationItem[]
    };
  }
  state.translations.push(...built.translations);
  state.cursor = built.nextCursor;
  state.pendingMarkerChunks = [];
  state.pendingTrimmedCount = built.trimmedCount;
  return {
    ok: true as const,
    type: "unit" as const,
    unitId: built.translations[0].unitId,
    ids: built.ids,
    translations: built.translations,
    unitCount: new Set(built.translations.map((item) => item.unitId)).size
  };
}

const TARGET_SENTENCE_END = /[。！？!?…](?:["'”’」』》】）)\]]*)(?:\s|>>)*$/u;

// A source period alone may be an abbreviation (Mr., U.S.); trust it only
// when the translation does not continue the clause.
function chunkClosesSentence(lastItem: PromptCueItem | undefined, translationValue: unknown): boolean {
  const translated = String(translationValue || "");
  if (!translated) return false;
  const lastSource = String(lastItem && lastItem.text || "").trim();
  return TARGET_SENTENCE_END.test(translated) ||
    (isSourceSentenceClose(lastSource) && !/[，,、;；:：—–-]\s*$/.test(translated));
}

// How many leading chunks of a still-streaming line end with a closed
// sentence. Those chunks can be accepted now, as if the model had broken
// the line there, instead of waiting for the line's unfinished tail.
export function aiJsonlClosedSentencePrefixLength(
  stateValue: Partial<AiJsonlTranslationState> | null | undefined,
  chunksValue: unknown
): number {
  const state = stateValue && typeof stateValue === "object" ? stateValue : null;
  const chunks = Array.isArray(chunksValue) ? chunksValue : [];
  if (!state || !Array.isArray(state.items)) return 0;
  let closed = 0;
  for (let index = 0; index < chunks.length; index++) {
    const chunk = chunks[index];
    const end = Array.isArray(chunk) ? compactJsonlCoordinate(chunk[1]) : null;
    if (end == null || end >= state.items.length) break;
    const translation = aiJsonlChunkTranslation(chunk);
    if (endsWithSentenceStop((chunk as unknown[])[2]) || chunkClosesSentence(state.items[end], translation)) {
      closed = index + 1;
    }
  }
  return closed;
}

// Split a line's ordered chunks after every chunk that closes a sentence
// in the source or the translation. A line holding one sentence stays one
// group; the last group may be an unfinished clause.
function sentenceChunkGroups(
  chunks: AlignedChunk[],
  items: PromptCueItem[],
  startIndex: number
): AlignedChunk[][] {
  const groups: AlignedChunk[][] = [];
  let current: AlignedChunk[] = [];
  let index = startIndex;
  for (const chunk of chunks) {
    current.push(chunk);
    index += chunk.ids.length;
    const closes = chunk.sentenceBoundaryAfter === true ||
      chunkClosesSentence(items[index - 1], chunk.translation);
    if (closes && chunk.translation) {
      groups.push(current);
      current = [];
    }
  }
  if (current.length) {
    if (groups.length && !current.some((chunk) => chunk.translation)) {
      groups[groups.length - 1].push(...current); // trailing markers stay attached
    } else {
      groups.push(current);
    }
  }
  return groups;
}

// When a provider puts several complete alignment chunks inside one outer
// unit, a later chunk can still contain a missing or invented position.
// Preserve only the strictly ordered leading chunks so the next rolling
// request can resume at the first missing position. Only standalone marker
// rows may be skipped; never split a spoken chunk or skip a real mismatch.
export function aiJsonlLeadingRecordPrefix(
  stateValue: AiJsonlTranslationState | null | undefined,
  recordValue: unknown
): { type: "unit"; chunks: unknown[][] } | null {
  const state = stateValue && typeof stateValue === "object" ? stateValue : null;
  const record = recordValue && typeof recordValue === "object"
    ? (recordValue as Record<string, unknown>) : null;
  if (!state || !Array.isArray(state.items) || !Array.isArray(state.expected) ||
      !record || record.type !== "unit" || !Array.isArray(record.chunks)) return null;
  const pendingMarkerChunks = Array.isArray(state.pendingMarkerChunks)
    ? state.pendingMarkerChunks : [];
  const pendingMarkerIds = pendingMarkerChunks.flatMap((chunk) =>
    Array.isArray(chunk && chunk.ids) ? chunk.ids : []);
  const { chunks: recordChunks } = aiJsonlAdjustUnitChunks(state, record.chunks);
  const chunks: unknown[][] = [];
  let offset = state.cursor + pendingMarkerIds.length;
  let stopped = false;
  for (const chunk of recordChunks) {
    // A chunk that starts inside the previous one, or whose text continues
    // it, shows the model lost count: the previous chunk's translation does
    // not match its range either, so the safe prefix ends before it.
    const start = aiJsonlChunkStartOffset(chunk);
    if ((start >= 0 && start < offset) || (offset > 0 && aiJsonlChunkContinuesPrevious(chunk, state.items, offset))) {
      while (chunks.length && !aiJsonlChunkTranslation(chunks[chunks.length - 1])) chunks.pop();
      chunks.pop();
      stopped = true;
      break;
    }
    let chunkResult = aiJsonlChunkIds(state, chunk, offset);
    if (chunkResult.error) {
      const omittedIds = aiJsonlSafeOmittedMarkerIds(
        state, Array.isArray(chunk) ? chunk[0] : undefined, offset
      );
      if (omittedIds && omittedIds.length) {
        chunks.push([offset, offset + omittedIds.length - 1, ""]);
        offset += omittedIds.length;
        chunkResult = aiJsonlChunkIds(state, chunk, offset);
      }
    }
    const ids = chunkResult.ids;
    const translation = aiJsonlChunkTranslation(chunk);
    const protocolLeak = protocolLeakReason(
      state.items, offset, ids.length, Array.isArray(chunk) ? chunk[2] : ""
    );
    const markerOnly = !translation && aiJsonlChunkMayBeEmpty(state, ids, offset);
    const untranslated = translation && untranslatedRangeReason(
      state.items, offset, ids.length, translation,
      state.sourceLang, state.targetLang
    );
    if (chunkResult.error || !ids.length || protocolLeak || (!translation && !markerOnly) || untranslated) {
      stopped = true;
      break;
    }
    let valid = true;
    if ((chunks.length > 0 || pendingMarkerIds.length > 0) && offset > 0 &&
        state.items[offset - 1] && state.items[offset - 1].hardAfter) {
      valid = false;
    }
    for (let index = offset; valid && index < offset + ids.length - 1; index++) {
      if (state.items[index] && state.items[index].hardAfter) {
        valid = false;
        break;
      }
    }
    if (!valid) {
      stopped = true;
      break;
    }
    const chunkStart = offset;
    chunks.push([chunkStart, chunkStart + ids.length - 1, (chunk as unknown[])[2]]);
    offset += ids.length;
  }
  if (!chunks.length || !stopped) return null;
  return { type: "unit", chunks };
}

export function rewindAiJsonlOverlappingUnit(
  stateValue: AiJsonlTranslationState | null | undefined,
  recordValue: unknown
): { unitId: string; previousCursor: number; nextCursor: number } | null {
  const state = stateValue && typeof stateValue === "object" ? stateValue : null;
  const record = recordValue && typeof recordValue === "object"
    ? (recordValue as Record<string, unknown>) : null;
  if (!state || !record || record.type !== "unit" || !Array.isArray(state.translations) ||
      !Array.isArray(state.expected) || !state.translations.length || state.cursor <= 0) {
    return null;
  }
  const { chunks: adjustedChunks } = aiJsonlAdjustUnitChunks(state, record.chunks);
  const firstChunk = adjustedChunks[0] || null;
  const firstStart = aiJsonlChunkStartOffset(firstChunk);
  const pendingMarkerCount = Array.isArray(state.pendingMarkerChunks)
    ? state.pendingMarkerChunks.reduce((sum, chunk) =>
      sum + (Array.isArray(chunk && chunk.ids) ? chunk.ids.length : 0), 0)
    : 0;
  const expectedStart = state.cursor + pendingMarkerCount;
  // A record that starts inside the last unit, or continues its text, makes
  // that unit suspect; it is still provisional, so take it back.
  const continues = firstStart === expectedStart &&
    aiJsonlChunkContinuesPrevious(firstChunk, state.items, expectedStart);
  const overlapStart = continues ? state.cursor - 1 : firstStart;
  if (overlapStart < 0 || overlapStart >= state.cursor) return null;

  const last = state.translations[state.translations.length - 1];
  const unitId = String(last && last.unitId || "");
  if (!unitId) return null;
  let unitStart = state.translations.length - 1;
  while (unitStart > 0 &&
      String(state.translations[unitStart - 1] && state.translations[unitStart - 1].unitId || "") === unitId) {
    unitStart--;
  }
  if (overlapStart < unitStart) return null;

  const previousCursor = state.cursor;
  state.translations.splice(unitStart);
  state.cursor = unitStart;
  state.pendingMarkerChunks = [];
  state.pendingTrimmedCount = 0;
  return { unitId, previousCursor, nextCursor: unitStart };
}

export function aiJsonlTranslationResult(
  stateValue: AiJsonlTranslationState | null | undefined,
  allowPartial?: boolean
): TranslationListResult | null {
  const state = stateValue && typeof stateValue === "object" ? stateValue : null;
  if (!state || !Array.isArray(state.translations) || !Array.isArray(state.expected)) return null;
  const coverageComplete = state.cursor === state.expected.length;
  const hasPendingMarkers = Array.isArray(state.pendingMarkerChunks) &&
    state.pendingMarkerChunks.length > 0;
  const partial = (!state.done && !coverageComplete) || hasPendingMarkers || !!state.error;
  if (partial && (!allowPartial || !state.translations.length)) return null;
  const deferredIds = state.expected.slice(state.cursor);
  const out: TranslationListResult = state.translations.slice();
  Object.defineProperties(out, {
    deferredIds: { value: deferredIds },
    streamPartial: { value: partial },
    streamError: { value: String(state.error || "") },
    recoverableJsonlError: { value: String(state.recoverableError || "") }
  });
  return out;
}
