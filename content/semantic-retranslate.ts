// Targeted sentence/unit re-translation (Feature #2).
// Re-translates one or more specific semantic ranges with bypassCache: true and
// the current channel/topic glossary, then atomically replaces the session caches,
// display cache, persistent ledger, overlay, and transcript sidebar.

import { isSameLanguage, normalizeAiMaxConcurrency, parseFiniteNumber } from "../shared/core.ts";
import type { AlignedChunk, TranscriptEntry, TranslationItem } from "../shared/types.ts";
import { emitDebug } from "./diagnostics.ts";
import {
  cacheAiDisplayNeighborhood,
  mergeCueTexts,
  repaintActiveAiTranslation
} from "./display.ts";
import { aiBatchEntry, aiContextsForRange, groupKey } from "./semantic.ts";
import {
  captureCaptionSession,
  captionSession,
  emitCaptionSessionEvent,
  isCaptionSessionCurrent
} from "./session.ts";
import {
  extensionContextAlive,
  getVideo,
  sendRuntimeMessage,
  settings
} from "./state-ui.ts";
import { flushAiLedger, recordAiLedgerUnits } from "./translation-ledger.ts";
import type { CommittedSemanticUnit } from "./types.ts";

export interface RetranslateRange {
  firstGroup: number;
  lastGroup: number;
}

export interface RetranslateOutcome {
  ok: boolean;
  updatedUnits: number;
  failedRanges: number;
  error?: string;
}

const MAX_RETRANSLATE_RANGES = 25;
let retranslateSerial = 0;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isAsciiWordTerm(term: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9 _'-]*[A-Za-z0-9]$/.test(term) || /^[A-Za-z0-9]$/.test(term);
}

