// Session-to-transcript builder and manual term-lock persistence for the
// interactive bilingual transcript sidebar. Purely local; zero API calls.

import {
  AI_CHANNEL_GLOSSARY_REVISION_KEY,
  AI_CHANNEL_GLOSSARY_STORE_KEY,
  MAX_GLOSSARY_ENTRIES_PER_CHANNEL,
  mergeGlossaryEntries,
  normalizeChannelGlossaryStore,
  normalizeChannelId
} from "../shared/context-metadata.ts";
import { isSameLanguage, parseFiniteNumber } from "../shared/core.ts";
import { isVisibleElementBox } from "../shared/display.ts";
import { joinTranslatedParts } from "../shared/translation.ts";
import type { CueItem, TranscriptEntry } from "../shared/types.ts";
import {
  ensureDomFallbackVideoMetadata,
  manualTranslationSelected,
  manualTranslationTextAt
} from "./bridge.ts";
import { refreshActiveChannelGlossary } from "./channel-glossary.ts";
import { mergeCueTexts } from "./display.ts";
import { groupKey } from "./semantic.ts";
import { captionSession } from "./session.ts";
import { extensionContextAlive, sendRuntimeMessage, settings } from "./state-ui.ts";

function cueEndMsClamped(cue: Pick<CueItem, "start" | "end" | "dur">, startMs: number): number {
  const rawEnd = parseFiniteNumber(cue.end);
  if (Number.isFinite(rawEnd)) return Math.max(startMs, rawEnd);
  const rawDur = parseFiniteNumber(cue.dur);
  return startMs + (Number.isFinite(rawDur) && rawDur > 0 ? rawDur : 0);
}

// Shared two-pointer alignment for matching a source cue against a manual
// translation cue track without skipping or letting negative durations break overlap.
export function alignManualTranslationForCue(
  startMs: number,
  endMs: number,
  manualList: CueItem[] | null | undefined,
  cursor: number,
  manualLang: string,
  fallbackAt?: ((ms: number) => string) | null
): { text: string; nextCursor: number } {
  let nextCursor = Math.max(0, cursor);
  if (!Array.isArray(manualList) || !manualList.length) {
    return { text: "", nextCursor };
  }
  const safeStart = Math.max(0, startMs);
  const safeEnd = Math.max(safeStart, endMs);
  while (nextCursor < manualList.length) {
    const item = manualList[nextCursor];
    const itemStart = Math.max(0, parseFiniteNumber(item && item.start) || 0);
    const itemEnd = cueEndMsClamped(item, itemStart);
    if (itemEnd > safeStart) break;
    nextCursor++;
  }
  const overlapping: string[] = [];
  for (let j = nextCursor; j < manualList.length; j++) {
    const item = manualList[j];
    const itemStart = Math.max(0, parseFiniteNumber(item && item.start) || 0);
    if (itemStart >= safeEnd) break;
    const itemEnd = cueEndMsClamped(item, itemStart);
    if (itemEnd > safeStart) {
      const trimmed = String(item.text || "").trim();
      if (trimmed) overlapping.push(trimmed);
    }
  }
  let text = overlapping.length ? joinTranslatedParts(overlapping, manualLang) : "";
  if (!text && typeof fallbackAt === "function") {
    const mid = safeStart + Math.max(0, (safeEnd - safeStart) / 2);
    text = fallbackAt(mid) || fallbackAt(safeStart);
  }
  return { text, nextCursor };
}

