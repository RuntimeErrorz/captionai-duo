// SRT export and runtime message handling.
import { joinTranslatedParts } from "../shared/translation.ts";
import type { CueItem } from "../shared/types.ts";
import {
  captionTrackResponse,
  manualTranslationSelected,
  manualTranslationTextAt,
  requestCaptionTrackCatalog,
  setCaptionTrackSelection,
  setCaptionTranslationSelection
} from "./bridge.ts";
import { mergeCueTexts, scheduleAiDisplayReflow } from "./display.ts";
import { groupKey } from "./semantic.ts";
import { handleAiTranslationProgress } from "./semantic-progress.ts";
import type { TranslationProgressMessage } from "./semantic-progress.ts";
import { captionSession } from "./session.ts";
import { notifyTranscriptDataChanged } from "./transcript-sidebar.ts";
import {
  AI_REFLOW_KEYS,
  LIVE_STYLE_KEYS,
  settings,
  styleOverlay,
  uiDom,
  ZERO_DUR_FLOOR_MS
} from "./state-ui.ts";

// =========================================================================
// EXPORT (SRT download)
// =========================================================================
// Triggered from the popup via chrome.tabs.sendMessage. We build an .srt from
// the cue data and download it via a Blob + <a download> (no extra permission).

interface ContentRuntimeMessage {
  type?: string;
  trackId?: unknown;
  patch?: unknown;
  variant?: unknown;
  requestId?: unknown;
  videoId?: unknown;
  focusGeneration?: unknown;
  translations?: unknown;
}

export function handleContentRuntimeMessage(
  msg: ContentRuntimeMessage | null | undefined,
  _sender: chrome.runtime.MessageSender,
  sendResponse: (response?: unknown) => void
): boolean | void {
  if (!msg) return;
  if (msg.type === "translationBatchProgress") {
    sendResponse({ ok: handleAiTranslationProgress(msg as TranslationProgressMessage) });
    return;
  }
  if (msg.type === "getCaptionTracks") {
    if (typeof requestCaptionTrackCatalog === "function") {
      const tracks = Array.isArray(captionSession.availableCaptionTracks)
        ? captionSession.availableCaptionTracks : [];
      requestCaptionTrackCatalog(tracks.length === 0);
    }
    sendResponse(captionTrackResponse());
    return;
  }
  if (msg.type === "setCaptionTrack") {
    sendResponse(setCaptionTrackSelection(msg.trackId));
    return;
  }
  if (msg.type === "setTranslationTrack") {
    sendResponse(setCaptionTranslationSelection(msg.trackId));
    return;
  }
  if (msg.type === "settingsPatch") {
    const patch = msg.patch && typeof msg.patch === "object"
      ? (msg.patch as Record<string, unknown>) : {};
    const settingsRecord = settings as unknown as Record<string, unknown>;
    let styleChanged = false;
    let needDisplayReflow = false;
    for (const [key, value] of Object.entries(patch)) {
      if (!LIVE_STYLE_KEYS.has(key)) continue;
      if (settingsRecord[key] !== value) {
        styleChanged = true;
        if (AI_REFLOW_KEYS.has(key)) needDisplayReflow = true;
      }
      settingsRecord[key] = value;
    }
    if (styleChanged && uiDom.overlay) styleOverlay();
    if (needDisplayReflow) scheduleAiDisplayReflow(true);
    if (Object.prototype.hasOwnProperty.call(patch, "order") &&
        typeof notifyTranscriptDataChanged === "function") {
      notifyTranscriptDataChanged(true);
    }
    sendResponse({ ok: true });
    return;
  }
  if (msg.type !== "exportSrt") return;                   // not ours — ignore
  handleExport(String(msg.variant || ""))
    .then(sendResponse)
    .catch(() => sendResponse({ ok: false, reason: "nocues" }));
  return true;                                            // async reply
}

if (!(typeof window === "object" && window &&
    (window as Window & { __ytdsContentLoaded?: boolean }).__ytdsContentLoaded) &&
    typeof chrome !== "undefined" && chrome && chrome.runtime && chrome.runtime.onMessage) {
  chrome.runtime.onMessage.addListener(handleContentRuntimeMessage);
}