// Find already-translated AI semantic transcript entries whose source mentions `term`.
export function findEntriesMatchingTerm(
  entries: TranscriptEntry[],
  termValue: unknown,
  maxMatches = MAX_RETRANSLATE_RANGES
): TranscriptEntry[] {
  const term = String(termValue == null ? "" : termValue).replace(/\s+/g, " ").trim();
  if (!term || !Array.isArray(entries) || !entries.length) return [];
  const cap = Math.max(1, Math.min(MAX_RETRANSLATE_RANGES, Math.floor(maxMatches) || MAX_RETRANSLATE_RANGES));
  const useWordBoundary = isAsciiWordTerm(term);
  const pattern = useWordBoundary
    ? new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(term)}(?![A-Za-z0-9])`, "i")
    : null;
  const lowerTerm = term.toLowerCase();
  const out: TranscriptEntry[] = [];
  for (const entry of entries) {
    if (!entry || !entry.translated || entry.firstGroup < 0 || entry.lastGroup < entry.firstGroup) continue;
    const src = String(entry.source || "");
    if (!src) continue;
    const matched = pattern ? pattern.test(src) : src.toLowerCase().includes(lowerTerm);
    if (matched) {
      out.push(entry);
      if (out.length >= cap) break;
    }
  }
  return out;
}

function buildFallbackBatchEntry(groupIdx: number) {
  if (typeof aiBatchEntry === "function") return aiBatchEntry(groupIdx);
  const groups = captionSession.sentGroups || [];
  const g = groups[groupIdx];
  const startMs = Math.max(0, Math.round(parseFiniteNumber(g && g.start) || 0));
  const endMs = Math.max(startMs, Math.round(parseFiniteNumber(g && g.end) || startMs));
  return {
    id: String(groupIdx),
    cueId: String(g && Number.isInteger(g.startIdx) ? g.startIdx : groupIdx),
    text: String((g && g.text) || ""),
    startMs,
    endMs,
    pauseAfterMs: Math.max(0, Math.round(parseFiniteNumber(g && g.pauseAfterMs) || 0)),
    softAfter: !!(g && g.softAfter),
    hardAfter: !!(g && g.hardAfter)
  };
}

function buildRangeContexts(firstGroup: number, lastGroup: number) {
  if (typeof aiContextsForRange === "function") {
    return aiContextsForRange(firstGroup, lastGroup);
  }
  const groups = captionSession.sentGroups || [];
  const before = [];
  for (let i = Math.max(0, firstGroup - 4); i < firstGroup; i++) {
    if (groups[i] && groups[i].text) before.push({ id: String(i), text: groups[i].text });
  }
  const after = [];
  for (let i = lastGroup + 1; i <= Math.min(groups.length - 1, lastGroup + 4); i++) {
    if (groups[i] && groups[i].text) after.push({ id: String(i), text: groups[i].text });
  }
  return { contextBefore: before, contextAfter: after };
}

function extractCommittedUnitsForRange(
  translations: TranslationItem[],
  firstGroup: number,
  lastGroup: number
): CommittedSemanticUnit[] {
  const groups = captionSession.sentGroups || [];
  const byId = new Map<number, TranslationItem>();
  for (const item of translations) {
    const id = parseFiniteNumber(item && item.id);
    if (Number.isInteger(id) && id >= firstGroup && id <= lastGroup) {
      byId.set(id, item);
    }
  }
  for (let id = firstGroup; id <= lastGroup; id++) {
    const item = byId.get(id);
    if (!item || !String(item.translation || "").trim()) return [];
  }
  const units: CommittedSemanticUnit[] = [];
  let cursor = firstGroup;
  while (cursor <= lastGroup) {
    const head = byId.get(cursor)!;
    const rawUnitId = String(head.unitId || "");
    const translation = String(head.translation || "").trim();
    const members = [cursor];
    let end = cursor;
    while (end + 1 <= lastGroup) {
      const next = byId.get(end + 1)!;
      if (rawUnitId && String(next.unitId || "") === rawUnitId &&
          String(next.translation || "").trim() === translation) {
        end++;
        members.push(end);
      } else {
        break;
      }
    }
    const unitId = `semantic-${members[0]}-${members[members.length - 1]}`;
    const source = typeof mergeCueTexts === "function"
      ? mergeCueTexts(members.map((id) => groups[id]).filter(Boolean))
      : members.map((id) => String((groups[id] && groups[id].text) || "")).filter(Boolean).join(" ");
    const alignedChunks: AlignedChunk[] | null = Array.isArray(head.alignedChunks) && head.alignedChunks.length
      ? head.alignedChunks.map((ch) => ({
          ids: Array.isArray(ch.ids) ? ch.ids.map(String) : [],
          translation: String(ch.translation || ""),
          ...(ch.sentenceBoundaryAfter ? { sentenceBoundaryAfter: true } : {})
        }))
      : null;
    units.push({ unitId, members, translation, source, alignedChunks });
    cursor = end + 1;
  }
  return units;
}

function sendTargetedTranslateBatch(
  range: RetranslateRange,
  reason: string
): Promise<{ ok: boolean; translations?: TranslationItem[]; error?: string }> {
  const videoId = String(captionSession.cueVideoId || captionSession.currentVideoId || "");
  if (!videoId || !extensionContextAlive()) return Promise.resolve({ ok: false, error: "unavailable" });
  const items: Array<ReturnType<typeof buildFallbackBatchEntry>> = [];
  for (let id = range.firstGroup; id <= range.lastGroup; id++) {
    items.push(buildFallbackBatchEntry(id));
  }
  if (!items.length) return Promise.resolve({ ok: false, error: "empty-range" });
  const { contextBefore, contextAfter } = buildRangeContexts(range.firstGroup, range.lastGroup);
  const requestId = `retranslate-${++retranslateSerial}`;
  const video = typeof getVideo === "function" ? getVideo() : null;
  const activeMeta = captionSession.videoMetadata || null;
  const activeGlossary = Array.isArray(captionSession.channelGlossary) && captionSession.channelGlossary.length
    ? captionSession.channelGlossary : null;
  const maxConc = normalizeAiMaxConcurrency(settings.aiMaxConcurrency, 4);

  return new Promise((resolve) => {
    const sent = sendRuntimeMessage({
      type: "translateBatch",
      maxConcurrency: maxConc,
      commitGuardLocal: -1,
      debug: !!settings.debugEnabled,
      requestId,
      videoId,
      videoTimeMs: Math.round(((video && video.currentTime) || 0) * 1000),
      targetLang: settings.targetLang,
      sourceLang: captionSession.cueSourceLang,
      coreStart: range.firstGroup,
      coreEnd: range.lastGroup,
      requestStart: range.firstGroup,
      requestEnd: range.lastGroup,
      bypassCache: true,
      urgent: true,
      focusGeneration: captionSession.semanticFocusGeneration || 0,
      ...(activeMeta ? { videoMetadata: activeMeta } : {}),
      ...(activeGlossary ? { channelGlossary: activeGlossary } : {}),
      items,
      contextBefore,
      contextAfter
    }, (resp, runtimeError) => {
      if (runtimeError || !resp || typeof resp !== "object") {
        resolve({ ok: false, error: runtimeError ? String(runtimeError.message || "runtime error") : "failed" });
        return;
      }
      const r = resp as { ok?: unknown; translations?: unknown; error?: unknown };
      if (r.ok === true && Array.isArray(r.translations)) {
        resolve({ ok: true, translations: r.translations as TranslationItem[] });
      } else {
        resolve({ ok: false, error: String(r.error || "retranslation failed") });
      }
    });
    if (!sent) resolve({ ok: false, error: "context-invalidated" });
    if (typeof emitDebug === "function") {
      emitDebug("semantic-targeted-retranslate-start", {
        requestId,
        reason,
        firstGroup: range.firstGroup,
        lastGroup: range.lastGroup,
        glossaryCount: activeGlossary ? activeGlossary.length : 0
      });
    }
  });
}

export async function retranslateSemanticEntries(
  rangesValue: RetranslateRange[],
  reason = "sidebar-retranslate"
): Promise<RetranslateOutcome> {
  const groups = captionSession.sentGroups;
  if (!settings.enabled || !Array.isArray(groups) || !groups.length) {
    return { ok: false, updatedUnits: 0, failedRanges: 0, error: "no-track" };
  }
  if (isSameLanguage(captionSession.cueSourceLang, settings.targetLang)) {
    return { ok: false, updatedUnits: 0, failedRanges: 0, error: "same-language" };
  }

  // Deduplicate & bound ranges.
  const seen = new Set<string>();
  const cleanRanges: RetranslateRange[] = [];
  for (const raw of Array.isArray(rangesValue) ? rangesValue : []) {
    if (!raw) continue;
    const first = Math.floor(parseFiniteNumber(raw.firstGroup));
    const last = Math.floor(parseFiniteNumber(raw.lastGroup));
    if (!Number.isInteger(first) || !Number.isInteger(last) ||
        first < 0 || last < first || last >= groups.length) continue;
    const key = `${first}:${last}`;
    if (seen.has(key)) continue;
    seen.add(key);
    cleanRanges.push({ firstGroup: first, lastGroup: last });
    if (cleanRanges.length >= MAX_RETRANSLATE_RANGES) break;
  }
  if (!cleanRanges.length) return { ok: false, updatedUnits: 0, failedRanges: 0, error: "empty" };

  const token = typeof captureCaptionSession === "function" ? captureCaptionSession() : null;
  let updatedUnits = 0;
  let failedRanges = 0;
  let lastError = "";
  const allCommitted: CommittedSemanticUnit[] = [];
  const allMembers: number[] = [];

  for (const range of cleanRanges) {
    if (token && typeof isCaptionSessionCurrent === "function" && !isCaptionSessionCurrent(token)) {
      return { ok: false, updatedUnits, failedRanges, error: "session-changed" };
    }
    const resp = await sendTargetedTranslateBatch(range, reason);
    if (token && typeof isCaptionSessionCurrent === "function" && !isCaptionSessionCurrent(token)) {
      return { ok: false, updatedUnits, failedRanges, error: "session-changed" };
    }
    if (!resp.ok || !Array.isArray(resp.translations)) {
      failedRanges++;
      lastError = resp.error || "retranslation failed";
      continue;
    }
    const units = extractCommittedUnitsForRange(resp.translations, range.firstGroup, range.lastGroup);
    if (!units.length) {
      failedRanges++;
      lastError = "invalid-range-coverage";
      continue;
    }
    // Remove stale aligned chunks for any overwritten unit IDs.
    const oldUnitIds = new Set<string>();
    for (let id = range.firstGroup; id <= range.lastGroup; id++) {
      const oldId = captionSession.semanticUnitCache && captionSession.semanticUnitCache.get(groupKey(id));
      if (oldId) oldUnitIds.add(oldId);
    }
    if (captionSession.semanticAlignedChunksCache) {
      for (const oldId of oldUnitIds) captionSession.semanticAlignedChunksCache.delete(oldId);
    }
    for (const unit of units) {
      for (const id of unit.members) {
        const key = groupKey(id);
        captionSession.transCache.set(key, unit.translation);
        if (captionSession.semanticUnitCache) captionSession.semanticUnitCache.set(key, unit.unitId);
        if (captionSession.semanticSourceCache) captionSession.semanticSourceCache.set(key, unit.source || "");
      }
      if (unit.alignedChunks && unit.alignedChunks.length && captionSession.semanticAlignedChunksCache) {
        captionSession.semanticAlignedChunksCache.set(unit.unitId, unit.alignedChunks);
      }
      allCommitted.push(unit);
      allMembers.push(...unit.members);
      updatedUnits++;
    }
  }

  if (allCommitted.length) {
    if (typeof cacheAiDisplayNeighborhood === "function") {
      cacheAiDisplayNeighborhood(allMembers, true);
    }
    if (typeof recordAiLedgerUnits === "function") {
      recordAiLedgerUnits(allCommitted);
    }
    if (typeof flushAiLedger === "function") {
      void flushAiLedger();
    }
    if (typeof repaintActiveAiTranslation === "function") {
      repaintActiveAiTranslation();
    }
    emitCaptionSessionEvent("units-committed", true, {
      reason,
      updatedUnits
    });
  }

  return {
    ok: updatedUnits > 0,
    updatedUnits,
    failedRanges,
    ...(lastError ? { error: lastError } : {})
  };
}