// Build the full-video bilingual transcript strictly from local memory / ledger.
// Never triggers any network or translation API request.
export function buildSessionTranscriptEntries(): TranscriptEntry[] {
  const cueList = captionSession.cueList;
  if (!Array.isArray(cueList) || !cueList.length) return [];

  if (typeof manualTranslationSelected === "function" && manualTranslationSelected()) {
    const manualList = captionSession.translationCueList;
    const selectedId = captionSession.selectedTranslationTrackId;
    const selectedTrack = Array.isArray(captionSession.availableCaptionTracks) &&
      captionSession.availableCaptionTracks.find((item) => item && item.id === selectedId);
    const manualLang = (selectedTrack && selectedTrack.languageCode) || settings.targetLang;
    let manualCursor = 0;
    const out: TranscriptEntry[] = [];
    for (let i = 0; i < cueList.length; i++) {
      const cue = cueList[i];
      const source = String((cue && cue.text) || "").trim();
      if (!source) continue;
      const startMs = Math.max(0, Math.round(parseFiniteNumber(cue.start) || 0));
      const endMs = Math.round(cueEndMsClamped(cue, startMs));
      const aligned = alignManualTranslationForCue(
        startMs,
        endMs,
        manualList,
        manualCursor,
        manualLang,
        typeof manualTranslationTextAt === "function" ? manualTranslationTextAt : null
      );
      manualCursor = aligned.nextCursor;
      out.push({
        id: `manual-${i}`,
        startMs,
        endMs,
        firstGroup: -1,
        lastGroup: -1,
        source,
        translation: aligned.text,
        translated: !!aligned.text
      });
    }
    return out;
  }

  const groups = captionSession.sentGroups;
  if (!Array.isArray(groups) || !groups.length) {
    return cueList.map((cue, idx) => {
      const startMs = Math.max(0, Math.round(Number(cue.start) || 0));
      const endMs = Math.max(
        startMs,
        Math.round(Number(cue.end != null ? cue.end : startMs + (Number(cue.dur) || 0)))
      );
      return {
        id: `cue-${idx}`,
        startMs,
        endMs,
        firstGroup: -1,
        lastGroup: -1,
        source: String(cue.text || "").trim(),
        translation: "",
        translated: false
      };
    }).filter((entry) => !!entry.source);
  }

  const sameLang = isSameLanguage(captionSession.cueSourceLang, settings.targetLang);
  const out: TranscriptEntry[] = [];
  let g = 0;
  while (g < groups.length) {
    const key = groupKey(g);
    const trans = sameLang ? "" : (captionSession.transCache.get(key) || "");
    const unitId = sameLang ? "" : (captionSession.semanticUnitCache.get(key) || "");
    if (trans && unitId) {
      const firstGroup = g;
      const parts = [groups[g]];
      let endMs = Math.max(0, Math.round(Number(groups[g].end) || Number(groups[g].start) || 0));
      const startMs = Math.max(0, Math.round(Number(groups[g].start) || 0));
      const cachedSource = (captionSession.semanticSourceCache &&
        captionSession.semanticSourceCache.get(key)) || "";
      g++;
      while (g < groups.length && captionSession.semanticUnitCache.get(groupKey(g)) === unitId) {
        parts.push(groups[g]);
        const atomEnd = Math.max(0, Math.round(Number(groups[g].end) || Number(groups[g].start) || 0));
        if (atomEnd > endMs) endMs = atomEnd;
        g++;
      }
      const source = cachedSource || mergeCueTexts(parts);
      out.push({
        id: unitId,
        startMs,
        endMs: Math.max(startMs, endMs),
        firstGroup,
        lastGroup: g - 1,
        source,
        translation: trans,
        translated: true
      });
      continue;
    }

    // Untranslated or same-language segment: group contiguous atoms into a
    // clean cue/clause-sized line so full-video search and click-to-seek cover
    // the entire timeline without triggering extra API requests.
    const firstGroup = g;
    const parts = [groups[g]];
    const startMs = Math.max(0, Math.round(Number(groups[g].start) || 0));
    let endMs = Math.max(startMs, Math.round(Number(groups[g].end) || startMs));
    let charCount = String(groups[g].text || "").length;
    g++;
    while (g < groups.length) {
      const nextKey = groupKey(g);
      if (!sameLang && captionSession.transCache.get(nextKey) &&
          captionSession.semanticUnitCache.get(nextKey)) {
        break;
      }
      const prev = groups[g - 1];
      if (prev.hardAfter || prev.softAfter) break;
      const nextText = String(groups[g].text || "");
      const prevText = String(prev.text || "").trim();
      if (/[.!?…。！？]$/.test(prevText) && charCount >= 28) break;
      if (charCount + nextText.length > 130) break;
      parts.push(groups[g]);
      charCount += nextText.length + 1;
      const atomEnd = Math.max(0, Math.round(Number(groups[g].end) || Number(groups[g].start) || 0));
      if (atomEnd > endMs) endMs = atomEnd;
      g++;
    }
    const source = mergeCueTexts(parts);
    if (source) {
      out.push({
        id: `raw-${firstGroup}-${g - 1}`,
        startMs,
        endMs: Math.max(startMs, endMs),
        firstGroup,
        lastGroup: g - 1,
        source,
        translation: "",
        translated: false
      });
    }
  }
  return out;
}