// ms -> "HH:MM:SS,mmm"
export function srtTime(ms: number): string {
  let n = Math.round(Number(ms));
  if (!isFinite(n) || n < 0) n = 0;
  const h = Math.floor(n / 3600000);
  const m = Math.floor((n % 3600000) / 60000);
  const s = Math.floor((n % 60000) / 1000);
  const ms3 = n % 1000;
  const p = (v: number, w: number): string => String(v).padStart(w, "0");
  return p(h, 2) + ":" + p(m, 2) + ":" + p(s, 2) + "," + p(ms3, 3);
}

export interface ExportCue {
  start: number;
  end?: number;
  dur?: number;
  text?: string;
  trans?: string;
}

// Build SRT text from start-sorted cues (ends computed). Returns {text,count}.
// "orig" | "trans" | "bi"; bilingual line order follows the user's order pref.
export function buildSrt(cues: ExportCue[], variant: string): { text: string; count: number } {
  const out: string[] = [];
  let n = 0;
  for (let i = 0; i < cues.length; i++) {
    const c = cues[i];
    let body: string;
    if (variant === "orig") {
      body = (c.text || "").trim();
    } else if (variant === "trans") {
      body = (c.trans || "").trim();
    } else {
      const o = (c.text || "").trim();
      const tr = (c.trans || "").trim();
      const top = settings.order === "trans-top" ? tr : o;
      const bottom = settings.order === "trans-top" ? o : tr;
      body = [top, bottom].filter(Boolean).join("\n");
    }
    if (!body) continue;
    body = body.replace(/\r\n?/g, "\n").replace(/\n(?:[ \t]*\n)+/g, "\n");
    n++;
    const start = Math.max(0, Number.isFinite(Number(c.start)) ? Number(c.start) : 0);
    const rawEnd = c.end != null ? Number(c.end) : NaN;
    const rawDur = Number(c.dur);
    let end = Number.isFinite(rawEnd) && rawEnd > start
      ? rawEnd
      : start + (Number.isFinite(rawDur) && rawDur > 0 ? rawDur : ZERO_DUR_FLOOR_MS);
    // Trim overlap: auto-generated (ASR) tracks use rolling cues whose windows
    // overlap the next one, so a strict player would show two lines at once.
    // Clamp each end to the first subsequent cue with a strictly later start.
    for (let j = i + 1; j < cues.length; j++) {
      const next = cues[j];
      if (next && Number.isFinite(Number(next.start)) && next.start > start) {
        if (end > next.start) end = next.start;
        break;
      }
    }
    if (Math.round(end) <= Math.round(start)) end = start + 1;
    out.push(String(n), srtTime(start) + " --> " + srtTime(end), body, "");
  }
  return { text: out.join("\n"), count: n };
}

export function videoTitle(): string {
  const candidates = typeof document.querySelectorAll === "function"
    ? Array.from(document.querySelectorAll(
      "h1.ytd-watch-metadata yt-formatted-string, h1.title yt-formatted-string"
    ))
    : [document.querySelector(
      "h1.ytd-watch-metadata yt-formatted-string, h1.title yt-formatted-string"
    )].filter((el): el is Element => !!el);
  for (const el of candidates) {
    if (typeof el.closest === "function" && el.closest("[hidden]")) continue;
    if (el && el.textContent && el.textContent.trim()) return el.textContent.trim();
  }
  return (document.title || "").replace(/\s*-\s*YouTube\s*$/i, "").trim();
}

