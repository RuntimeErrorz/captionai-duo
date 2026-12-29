// Aligned-chunk translation responses: parse, validate and recover units.

import { parseFiniteNumber } from "./core.ts";
import { compactJsonlCoordinate } from "./jsonl.ts";
import {
  containsLegacyAlignmentIds,
  endsWithSentenceStop,
  hasOwn,
  jsonObjectFromText,
  normalizeTranslatedText
} from "./translation.ts";
import { validateAlignedChunkUnit } from "./translation-jsonl.ts";
import type { PromptCueItem, TranslationItem, TranslationListResult } from "./types.ts";

export function semanticUnitsFromAlignedChunks(translationsValue: unknown): TranslationItem[] {
  const list = (Array.isArray(translationsValue) ? translationsValue.filter(Boolean) : []) as TranslationItem[];
  if (!list.length) return [];
  const recovered: TranslationItem[] = [];
  let promoted = false;
  for (let index = 0; index < list.length;) {
    const unitId = String(list[index] && list[index].unitId || "");
    let end = index + 1;
    while (end < list.length && String(list[end] && list[end].unitId || "") === unitId) end++;
    const members = list.slice(index, end);
    const anchor = members.find((item) => Array.isArray(item && item.alignedChunks));
    const chunks = anchor && anchor.alignedChunks;
    const memberIds = members.map((item) => String(item && item.id));
    const chunkIds = Array.isArray(chunks)
      ? chunks.flatMap((chunk) => Array.isArray(chunk && chunk.ids) ? chunk.ids.map(String) : [])
      : [];
    const usable = Array.isArray(chunks) && chunks.length > 1 &&
      chunkIds.length === memberIds.length &&
      chunkIds.every((id, ordinal) => id === memberIds[ordinal]) &&
      chunks.every((chunk) => normalizeTranslatedText(chunk && chunk.translation));
    if (!usable) {
      recovered.push(...members);
      index = end;
      continue;
    }
    let memberOffset = 0;
    for (const chunk of chunks) {
      const ids = chunk.ids.map(String);
      const translation = normalizeTranslatedText(chunk.translation);
      const sentenceBoundaryAfter = chunk.sentenceBoundaryAfter === true ||
        endsWithSentenceStop(chunk.translation);
      const chunkUnitId = `semantic-${ids[0]}-${ids[ids.length - 1]}`;
      // A chunk is not a sentence: remember where its sentence starts so the
      // commit plan never opens a committed block in the middle of it.
      const parsedStart = parseFiniteNumber(memberIds[0]);
      const sentenceStart = Number.isInteger(parsedStart) ? parsedStart : undefined;
      for (let ordinal = 0; ordinal < ids.length; ordinal++) {
        const item: TranslationItem = {
          ...members[memberOffset + ordinal],
          translation,
          unitId: chunkUnitId,
          ...(sentenceStart !== undefined ? { sentenceStart } : {})
        };
        delete item.sentenceBoundaryAfter;
        if (sentenceBoundaryAfter) item.sentenceBoundaryAfter = true;
        delete item.alignedChunks;
        if (ordinal === 0) item.alignedChunks = [{
          ids: ids.slice(),
          translation,
          ...(sentenceBoundaryAfter ? { sentenceBoundaryAfter: true } : {})
        }];
        recovered.push(item);
      }
      memberOffset += ids.length;
    }
    promoted = true;
    index = end;
  }
  return promoted ? recovered : list.slice();
}