export function cleanSelectedTranscriptTerm(rawValue: unknown): string {
  const text = String(rawValue == null ? "" : rawValue)
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[\s.,!?;:()[\]{}"'“”‘’«»《》「」『』<>·•—–-]+/, "")
    .replace(/[\s.,!?;:()[\]{}"'“”‘’«»《》「」『』<>·•—–-]+$/, "")
    .trim();
  if (!text || text.length > 80) return "";
  return text;
}

export type SidebarTermLockOutcome =
  | { ok: true; source: string; target: string; channelId: string }
  | { ok: false; reason: "invalid" | "nochannel" | "storage" };

function sendMutateGlossaryRuntime(payload: Record<string, unknown>): Promise<boolean> {
  if (typeof sendRuntimeMessage !== "function" ||
      typeof chrome === "undefined" || !chrome || !chrome.runtime ||
      typeof chrome.runtime.getURL !== "function") {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), 4000);
    const sent = sendRuntimeMessage(payload, (resp, runtimeError) => {
      if (runtimeError || !resp || typeof resp !== "object") { finish(false); return; }
      finish((resp as { ok?: unknown }).ok === true);
    });
    if (!sent) finish(false);
  });
}

export async function persistSidebarGlossaryTerm(
  sourceValue: unknown,
  targetValue: unknown
): Promise<SidebarTermLockOutcome> {
  const source = cleanSelectedTranscriptTerm(sourceValue);
  const target = String(targetValue == null ? "" : targetValue)
    .replace(/\s+/g, " ").trim().slice(0, 80);
  if (!source || !target) return { ok: false, reason: "invalid" };
  if (typeof ensureDomFallbackVideoMetadata === "function") ensureDomFallbackVideoMetadata();
  const meta = captionSession.videoMetadata;
  const channelId = normalizeChannelId(meta && meta.channelId);
  if (!channelId) return { ok: false, reason: "nochannel" };
  if (!extensionContextAlive() || typeof chrome === "undefined" || !chrome.storage || !chrome.storage.local) {
    return { ok: false, reason: "storage" };
  }
  try {
    const channelName = (meta && meta.channelName) || channelId;
    const persistedViaBg = await sendMutateGlossaryRuntime({
      type: "mutateGlossary",
      action: "upsertChannelTerm",
      channelId,
      channelName,
      source,
      target,
      origin: "manual",
      mutationSource: "sidebar-manual"
    });
    if (!persistedViaBg) {
      const got = (await chrome.storage.local.get({
        [AI_CHANNEL_GLOSSARY_STORE_KEY]: {},
        [AI_CHANNEL_GLOSSARY_REVISION_KEY]: null
      })) as Record<string, unknown>;
      const store = normalizeChannelGlossaryStore(got && got[AI_CHANNEL_GLOSSARY_STORE_KEY]);
      const prev = store[channelId];
      const now = Date.now();
      const merged = mergeGlossaryEntries(
        prev ? prev.entries : [],
        [{ source, target, origin: "manual", lastSeenAt: now }],
        { origin: "manual", now, limit: MAX_GLOSSARY_ENTRIES_PER_CHANNEL }
      );
      store[channelId] = {
        channelId,
        channelName: (meta && meta.channelName) || (prev && prev.channelName) || channelId,
        entries: merged,
        updatedAt: now
      };
      const prevRevObj = got && got[AI_CHANNEL_GLOSSARY_REVISION_KEY] as { rev?: unknown } | null | undefined;
      const prevRev = Math.max(0, Number(prevRevObj && prevRevObj.rev) || 0);
      await chrome.storage.local.set({
        [AI_CHANNEL_GLOSSARY_STORE_KEY]: store,
        [AI_CHANNEL_GLOSSARY_REVISION_KEY]: {
          rev: prevRev + 1,
          channelId,
          source: "sidebar-manual",
          at: now
        }
      });
    }
    if (typeof refreshActiveChannelGlossary === "function") {
      await refreshActiveChannelGlossary(channelId, "sidebar-manual", { allowRestart: false });
    }
    return { ok: true, source, target, channelId };
  } catch (_e) {
    return { ok: false, reason: "storage" };
  }
}