export function srtFilename(variant: string): string {
  const vid = captionSession.cueVideoId || captionSession.currentVideoId || "";
  let title = videoTitle() || vid || "youtube";
  title = title
    .replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/[\\/:*?"<>|\n\r\t]+/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80)
    .replace(/[. ]+$/, "") || vid || "youtube";
  let transTag = settings.targetLang;
  if (typeof manualTranslationSelected === "function" && manualTranslationSelected()) {
    const selectedId = captionSession.selectedTranslationTrackId;
    const track = Array.isArray(captionSession.availableCaptionTracks) &&
      captionSession.availableCaptionTracks.find((item) => item && item.id === selectedId);
    if (track && track.languageCode) transTag = track.languageCode;
  }
  const tag = variant === "orig" ? "orig"
            : variant === "trans" ? transTag
            : transTag + "+orig";
  return title + (vid ? " [" + vid + "]" : "") + "." + tag + ".srt";
}

export function triggerBlobDownload(content: string, mimeType: string, filename: string): boolean {
  let url = "";
  let a: HTMLAnchorElement | null = null;
  try {
    url = URL.createObjectURL(new Blob([content], { type: mimeType }));
    a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => { try { URL.revokeObjectURL(url); } catch (_e) { /* ignore */ } }, 2000);
    return true;
  } catch (_e) {
    try { if (a) a.remove(); } catch (_err) { /* ignore */ }
    try { if (url) URL.revokeObjectURL(url); } catch (_err) { /* ignore */ }
    return false;
  }
}

export function triggerDownload(text: string, filename: string): boolean {
  // Prepend a BOM so editors/players detect UTF-8 (matters for CJK text).
  return triggerBlobDownload("\ufeff" + text, "application/x-subrip;charset=utf-8", filename);
}

export function fullyCachedAiCues(): ExportCue[] | null {
  const groups = captionSession.sentGroups;
  if (!Array.isArray(groups) || !groups.length) return null;
  interface CachedUnitBuilder {
    unitId: string;
    start: number;
    end: number;
    dur: number;
    parts: Array<{ text?: string }>;
    source: string;
    trans: string;
  }
  const out: CachedUnitBuilder[] = [];
  let current: CachedUnitBuilder | null = null;
  for (let g = 0; g < groups.length; g++) {
    const atom = groups[g];
    const key = groupKey(g);
    const translation = captionSession.transCache.get(key) || "";
    const unitId = captionSession.semanticUnitCache.get(key) || "";
    if (!translation || !unitId) return null;
    const atomStart = Math.max(0, Number(atom && atom.start) || 0);
    const atomEnd = Math.max(atomStart, Number(atom && atom.end) || atomStart);
    if (!current || current.unitId !== unitId) {
      const cachedSource = (captionSession.semanticSourceCache &&
        captionSession.semanticSourceCache.get(key)) || "";
      const entry: CachedUnitBuilder = {
        unitId,
        start: atomStart,
        end: atomEnd,
        dur: Math.max(0, atomEnd - atomStart),
        parts: [atom],
        source: cachedSource,
        trans: translation
      };
      current = entry;
      out.push(entry);
    } else {
      current.parts.push(atom);
      current.end = Math.max(current.end, atomEnd);
      current.dur = Math.max(0, current.end - current.start);
    }
  }
  return out.map((unit) => ({
    start: unit.start,
    end: unit.end,
    dur: unit.dur,
    text: unit.source || mergeCueTexts(unit.parts),
    trans: unit.trans
  }));
}

// The original track with each word's timing, in YouTube's json3 shape
// (events -> segs with tOffsetMs). An SRT keeps only cue boundaries, which
// for rolling ASR captions touch each other, so the pauses that decide soft
// and hard boundaries are lost; scripts/sim-replay.js reads this file.
export function buildTimedJson3(cues: CueItem[]): { text: string; count: number } {
  const events = [];
  for (const cue of cues) {
    const text = String((cue && cue.text) || "").trim();
    if (!text) continue;
    const parts = Array.isArray(cue.parts) && cue.parts.length ? cue.parts : [{ text, offsetMs: 0 }];
    events.push({
      tStartMs: Math.max(0, Math.round(Number(cue.start) || 0)),
      dDurationMs: Math.max(0, Math.round(Number(cue.dur) || 0)),
      segs: parts.map((part) => {
        const rawOff: unknown = part && part.offsetMs;
        const off = rawOff != null && typeof rawOff !== "boolean" &&
          !(typeof rawOff === "string" && rawOff.trim() === "") ? Number(rawOff) : NaN;
        return {
          utf8: String((part && part.text) || ""),
          ...(Number.isFinite(off) && off >= 0 ? { tOffsetMs: Math.round(off) } : {})
        };
      })
    });
  }
  return { text: JSON.stringify({ events }), count: events.length };
}

