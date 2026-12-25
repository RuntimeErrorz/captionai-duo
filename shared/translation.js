// Translation response parsing and alignment protocol helpers.
(() => {
  "use strict";
  if (globalThis.YTDS_SHARED) return;
  const internal = globalThis["__captionAiDuoSharedModulesV1__"];
  if (!internal || !internal.__jsonlProtocol) {
    throw new Error("CaptionAI shared modules loaded out of order");
  }
  const { compactJsonlCoordinate, extractLeadingSegmentObjects } = internal.__jsonlProtocol;
  const isSameLanguage = internal.isSameLanguage;
  const parseFinite = internal.__parseFiniteNumber || ((v) => {
    if (v == null || typeof v === "boolean") return NaN;
    if (typeof v === "string" && v.trim() === "") return NaN;
    const n = Number(v);
    return Number.isFinite(n) ? n : NaN;
  });

  function normalizeTranslatedText(value) {
    return String(value || "").replace(/>>/g, "").replace(/。/g, " ").replace(/\s+/g, " ").trim();
  }

  // A translation that ends a sentence with a full stop: the CJK "。", or a
  // Latin-script period after a lowercase word ("... today."). An initial or
  // abbreviation ("U.S.", "Dr.") is not taken for a sentence end.
  function endsWithSentenceStop(value) {
    return /(?:。|(?<=\p{Ll}{2})\.)["'”’」』）)\]]*(?:\s|>>)*$/u.test(String(value || ""));
  }

  // Safety ceiling for one semantic unit. YouTube rolling captions overlap and
  // can make a natural unit look longer than its speech, so it is generous.
  const AI_UNIT_MAX_DURATION_MS = 45000;
  const AI_UNIT_MAX_SOURCE_CHARS = 900;
  function aiUnitOversized(durationMs, sourceChars) {
    return !Number.isFinite(durationMs) || durationMs > AI_UNIT_MAX_DURATION_MS ||
      sourceChars > AI_UNIT_MAX_SOURCE_CHARS;
  }

  function isSpeakerSwitchMarker(value) {
    return String(value == null ? "" : value).trim() === ">>";
  }

  function comparableTranslationText(value) {
    return String(value == null ? "" : value)
      .normalize("NFKC")
      .replace(/>>/g, "")
      .replace(/[“”]/g, '"')
      .replace(/[‘’]/g, "'")
      .toLowerCase()
      .replace(/[\p{P}\p{S}\s]+/gu, "");
  }

  function sourceTextForRange(itemsValue, offsetValue, countValue) {
    const items = Array.isArray(itemsValue) ? itemsValue : [];
    const offset = Math.max(0, Math.floor(Number(offsetValue) || 0));
    const count = Math.max(0, Math.floor(Number(countValue) || 0));
    return items.slice(offset, offset + count)
      .map((item) => String(item && item.text || "").trim())
      .filter(Boolean)
      .join(" ");
  }

  const TRANSLATION_FUNCTION_WORDS = Object.freeze({
    en: new Set([
      "a", "about", "after", "all", "an", "and", "are", "as", "at", "be", "because",
      "but", "by", "can", "could", "do", "for", "from", "has", "have", "he", "her",
      "here", "how", "i", "if", "in", "is", "it", "me", "my", "no", "not", "of", "on",
      "or", "our", "so", "that", "the", "their", "there", "they", "this", "to", "was",
      "we", "were", "what", "when", "where", "which", "who", "will", "with", "you", "your"
    ]),
    es: new Set(["a", "al", "con", "de", "del", "el", "en", "es", "la", "las", "lo", "los", "no", "o", "para", "por", "que", "se", "su", "un", "una", "y"]),
    fr: new Set(["à", "au", "avec", "ce", "dans", "de", "des", "du", "elle", "en", "est", "et", "il", "la", "le", "les", "mais", "ne", "nos", "nous", "ou", "par", "pas", "pour", "que", "qui", "sont", "un", "une", "vous"]),
    de: new Set(["aber", "alle", "als", "auf", "aus", "bei", "das", "dass", "der", "die", "ein", "eine", "für", "im", "in", "ist", "mit", "nicht", "oder", "sein", "sie", "sind", "und", "von", "war", "was", "zu"])
  });

  // Exact source echoes are usually a provider failure when the source and
  // target languages differ. Keep this deliberately conservative: short
  // names, acronyms, URLs, numbers, and title-like proper names may validly
  // survive translation. A caller without both language tags cannot prove an
  // echo is wrong, so it leaves the response untouched.
  function isLikelyUntranslated(sourceValue, translationValue, sourceLang, targetLang) {
    const source = String(sourceValue == null ? "" : sourceValue).trim();
    const translation = String(translationValue == null ? "" : translationValue).trim();
    if (!source || !translation || !sourceLang || !targetLang ||
        (typeof isSameLanguage === "function" && isSameLanguage(sourceLang, targetLang))) {
      return false;
    }
    if (comparableTranslationText(source) !== comparableTranslationText(translation)) return false;
    if (/^(?:https?:\/\/|www\.|[\w.+-]+@[\w.-]+\.)/i.test(source)) return false;

    const words = source.match(/\p{L}+/gu) || [];
    if (!words.length) return false;
    if (!/[A-Za-z\u00C0-\u024F]/.test(source)) {
      const letterChars = words.join("").length;
      return words.length >= 3 || letterChars >= 4;
    }
    if (!/\s/.test(source) && words.length === 1) {
      const word = words[0];
      const brandOrAcronym = /^\p{Lu}\p{Ll}+$/u.test(word) ||
        /^[\p{Lu}0-9][\p{Lu}0-9_-]*$/u.test(word) ||
        (/\p{Lu}/u.test(word.slice(1)) && /\p{Ll}/u.test(word));
      return word.length >= 6 && !brandOrAcronym;
    }
    if (words.filter((word) => word.length >= 2).length < 2) return false;

    const titleLike = words.every((word) =>
      /^\p{Lu}\p{Ll}+$/u.test(word) || /^[\p{Lu}0-9][\p{Lu}0-9_-]*$/u.test(word)
    );
    const hasLowercaseWord = words.some((word) =>
      /\p{Ll}/u.test(word) && !/^\p{Lu}\p{Ll}+$/u.test(word)
    );
    const hasSentencePunctuation = /[.!?…。！？;:]/.test(source);
    const language = String(sourceLang).trim().toLowerCase().split(/[-_]/)[0];
    const functionWords = TRANSLATION_FUNCTION_WORDS[language];
    const hasFunctionWord = !!(functionWords && words.some((word) =>
      functionWords.has(word.toLowerCase())
    ));
    if (titleLike && words.length <= 4 && !hasFunctionWord && !hasSentencePunctuation) return false;
    return words.length >= 3 || hasLowercaseWord || hasSentencePunctuation;
  }

  function untranslatedRangeReason(itemsValue, offsetValue, countValue,
    translationValue, sourceLang, targetLang) {
    const source = sourceTextForRange(itemsValue, offsetValue, countValue);
    return isLikelyUntranslated(source, translationValue, sourceLang, targetLang)
      ? `untranslated source text at offset ${Math.max(0, Math.floor(Number(offsetValue) || 0))}`
      : "";
  }

  // A model that double-encodes the alignment protocol or JSON escapes puts
  // serialized tuples, segment objects, or literal \uXXXX escapes inside the
  // translation field. Reject those unless the source cue range itself carries
  // the matching literal syntax.
  const PROTOCOL_LEAK_PATTERNS = Object.freeze([
    { target: /\[\s*"?\d+"?\s*,\s*"?\d+"?\s*,\s*"/, source: /\[\s*"?\d+"?\s*,\s*"?\d+"?\s*,/ },
    { target: /\[\s*\[\s*"?\d+"?\s*,\s*"/, source: /\[\s*\[\s*"?\d+"?\s*,/ },
    { target: /\{\s*"(?:segments|chunks|start|translation)"\s*:/, source: /\{\s*"(?:segments|chunks|start|translation)"\s*:/ },
    { target: /\\u(?:[0-9a-fA-F]{4}|\{[0-9a-fA-F]{1,6}\})/, source: /\\u(?:[0-9a-fA-F]{4}|\{[0-9a-fA-F]{1,6}\})/ }
  ]);
  function protocolLeakReason(itemsValue, offsetValue, countValue, translationValue) {
    const text = String(translationValue == null ? "" : translationValue);
    if (!text || (!text.includes("[") && !text.includes("{") && !text.includes("\\"))) return "";
    const source = sourceTextForRange(itemsValue, offsetValue, countValue);
    for (const pattern of PROTOCOL_LEAK_PATTERNS) {
      if (pattern.target.test(text) && !pattern.source.test(source)) {
        return `protocol syntax leaked into translation at offset ${Math.max(0, Math.floor(Number(offsetValue) || 0))}`;
      }
    }
    return "";
  }

  // `>>` is a source-side speaker-turn marker. Return the separators that
  // belong before each aligned translation chunk, without changing the
  // normal compact CJK joining rule for ordinary linguistic chunks.
  function speakerSwitchSeparators(chunksValue, itemsValue) {
    const chunks = Array.isArray(chunksValue) ? chunksValue : [];
    const items = Array.isArray(itemsValue) ? itemsValue : [];
    const separators = [];
    let offset = 0;
    for (let index = 0; index < chunks.length; index++) {
      const chunk = chunks[index] || {};
      const ids = Array.isArray(chunk.ids) ? chunk.ids : [];
      const boundary = index > 0 && (
        isSpeakerSwitchMarker(items[offset] && items[offset].text) ||
        isSpeakerSwitchMarker(items[offset - 1] && items[offset - 1].text)
      );
      separators.push(boundary);
      offset += ids.length;
    }
    return separators;
  }

  function jsonObjectFromText(value) {
    const text = typeof value === "string" ? value.trim() : "";
    if (!text) return null;
    const candidates = [text];
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced && fenced[1]) candidates.push(fenced[1].trim());
    const firstBrace = text.indexOf("{");
    const lastBrace = text.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      candidates.push(text.slice(firstBrace, lastBrace + 1));
    }
    for (const candidate of new Set(candidates)) {
      try {
        const parsed = JSON.parse(candidate);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
      } catch (_e) { /* try the next common response wrapper */ }
    }
    return null;
  }

  function hasOwn(value, key) {
    return !!value && Object.prototype.hasOwnProperty.call(value, key);
  }

  function containsLegacyAlignmentIds(value, depth = 0) {
    if (!value || typeof value !== "object" || depth > 16) return false;
    if (hasOwn(value, "ids") || hasOwn(value, "deferred_ids")) return true;
    const children = Array.isArray(value) ? value : Object.values(value);
    return children.some((child) => containsLegacyAlignmentIds(child, depth + 1));
  }

  function aiJsonlRangeIds(stateValue, startValue, endValue, offsetValue) {
    const state = stateValue && typeof stateValue === "object" ? stateValue : null;
    const offset = Math.max(0, Math.floor(Number(offsetValue) || 0));
    if (!state || !Array.isArray(state.expected)) {
      return { ids: [], error: `invalid JSONL range at offset ${offset}` };
    }
    const start = compactJsonlCoordinate(startValue);
    const end = compactJsonlCoordinate(endValue);
    if (start == null || end == null || end < start) {
      return { ids: [], error: `invalid JSONL range at offset ${offset}` };
    }
    const count = end - start + 1;
    if (!Number.isSafeInteger(count) || offset + count > state.expected.length) {
      return {
        ids: [],
        error: `unexpected JSONL position ${end} at offset ${Math.min(
          state.expected.length, offset + Math.max(0, count - 1)
        )}`
      };
    }
    if (start !== offset) {
      return { ids: [], error: `unexpected JSONL position ${start} at offset ${offset}` };
    }
    return { ids: state.expected.slice(offset, offset + count), error: "" };
  }

  function segmentedTranslationsFromJsonText(value, items, diagnostics, targetLang, sourceLang, options) {
    const allowPartial = !!(options && options.allowPartial);
    const reject = (reason) => {
      if (diagnostics && typeof diagnostics === "object") diagnostics.reason = reason;
      return null;
    };
    const parsed = jsonObjectFromText(value);
    if (containsLegacyAlignmentIds(parsed)) {
      return reject("legacy ids arrays are not supported; use start/end ranges");
    }
    let segments = parsed && parsed.segments;
    if ((!Array.isArray(segments) || !segments.length) && allowPartial &&
        typeof extractLeadingSegmentObjects === "function") {
      const recovered = extractLeadingSegmentObjects(value);
      if (recovered.length && !containsLegacyAlignmentIds(recovered)) segments = recovered;
    }
    if (!Array.isArray(segments) || !segments.length || !Array.isArray(items) || !items.length) {
      return reject("missing segments or current cue items");
    }
    const expected = items.map((item) => String(item && item.id));
    const translations = [];
    let cursor = 0;
    const stopOrReject = (reason) => allowPartial && translations.length > 0 ? "break" : reject(reason);
    for (const segment of segments) {
      const range = aiJsonlRangeIds(
        { expected }, segment && segment.start, segment && segment.end, cursor
      );
      const ids = range.ids;
      const rawTranslation = segment && segment.translation;
      const translation = normalizeTranslatedText(rawTranslation);
      const protocolLeak = protocolLeakReason(items, cursor, ids.length, rawTranslation);
      const untranslated = translation && untranslatedRangeReason(
        items, cursor, ids.length, translation, sourceLang, targetLang
      );
      if (range.error || !ids.length || !translation || protocolLeak || untranslated ||
          cursor + ids.length > expected.length) {
        const res = stopOrReject(range.error || protocolLeak || untranslated ||
          `invalid segment at cue offset ${cursor}`);
        if (res === "break") break;
        return res;
      }
      // A model-selected segment may not cross a locally established hard
      // timing boundary (the flag belongs to the item before the boundary).
      let crossedHard = "";
      for (let i = cursor; i < cursor + ids.length - 1; i++) {
        if (items[i] && items[i].hardAfter) { crossedHard = `segment crosses hard boundary after cue ${expected[i]}`; break; }
      }
      if (crossedHard) { const res = stopOrReject(crossedHard); if (res === "break") break; return res; }
      const firstItem = items[cursor] || {};
      const lastItem = items[cursor + ids.length - 1] || {};
      const durationMs = parseFinite(lastItem.endMs) - parseFinite(firstItem.startMs);
      const sourceChars = items.slice(cursor, cursor + ids.length)
        .reduce((sum, item) => sum + String(item && item.text || "").length, 0);
      if (ids.length > 1 && aiUnitOversized(durationMs, sourceChars)) {
        const res = stopOrReject(`oversized segment ${ids[0]}-${ids[ids.length - 1]}: ${durationMs}ms, ${sourceChars} chars`);
        if (res === "break") break;
        return res;
      }
      const unitId = `semantic-${ids[0]}-${ids[ids.length - 1]}`;
      for (const id of ids) translations.push({ id, translation, unitId });
      cursor += ids.length;
    }
    if (cursor !== expected.length) {
      if (allowPartial && translations.length > 0) {
        Object.defineProperties(translations, {
          deferredIds: { value: expected.slice(cursor), configurable: true },
          streamPartial: { value: true, configurable: true }
        });
        if (diagnostics && typeof diagnostics === "object") diagnostics.reason = "";
        return translations;
      }
      return reject(`missing cue coverage after offset ${cursor}`);
    }
    if (diagnostics && typeof diagnostics === "object") diagnostics.reason = "";
    return translations;
  }

  function joinTranslatedParts(values, targetLang, speakerSwitchesValue) {
    const speakerSwitches = Array.isArray(speakerSwitchesValue) ? speakerSwitchesValue : [];
    const parts = (Array.isArray(values) ? values : [])
      .map((value, index) => {
        const raw = value && typeof value === "object" && !Array.isArray(value)
          ? value.translation : value;
        return {
          text: normalizeTranslatedText(raw),
          sentenceBoundaryAfter: !!(value && typeof value === "object" &&
            value.sentenceBoundaryAfter === true) || endsWithSentenceStop(raw),
          speakerSwitchBefore: !!speakerSwitches[index]
        };
      })
      .filter((part) => part.text);
    if (!parts.length) return "";
    const compact = /^(?:zh|ja|ko)(?:-|$)/i.test(String(targetLang || ""));
    let out = parts[0].text;
    for (let i = 1; i < parts.length; i++) {
      const part = parts[i].text;
      const nextIsPunctuation = /^[,.;:!?。，；：！？、)）\]】}」』]/.test(part);
      const asciiBoundary = /[A-Za-z0-9]$/.test(out) && /^[A-Za-z0-9]/.test(part);
      const sentenceBoundary = parts[i - 1].sentenceBoundaryAfter;
      const compactSeparator = asciiBoundary || sentenceBoundary ? " " : "";
      const finalSeparator = parts[i].speakerSwitchBefore ? " "
        : nextIsPunctuation ? "" : compact ? compactSeparator : " ";
      out += finalSeparator + part;
    }
    return out.trim();
  }

  // Base helpers shared with shared/translation-jsonl.js; "__" keys are
  // dropped when shared.js assembles the public API.
  internal.__translationBase = Object.freeze({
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
  });
  Object.assign(internal, {
    normalizeTranslatedText,
    speakerSwitchSeparators,
    segmentedTranslationsFromJsonText,
    joinTranslatedParts
  });
})();
