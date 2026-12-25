// Streaming JSONL translation state machine and protocol helpers.
(() => {
  "use strict";
  if (globalThis.YTDS_SHARED) return;
  const internal = globalThis["__captionAiDuoSharedModulesV1__"];
  if (!internal || !internal.__jsonlProtocol || !internal.__translationBase) {
    throw new Error("CaptionAI shared modules loaded out of order");
  }
  const { compactJsonlCoordinate } = internal.__jsonlProtocol;
  const parseFinite = internal.__parseFiniteNumber || ((v) => {
    if (v == null || typeof v === "boolean") return NaN;
    if (typeof v === "string" && v.trim() === "") return NaN;
    const n = Number(v);
    return Number.isFinite(n) ? n : NaN;
  });
  const {
    aiJsonlRangeIds,
    aiUnitOversized,
    containsLegacyAlignmentIds,
    endsWithSentenceStop,
    hasOwn,
    isSpeakerSwitchMarker,
    joinTranslatedParts,
    jsonObjectFromText,
    normalizeTranslatedText,
    protocolLeakReason,
    speakerSwitchSeparators,
    untranslatedRangeReason
  } = internal.__translationBase;

  function createAiJsonlTranslationState(itemsValue, targetLang, sourceLang) {
    const items = Array.isArray(itemsValue) ? itemsValue.filter(Boolean) : [];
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

  function aiJsonlChunkTranslation(chunkValue) {
    return Array.isArray(chunkValue)
      ? normalizeTranslatedText(chunkValue[2])
      : "";
  }

  function isNonSpeechAnnotation(value) {
    const text = String(value == null ? "" : value).trim();
    return /^\[[^\[\]]{1,40}\]$/.test(text);
  }

  function aiJsonlChunkMayBeEmpty(stateValue, idsValue, offsetValue) {
    const state = stateValue && typeof stateValue === "object" ? stateValue : null;
    const ids = Array.isArray(idsValue) ? idsValue : [];
    const offset = Math.max(0, Math.floor(Number(offsetValue) || 0));
    if (!state || !Array.isArray(state.items) || !ids.length) return false;
    return ids.every((_id, index) => {
      const source = String(state.items[offset + index] &&
        state.items[offset + index].text || "").trim();
      return isSpeakerSwitchMarker(source) || isNonSpeechAnnotation(source) ||
        !source || /^[\p{P}\s]+$/u.test(source);
    });
  }

  // A model may omit a standalone speaker marker while still returning the
  // surrounding spoken chunks. It is safe to advance over only marker/blank
  // source rows; a skipped word, number or punctuation remains a protocol
  // error because its meaning cannot be reconstructed from the response.
  function aiJsonlSafeOmittedMarkerIds(stateValue, startValue, offsetValue) {
    const state = stateValue && typeof stateValue === "object" ? stateValue : null;
    const offset = Math.max(0, Math.floor(Number(offsetValue) || 0));
    const start = compactJsonlCoordinate(startValue);
    if (!state || !Array.isArray(state.expected) || !Array.isArray(state.items) ||
        start == null || start <= offset || start > state.expected.length) return null;
    const ids = state.expected.slice(offset, start);
    if (!ids.length || !ids.every((_id, index) => {
      const source = String(state.items[offset + index] &&
        state.items[offset + index].text || "").trim();
      return isSpeakerSwitchMarker(source) || !source;
    })) return null;
    for (let index = offset; index < start; index++) {
      if (state.items[index] && state.items[index].hardAfter) return null;
    }
    return ids;
  }

  function aiJsonlChunkHasSentenceBoundary(chunkValue) {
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
  function isSourceSentenceClose(text) {
    return !!text && !/\.{2,}|…/.test(text) && SENTENCE_CLOSE.test(text) &&
      !/^\p{Lu}\p{Ll}{0,2}\.$/u.test(text) && !/(?:\p{L}\.){2,}/u.test(text);
  }
  function aiJsonlIsSentenceBoundaryOverrun(itemsValue, endValue) {
    const items = Array.isArray(itemsValue) ? itemsValue : [];
    const end = compactJsonlCoordinate(endValue);
    if (end == null || end <= 0 || end >= items.length) return false;
    const prevText = String(items[end - 1] && items[end - 1].text || "").trim();
    const currText = String(items[end] && items[end].text || "").trim();
    if (!isSourceSentenceClose(prevText) || !currText) return false;
    if (/\s/u.test(currText) || !/^["'“‘(]?\p{Lu}/u.test(currText)) return false;
    return !SENTENCE_CLOSE.test(currText);
  }

  function aiJsonlAdjustUnitChunks(stateValue, chunksValue) {
    const state = stateValue && typeof stateValue === "object" ? stateValue : null;
    const chunks = (Array.isArray(chunksValue) ? chunksValue : [])
      .map((chunk) => Array.isArray(chunk) ? chunk.slice() : chunk);
    if (!state || !chunks.length) return { chunks, trimmedCount: 0 };
    const pendingMarkerChunks = Array.isArray(state.pendingMarkerChunks)
      ? state.pendingMarkerChunks : [];
    const pendingMarkerIds = pendingMarkerChunks.flatMap((chunk) =>
      Array.isArray(chunk && chunk.ids) ? chunk.ids : []);
    const chunkBaseOffset = state.cursor + pendingMarkerIds.length;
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
        previous[2] = joinTranslatedParts([previous[2], chunk[2]], state.targetLang);
        chunks.splice(index, 1);
        index--;
        continue;
      }
      if (chunk[0] === null) chunk[0] = impliedStart;
      impliedStart = end + 1;
    }
    // The previous unit's overrun word was trimmed: the next unit, which
    // the model started after that word, starts at it instead.
    if (state.pendingTrimmedCount > 0 && Array.isArray(chunks[0]) &&
        compactJsonlCoordinate(chunks[0][0]) === chunkBaseOffset + state.pendingTrimmedCount) {
      chunks[0][0] = chunkBaseOffset;
    }
    let trimmedCount = 0;
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      if (!Array.isArray(chunk) || chunk.length < 2) continue;
      const start = compactJsonlCoordinate(chunk[0]);
      const end = compactJsonlCoordinate(chunk[1]);
      if (start == null || end == null || end <= start ||
          !aiJsonlIsSentenceBoundaryOverrun(state.items, end)) continue;
      chunk[1] = end - 1;
      if (i + 1 < chunks.length) {
        if (Array.isArray(chunks[i + 1]) && compactJsonlCoordinate(chunks[i + 1][0]) === end + 1) {
          chunks[i + 1][0] = end;
        }
      } else {
        trimmedCount = 1;
      }
    }
    return { chunks, trimmedCount };
  }

  function mergeEmptyAlignedChunks(chunksValue) {
    const chunks = Array.isArray(chunksValue) ? chunksValue : [];
    const merged = [];
    let leadingIds = [];
    for (const chunkValue of chunks) {
      const chunk = chunkValue && typeof chunkValue === "object" ? chunkValue : {};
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
      merged.push({ ...chunk, ids: leadingIds.concat(ids) });
      leadingIds = [];
    }
    if (leadingIds.length && merged.length) merged[0].ids.unshift(...leadingIds);
    return merged;
  }

  // The model uses zero-based positions within the current request. Expand a
  // validated local range against the caller's expected sequence so a skipped,
  // duplicated or invented position is rejected while internal absolute IDs
  // remain available to playback, caching and rendering.
  function aiJsonlChunkIds(stateValue, chunkValue, offsetValue) {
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
  function aiJsonlChunkContinuesPrevious(chunkValue, itemsValue, offsetValue) {
    if (!Array.isArray(chunkValue) || typeof chunkValue[2] !== "string" ||
        !CONTINUATION_START.test(chunkValue[2])) return false;
    const items = Array.isArray(itemsValue) ? itemsValue : [];
    const previous = items[Math.floor(Number(offsetValue)) - 1];
    return SENTENCE_CLOSE.test(String(previous && previous.text || "").trim());
  }

  function aiJsonlChunkStartOffset(chunkValue) {
    const chunk = Array.isArray(chunkValue) ? chunkValue : null;
    if (!chunk || chunk.length !== 3) return -1;
    const start = compactJsonlCoordinate(chunk[0]);
    return start == null ? -1 : start;
  }

  function pushAiJsonlTranslationRecord(stateValue, recordValue) {
    const state = stateValue && typeof stateValue === "object" ? stateValue : null;
    const record = recordValue && typeof recordValue === "object" ? recordValue : null;
    const reject = (reason) => {
      if (state && !state.error) state.error = reason;
      return { ok: false, type: "error", error: reason, translations: [] };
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
      return { ok: true, type: "done", deferredIds: remaining, translations: [] };
    }

    if (record.type !== "unit") return reject("unknown JSONL record type");
    const rawChunks = Array.isArray(record.chunks) ? record.chunks : [];
    if (!rawChunks.length) return reject(`missing JSONL unit chunks at offset ${state.cursor}`);
    const pendingMarkerChunks = Array.isArray(state.pendingMarkerChunks)
      ? state.pendingMarkerChunks : [];
    const pendingMarkerIds = pendingMarkerChunks.flatMap((chunk) =>
      Array.isArray(chunk && chunk.ids) ? chunk.ids : []);
    const chunkBaseOffset = state.cursor + pendingMarkerIds.length;
    const { chunks, trimmedCount } = aiJsonlAdjustUnitChunks(state, rawChunks);
    const alignedChunks = [];
    const ids = [];
    let hasVisibleTranslation = false;
    for (const chunk of chunks) {
      let chunkOffset = chunkBaseOffset + ids.length;
      let chunkResult = aiJsonlChunkIds(state, chunk, chunkOffset);
      if (chunkResult.error) {
        const omittedIds = aiJsonlSafeOmittedMarkerIds(state, chunk && chunk[0], chunkOffset);
        if (omittedIds && omittedIds.length) {
          alignedChunks.push({ ids: omittedIds, translation: "" });
          ids.push(...omittedIds);
          chunkOffset += omittedIds.length;
          chunkResult = aiJsonlChunkIds(state, chunk, chunkOffset);
        }
      }
      if (!chunkResult.error && chunkOffset > 0 && aiJsonlChunkContinuesPrevious(chunk, state.items, chunkOffset)) {
        return reject(`JSONL chunk at offset ${chunkOffset} continues the previous chunk`);
      }
      const chunkIds = chunkResult.ids;
      const translation = aiJsonlChunkTranslation(chunk);
      const protocolLeak = protocolLeakReason(
        state.items, chunkOffset, chunkIds.length, Array.isArray(chunk) ? chunk[2] : ""
      );
      const markerOnly = !translation && aiJsonlChunkMayBeEmpty(
        state, chunkIds, chunkOffset
      );
      const untranslated = translation && untranslatedRangeReason(
        state.items, chunkOffset, chunkIds.length, translation,
        state.sourceLang, state.targetLang
      );
      if (chunkResult.error || !chunkIds.length || protocolLeak || (!translation && !markerOnly) || untranslated) {
        return reject(chunkResult.error || protocolLeak || untranslated ||
          `invalid JSONL chunk at offset ${state.cursor + ids.length}`);
      }
      if (translation) hasVisibleTranslation = true;
      ids.push(...chunkIds);
      alignedChunks.push({
        ids: chunkIds,
        translation,
        ...(aiJsonlChunkHasSentenceBoundary(chunk) ? { sentenceBoundaryAfter: true } : {})
      });
    }
    if (!ids.length) return reject(`empty JSONL unit at offset ${state.cursor}`);
    if (!hasVisibleTranslation) {
      // Keep the cursor before the marker suffix so the next spoken unit can
      // carry it; an unfinished suffix remains deferred without an error.
      state.pendingMarkerChunks.push(...alignedChunks);
      return {
        ok: true,
        type: "marker-only",
        ids,
        translations: []
      };
    }
    const allIds = pendingMarkerIds.concat(ids);
    const allChunks = mergeEmptyAlignedChunks(pendingMarkerChunks.concat(alignedChunks));
    const allStart = state.cursor;
    const allEnd = allStart + allIds.length;
    for (let index = allStart; index < allEnd - 1; index++) {
      if (state.items[index] && state.items[index].hardAfter) {
        return reject(`JSONL unit crosses hard boundary after cue ${state.expected[index]}`);
      }
    }
    const firstItem = state.items[allStart] || {};
    const lastItem = state.items[allEnd - 1] || {};
    const durationMs = parseFinite(lastItem.endMs) - parseFinite(firstItem.startMs);
    const sourceChars = state.items.slice(allStart, allEnd)
      .reduce((sum, item) => sum + String(item && item.text || "").length, 0);
    // Multiple ordered chunks provide recovery boundaries; keep the ceiling
    // for a monolithic over-merged unit.
    const translatedChunkCount = allChunks.filter((chunk) => chunk && chunk.translation).length;
    if (allIds.length > 1 && translatedChunkCount <= 1 && aiUnitOversized(durationMs, sourceChars)) {
      return reject(`oversized JSONL unit ${allIds[0]}-${allIds[allIds.length - 1]}: ${durationMs}ms, ${sourceChars} chars`);
    }
    // Some models put several complete sentences on one JSONL line. The
    // protocol asks for one sentence per line; restore that granularity so
    // finished sentences commit and display without waiting for the line's
    // possibly unfinished last clause.
    const translations = [];
    let itemOffset = allStart;
    for (const group of sentenceChunkGroups(allChunks, state.items, allStart)) {
      const groupIds = group.flatMap((chunk) => chunk.ids);
      const groupItems = state.items.slice(itemOffset, itemOffset + groupIds.length);
      itemOffset += groupIds.length;
      const translation = joinTranslatedParts(
        group, state.targetLang, speakerSwitchSeparators(group, groupItems)
      );
      const unitId = `semantic-${groupIds[0]}-${groupIds[groupIds.length - 1]}`;
      translations.push(...groupIds.map((id, index) => index === 0
        ? { id, translation, unitId, alignedChunks: group }
        : { id, translation, unitId }));
    }
    state.translations.push(...translations);
    state.cursor = chunkBaseOffset + ids.length;
    state.pendingMarkerChunks = [];
    state.pendingTrimmedCount = trimmedCount;
    return {
      ok: true, type: "unit", unitId: translations[0].unitId, ids: allIds, translations,
      unitCount: new Set(translations.map((item) => item.unitId)).size
    };
  }

  const TARGET_SENTENCE_END = /[。！？!?…](?:["'”’」』》】）)\]]*)(?:\s|>>)*$/u;

  // A source period alone may be an abbreviation (Mr., U.S.); trust it only
  // when the translation does not continue the clause.
  function chunkClosesSentence(lastItem, translationValue) {
    const translated = String(translationValue || "");
    if (!translated) return false;
    const lastSource = String(lastItem && lastItem.text || "").trim();
    return TARGET_SENTENCE_END.test(translated) ||
      (isSourceSentenceClose(lastSource) && !/[，,、;；:：—–-]\s*$/.test(translated));
  }

  // How many leading chunks of a still-streaming line end with a closed
  // sentence. Those chunks can be accepted now, as if the model had broken
  // the line there, instead of waiting for the line's unfinished tail.
  function aiJsonlClosedSentencePrefixLength(stateValue, chunksValue) {
    const state = stateValue && typeof stateValue === "object" ? stateValue : null;
    const chunks = Array.isArray(chunksValue) ? chunksValue : [];
    if (!state || !Array.isArray(state.items)) return 0;
    let closed = 0;
    for (let index = 0; index < chunks.length; index++) {
      const chunk = chunks[index];
      const end = Array.isArray(chunk) ? compactJsonlCoordinate(chunk[1]) : null;
      if (end == null || end >= state.items.length) break;
      const translation = aiJsonlChunkTranslation(chunk);
      if (endsWithSentenceStop(chunk[2]) || chunkClosesSentence(state.items[end], translation)) {
        closed = index + 1;
      }
    }
    return closed;
  }

  // Split a line's ordered chunks after every chunk that closes a sentence
  // in the source or the translation. A line holding one sentence stays one
  // group; the last group may be an unfinished clause.
  function sentenceChunkGroups(chunks, items, startIndex) {
    const groups = [];
    let current = [];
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
  function aiJsonlLeadingRecordPrefix(stateValue, recordValue) {
    const state = stateValue && typeof stateValue === "object" ? stateValue : null;
    const record = recordValue && typeof recordValue === "object" ? recordValue : null;
    if (!state || !Array.isArray(state.items) || !Array.isArray(state.expected) ||
        !record || record.type !== "unit" || !Array.isArray(record.chunks)) return null;
    const pendingMarkerChunks = Array.isArray(state.pendingMarkerChunks)
      ? state.pendingMarkerChunks : [];
    const pendingMarkerIds = pendingMarkerChunks.flatMap((chunk) =>
      Array.isArray(chunk && chunk.ids) ? chunk.ids : []);
    const { chunks: recordChunks } = aiJsonlAdjustUnitChunks(state, record.chunks);
    const chunks = [];
    let offset = state.cursor + pendingMarkerIds.length;
    let stopped = false;
    for (const chunk of recordChunks) {
      // A chunk that starts inside the previous one, or whose text continues
      // it, shows the model lost count: the previous chunk's translation does
      // not match its range either, so the safe prefix ends before it.
      const start = aiJsonlChunkStartOffset(chunk);
      if ((start >= 0 && start < offset) || (offset > 0 && aiJsonlChunkContinuesPrevious(chunk, state.items, offset))) {
        while (chunks.length && !chunks[chunks.length - 1][2]) chunks.pop();
        chunks.pop();
        stopped = true;
        break;
      }
      let chunkResult = aiJsonlChunkIds(state, chunk, offset);
      if (chunkResult.error) {
        const omittedIds = aiJsonlSafeOmittedMarkerIds(state, chunk && chunk[0], offset);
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
      chunks.push([chunkStart, chunkStart + ids.length - 1, chunk[2]]);
      offset += ids.length;
    }
    if (!chunks.length || !stopped) return null;
    return { type: "unit", chunks };
  }

  function rewindAiJsonlOverlappingUnit(stateValue, recordValue) {
    const state = stateValue && typeof stateValue === "object" ? stateValue : null;
    const record = recordValue && typeof recordValue === "object" ? recordValue : null;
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

  function aiJsonlTranslationResult(stateValue, allowPartial) {
    const state = stateValue && typeof stateValue === "object" ? stateValue : null;
    if (!state || !Array.isArray(state.translations) || !Array.isArray(state.expected)) return null;
    const coverageComplete = state.cursor === state.expected.length;
    const hasPendingMarkers = Array.isArray(state.pendingMarkerChunks) &&
      state.pendingMarkerChunks.length > 0;
    const partial = (!state.done && !coverageComplete) || hasPendingMarkers || !!state.error;
    if (partial && (!allowPartial || !state.translations.length)) return null;
    const deferredIds = state.expected.slice(state.cursor);
    const out = state.translations.slice();
    Object.defineProperties(out, {
      deferredIds: { value: deferredIds },
      streamPartial: { value: partial },
      streamError: { value: String(state.error || "") },
      recoverableJsonlError: { value: String(state.recoverableError || "") }
    });
    return out;
  }

  // Protocol helpers shared with shared/alignment.js only; "__" keys are
  // dropped when shared.js assembles the public API.
  internal.__translationProtocol = Object.freeze({
    aiJsonlAdjustUnitChunks,
    aiJsonlChunkHasSentenceBoundary,
    aiJsonlChunkIds,
    aiJsonlChunkMayBeEmpty,
    aiJsonlChunkTranslation,
    containsLegacyAlignmentIds,
    endsWithSentenceStop,
    aiUnitOversized,
    hasOwn,
    joinTranslatedParts,
    jsonObjectFromText,
    mergeEmptyAlignedChunks,
    normalizeTranslatedText,
    protocolLeakReason,
    speakerSwitchSeparators,
    untranslatedRangeReason
  });
  Object.assign(internal, {
    createAiJsonlTranslationState,
    pushAiJsonlTranslationRecord,
    aiJsonlClosedSentencePrefixLength,
    aiJsonlLeadingRecordPrefix,
    rewindAiJsonlOverlappingUnit,
    aiJsonlTranslationResult
  });
})();