export function triggerJsonDownload(text: string, filename: string): boolean {
  return triggerBlobDownload(text, "application/json;charset=utf-8", filename);
}

// Main export entry. Returns a serializable result for the popup:
//   { ok:true, count, variant } | { ok:false, reason:"nocues"|"notrans" }
export async function handleExport(variant: string): Promise<Record<string, unknown>> {
  if (variant === "timed") {
    if (!captionSession.cueList || !captionSession.cueList.length) return { ok: false, reason: "nocues" };
    const built = buildTimedJson3(captionSession.cueList);
    if (!built.count) return { ok: false, reason: "nocues" };
    const filename = srtFilename("orig").replace(/\.srt$/, ".json3");
    return triggerJsonDownload(built.text, filename)
      ? { ok: true, count: built.count, variant: "timed", source: "original" }
      : { ok: false, reason: "nocues" };
  }
  const v = (variant === "orig" || variant === "trans") ? variant : "bi";

  // ORIGINAL: the live cue list already holds the full original track.
  if (v === "orig") {
    if (!captionSession.cueList || !captionSession.cueList.length) return { ok: false, reason: "nocues" };
    const built = buildSrt(captionSession.cueList, "orig");
    if (!built.count) return { ok: false, reason: "nocues" };
    return triggerDownload(built.text, srtFilename("orig"))
      ? { ok: true, count: built.count, variant: "orig", source: "original" }
      : { ok: false, reason: "nocues" };
  }

  // TRANSLATION / BILINGUAL.
  if (!captionSession.cueList || !captionSession.cueList.length) return { ok: false, reason: "nocues" };
  if (typeof manualTranslationSelected === "function" && manualTranslationSelected()) {
    const manualList = captionSession.translationCueList;
    if (!manualList || !manualList.length) return { ok: false, reason: "notrans" };
    const selectedId = captionSession.selectedTranslationTrackId;
    const selectedTrack = Array.isArray(captionSession.availableCaptionTracks) &&
      captionSession.availableCaptionTracks.find((item) => item && item.id === selectedId);
    const manualLang = (selectedTrack && selectedTrack.languageCode) || settings.targetLang;
    let manualCursor = 0;
    const manualCues: ExportCue[] = v === "trans"
      ? manualList.map((cue) => ({ ...cue, trans: cue.text }))
      : captionSession.cueList.map((cue) => {
          const cueEnd = cue.end != null ? cue.end : cue.start + (cue.dur || 0);
          while (manualCursor < manualList.length) {
            const item = manualList[manualCursor];
            const itemEnd = item.end != null ? item.end : item.start + (item.dur || 0);
            if (itemEnd > cue.start) break;
            manualCursor++;
          }
          const overlapping: string[] = [];
          for (let j = manualCursor; j < manualList.length; j++) {
            const item = manualList[j];
            if (item.start >= cueEnd) break;
            const itemEnd = item.end != null ? item.end : item.start + (item.dur || 0);
            if (itemEnd > cue.start) {
              const trimmed = String(item.text || "").trim();
              if (trimmed) overlapping.push(trimmed);
            }
          }
          let trans = overlapping.length ? joinTranslatedParts(overlapping, manualLang) : "";
          if (!trans && typeof manualTranslationTextAt === "function") {
            const mid = cue.start + Math.max(0, (cueEnd - cue.start) / 2);
            trans = manualTranslationTextAt(mid) || manualTranslationTextAt(cue.start);
          }
          return { ...cue, trans };
        });
    const built = buildSrt(manualCues, v);
    if (!built.count) return { ok: false, reason: "notrans" };
    return triggerDownload(built.text, srtFilename(v))
      ? { ok: true, count: built.count, variant: v, source: "manual" }
      : { ok: false, reason: "notrans" };
  }
  const cues = fullyCachedAiCues();
  if (!cues || !cues.length) return { ok: false, reason: "notrans" };

  const built = buildSrt(cues, v);
  if (!built.count) return { ok: false, reason: "notrans" };
  return triggerDownload(built.text, srtFilename(v))
    ? { ok: true, count: built.count, variant: v, source: "ai" }
    : { ok: false, reason: "notrans" };
}