// Ask the background AI to classify whether a newly locked term belongs to
// reusable cross-channel topic(s) and persist it into aiTopicGlossariesV1.
export function requestAiTopicForLockedTerm(
  source: string,
  target: string,
  channelId: string,
  onClassified?: (topics: string[]) => void
): boolean {
  const videoId = String(captionSession.cueVideoId || captionSession.currentVideoId || "");
  if (!videoId || typeof sendRuntimeMessage !== "function") return false;
  return sendRuntimeMessage({
    type: "classifyLockedTerm",
    videoId,
    channelId,
    source,
    target,
    videoMetadata: captionSession.videoMetadata || null,
    debug: !!settings.debugEnabled
  }, (resp, runtimeError) => {
    if (runtimeError || !resp || typeof resp !== "object") return;
    if (String(captionSession.currentVideoId || "") !== videoId) return;
    const rec = resp as { ok?: unknown; scope?: unknown; topics?: unknown };
    const topics = Array.isArray(rec.topics)
      ? rec.topics.map((v) => String(v || "").trim()).filter(Boolean) : [];
    if (rec.ok && rec.scope === "topic" && topics.length) {
      if (typeof refreshActiveChannelGlossary === "function") {
        void refreshActiveChannelGlossary(channelId, "sidebar-manual", { allowRestart: false });
      }
      if (typeof onClassified === "function") onClassified(topics);
    }
  });
}

export function appendHighlightedText(parent: HTMLElement, text: string, terms: string[]): void {
  if (!text) return;
  if (!terms.length) {
    parent.textContent = text;
    return;
  }
  const lower = text.toLocaleLowerCase();
  const spans: Array<[number, number]> = [];
  for (const term of terms) {
    if (!term) continue;
    let pos = 0;
    while (pos < lower.length) {
      const idx = lower.indexOf(term, pos);
      if (idx < 0) break;
      spans.push([idx, idx + term.length]);
      pos = idx + term.length;
    }
  }
  if (!spans.length) {
    parent.textContent = text;
    return;
  }
  spans.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged: Array<[number, number]> = [];
  for (const span of spans) {
    const prev = merged[merged.length - 1];
    if (prev && span[0] <= prev[1]) prev[1] = Math.max(prev[1], span[1]);
    else merged.push([span[0], span[1]]);
  }
  let cursor = 0;
  for (const [start, end] of merged) {
    if (start > cursor) parent.appendChild(document.createTextNode(text.slice(cursor, start)));
    const mark = document.createElement("mark");
    mark.className = "ytds-ts-hl";
    mark.textContent = text.slice(start, end);
    parent.appendChild(mark);
    cursor = end;
  }
  if (cursor < text.length) parent.appendChild(document.createTextNode(text.slice(cursor)));
}

export function readOrigSelectionInContainer(listEl: HTMLElement | null): string {
  if (!listEl || typeof window === "undefined" || typeof window.getSelection !== "function") {
    return "";
  }
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed) return "";
  const text = cleanSelectedTranscriptTerm(sel.toString());
  if (!text) return "";
  const anchorEl = sel.anchorNode && (sel.anchorNode.nodeType === 3
    ? sel.anchorNode.parentElement : (sel.anchorNode as Element));
  const focusEl = sel.focusNode && (sel.focusNode.nodeType === 3
    ? sel.focusNode.parentElement : (sel.focusNode as Element));
  if (!anchorEl || !focusEl || typeof anchorEl.closest !== "function" || typeof focusEl.closest !== "function") {
    return "";
  }
  const origAnchor = anchorEl.closest(".ytds-ts-orig");
  const origFocus = focusEl.closest(".ytds-ts-orig");
  if (!origAnchor || origAnchor !== origFocus) return "";
  if (!listEl.contains(origAnchor)) return "";
  return text;
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (_e) { /* fall through to textarea copy */ }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    ta.style.pointerEvents = "none";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch (_e) {
    return false;
  }
}

const SECONDARY_CONTAINER_SELECTORS = [
  "ytd-watch-flexy #secondary-inner",
  "ytd-watch-grid #secondary-inner",
  "#secondary-inner",
  "ytd-watch-flexy #secondary",
  "ytd-watch-grid #secondary",
  "#secondary",
  "#related"
];

export function findSecondaryContainer(): Element | null {
  if (typeof document === "undefined" || !document) return null;
  let fallback: Element | null = null;
  for (const selector of SECONDARY_CONTAINER_SELECTORS) {
    const candidates: Element[] = typeof document.querySelectorAll === "function"
      ? Array.from(document.querySelectorAll(selector))
      : (() => {
          const one = document.querySelector(selector);
          return one ? [one] : [];
        })();
    for (const el of candidates) {
      if (!el || el.isConnected === false) continue;
      if (isVisibleElementBox(el)) return el;
      if (!fallback && !(typeof el.closest === "function" && el.closest("[hidden]"))) {
        fallback = el;
      }
    }
  }
  return fallback;
}