export function alignedTranslationsFromJsonText(
  value: unknown,
  items: unknown,
  targetLang?: unknown,
  diagnostics?: Record<string, unknown> | null,
  sourceLang?: unknown
): TranslationListResult | null {
  const reject = (reason: string): null => {
    if (diagnostics && typeof diagnostics === "object") diagnostics.reason = reason;
    return null;
  };
  const parsed = jsonObjectFromText(value);
  if (!parsed || !Array.isArray(items) || !items.length) {
    return reject("missing aligned segments or current cue items");
  }
  const typedItems = items as PromptCueItem[];
  const expected = typedItems.map((item) => String(item && item.id));
  if (containsLegacyAlignmentIds(parsed)) {
    return reject("legacy ids arrays are not supported; use start/end ranges");
  }
  const deferredIds: string[] = [];
  let completedCount = expected.length;
  if (hasOwn(parsed, "deferred_start")) {
    const deferredStart = compactJsonlCoordinate(parsed.deferred_start);
    const deferredIndex = deferredStart == null || deferredStart > expected.length
      ? -1 : deferredStart;
    if (deferredIndex < 0) return reject("invalid deferred suffix start position");
    completedCount = deferredIndex;
    deferredIds.push(...expected.slice(deferredIndex));
  }
  let segments: Array<{ chunks: unknown[] }> = [];
  const isScalarCoord = (v: unknown): boolean => typeof v === "number" || typeof v === "string";
  const isChunkTuple = (val: unknown): boolean => Array.isArray(val) && val.length === 3 &&
    isScalarCoord(val[0]) && isScalarCoord(val[1]) && typeof val[2] === "string";
  if (Array.isArray(parsed.chunks) && parsed.chunks.length) {
    // A complete response may contain one unit directly. The streaming
    // protocol carries the same tuple leaves inside a `type: unit` record.
    segments = [{ chunks: parsed.chunks }];
  } else if (Array.isArray(parsed.segments) && parsed.segments.length) {
    // Complete aligned responses may group tuple leaves under `segments`.
    // Keep the outer grouping for semantic-unit boundaries while rejecting
    // keyed chunk objects at the leaf parser below.
    const liftContainers = (container: unknown, depth = 0): Array<{ chunks: unknown[] }> => {
      if (depth > 16) return [];
      const containerObj = container && typeof container === "object"
        ? (container as Record<string, unknown>) : null;
      const children = Array.isArray(container) ? container :
        Array.isArray(containerObj && containerObj.chunks) ? (containerObj!.chunks as unknown[]) : [];
      const out: Array<{ chunks: unknown[] }> = [];
      let leaves: unknown[] = [];
      const flush = () => {
        if (!leaves.length) return;
        out.push({ chunks: leaves });
        leaves = [];
      };
      for (const child of children) {
        if (child && !Array.isArray(child) && typeof child === "object" &&
            !hasOwn(child, "start") && !hasOwn(child, "end") &&
            !hasOwn(child, "translation") && Array.isArray((child as Record<string, unknown>).chunks)) {
          flush();
          out.push(...liftContainers(child, depth + 1));
        } else {
          leaves.push(child);
        }
      }
      flush();
      return out;
    };
    if (parsed.segments.every(isChunkTuple)) {
      segments = [{ chunks: parsed.segments }];
    } else {
      segments = parsed.segments.flatMap((segment: unknown) =>
        Array.isArray(segment) ? [{ chunks: segment }] : liftContainers(segment)
      );
    }
  }
  if (!segments.length && !deferredIds.length) {
    return reject("missing aligned segments or current cue items");
  }
  const translations: TranslationListResult = [];
  let cursor = 0;
  let pendingTrimmedCount = 0;

  for (const segment of segments) {
    const rawChunks = segment && Array.isArray(segment.chunks) ? segment.chunks : [];
    if (!rawChunks.length) return reject(`invalid aligned segment at cue offset ${cursor}`);
    const built = validateAlignedChunkUnit(
      { items: typedItems, expected, cursor, pendingTrimmedCount, sourceLang, targetLang },
      rawChunks,
      {
        modeLabel: "aligned",
        unitLabel: "segment",
        offsetLabel: "segment offset",
        relativeOffset: true,
        completedCount,
        allowOmittedMarkers: false,
        checkContinuation: false,
        allowMarkerOnly: false,
        splitSentences: false
      }
    );
    if (!built.ok) return reject(built.error);
    if (built.markerOnly) return reject(`empty aligned segment at cue offset ${cursor}`);
    pendingTrimmedCount = built.trimmedCount;
    translations.push(...built.translations);
    cursor = built.nextCursor;
  }
  if (pendingTrimmedCount > 0 && cursor + pendingTrimmedCount === completedCount) {
    deferredIds.unshift(...expected.slice(cursor, completedCount));
    cursor = completedCount;
  }
  if (cursor !== completedCount) return reject(`missing completed cue coverage after offset ${cursor}`);
  Object.defineProperty(translations, "deferredIds", { value: deferredIds, configurable: true });
  if (diagnostics && typeof diagnostics === "object") {
    diagnostics.reason = "";
    diagnostics.deferredIds = deferredIds;
    diagnostics.deferredStart = deferredIds.length ? deferredIds[0] : "";
  }
  return translations;
}
