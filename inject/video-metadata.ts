// MAIN-world YouTube video metadata and chapter extraction.
// Imports only type definitions from shared/types.ts to satisfy MAIN_SHARED_FILES.

import type { VideoChapter, VideoMetadata } from "../shared/types.ts";

interface YouTubePlayerElement extends HTMLElement {
  getPlayerResponse?: () => unknown;
}

interface YouTubeGlobalWindow extends Window {
  ytInitialPlayerResponse?: unknown;
  ytInitialData?: unknown;
  ytplayer?: {
    config?: {
      args?: { player_response?: unknown; playerResponse?: unknown };
      player_response?: unknown;
    };
  };
}

const MAX_TITLE_CHARS = 160;
const MAX_CHANNEL_NAME_CHARS = 100;
const MAX_DESCRIPTION_CHARS = 600;
const MAX_CHAPTERS = 40;
const MAX_CHAPTER_TITLE_CHARS = 100;
const CHANNEL_ID_RE = /^[A-Za-z0-9._@-]{2,64}$/;

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>) : null;
}

function parseJsonObj(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return asObject(parsed);
  } catch (_e) {
    return null;
  }
}

function textOf(value: unknown, maxChars: number): string {
  if (typeof value === "string") {
    return value.replace(/\s+/g, " ").trim().slice(0, maxChars);
  }
  const obj = asObject(value);
  if (!obj) return "";
  if (typeof obj.simpleText === "string") {
    return obj.simpleText.replace(/\s+/g, " ").trim().slice(0, maxChars);
  }
  if (Array.isArray(obj.runs)) {
    return obj.runs
      .map((run) => String((asObject(run) && asObject(run)!.text) || ""))
      .join("")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, maxChars);
  }
  return "";
}

function multilineOf(value: unknown, maxChars: number): string {
  const raw = typeof value === "string"
    ? value
    : (asObject(value) && typeof asObject(value)!.simpleText === "string"
      ? String(asObject(value)!.simpleText) : "");
  return raw
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, maxChars);
}

function playerResponseCandidates(): Record<string, unknown>[] {
  const values: unknown[] = [];
  const win = window as YouTubeGlobalWindow;
  try {
    const players: YouTubePlayerElement[] = [];
    const shortsPlayer = document.getElementById("shorts-player") as YouTubePlayerElement | null;
    const moviePlayer = document.getElementById("movie_player") as YouTubePlayerElement | null;
    const html5Player = document.querySelector(".html5-video-player") as YouTubePlayerElement | null;
    for (const candidate of [shortsPlayer, moviePlayer, html5Player]) {
      if (candidate && !players.includes(candidate)) players.push(candidate);
    }
    for (const player of players) {
      if (typeof player.getPlayerResponse === "function") {
        try { values.push(player.getPlayerResponse()); } catch (_e) { /* ignore */ }
      }
    }
  } catch (_e) { /* ignore */ }
  try { values.push(win.ytInitialPlayerResponse); } catch (_e) { /* ignore */ }
  try {
    const config = win.ytplayer && win.ytplayer.config;
    const args = config && config.args;
    values.push(args && (args.player_response || args.playerResponse));
    values.push(config && config.player_response);
  } catch (_e) { /* ignore */ }
  return values.map(parseJsonObj).filter((v): v is Record<string, unknown> => v !== null);
}

function parseChaptersFromText(description: string): VideoChapter[] {
  if (!description) return [];
  const out: VideoChapter[] = [];
  const lineRe = /^\s*[[(]?(\d{1,2}):(\d{2})(?::(\d{2}))?[\])]?\s*(?:[-–—:|•·]\s*|\s+)(.+?)\s*$/;
  for (const line of description.replace(/\r\n?/g, "\n").split("\n")) {
    if (out.length >= MAX_CHAPTERS * 2) break;
    const match = lineRe.exec(line);
    if (!match) continue;
    const first = Number(match[1]);
    const second = Number(match[2]);
    const third = match[3] != null ? Number(match[3]) : null;
    let totalSec = 0;
    if (third != null) {
      if (second >= 60 || third >= 60) continue;
      totalSec = first * 3600 + second * 60 + third;
    } else {
      if (second >= 60) continue;
      totalSec = first * 60 + second;
    }
    const title = String(match[4] || "").replace(/\s+/g, " ").trim().slice(0, MAX_CHAPTER_TITLE_CHARS);
    if (!title) continue;
    out.push({ startMs: totalSec * 1000, title });
  }
  if (out.length < 2) return [];
  out.sort((a, b) => a.startMs - b.startMs);
  const deduped: VideoChapter[] = [];
  for (const ch of out) {
    if (deduped.length && deduped[deduped.length - 1].startMs === ch.startMs) continue;
    deduped.push(ch);
    if (deduped.length >= MAX_CHAPTERS) break;
  }
  return deduped.length >= 2 ? deduped : [];
}

function parseStrictNonNegMs(value: unknown): number {
  if (typeof value !== "number" && typeof value !== "string") return NaN;
  if (typeof value === "string" && !value.trim()) return NaN;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= 7 * 24 * 60 * 60 * 1000 ? Math.round(n) : NaN;
}

function extractChaptersFromInitialData(videoId: string): VideoChapter[] {
  try {
    const win = window as YouTubeGlobalWindow;
    const data = asObject(win.ytInitialData);
    if (!data) return [];
    const currentEndpoint = asObject(data.currentVideoEndpoint);
    const watchEndpoint = asObject(currentEndpoint && currentEndpoint.watchEndpoint);
    const dataVideoId = typeof (watchEndpoint && watchEndpoint.videoId) === "string"
      ? String(watchEndpoint!.videoId) : "";
    if (dataVideoId && videoId && dataVideoId !== videoId) return [];

    const chapters: VideoChapter[] = [];
    const overlays = asObject(data.playerOverlays);
    const overlayRenderer = asObject(overlays && overlays.playerOverlayRenderer);
    const decBarOuter = asObject(overlayRenderer && overlayRenderer.decoratedPlayerBarRenderer);
    const decBarInner = asObject(decBarOuter && decBarOuter.decoratedPlayerBarRenderer);
    const playerBar = asObject(decBarInner && decBarInner.playerBar);
    const multiMarkers = asObject(playerBar && playerBar.multiMarkersPlayerBarRenderer);
    const markersMap = Array.isArray(multiMarkers && multiMarkers.markersMap)
      ? (multiMarkers!.markersMap as unknown[]) : [];

    for (const rawEntry of markersMap) {
      const entry = asObject(rawEntry);
      const key = String((entry && entry.key) || "");
      if (key !== "DESCRIPTION_CHAPTERS" && key !== "AUTO_CHAPTERS") continue;
      const val = asObject(entry && entry.value);
      const rawChapters = Array.isArray(val && val.chapters) ? (val!.chapters as unknown[]) : [];
      for (const rawCh of rawChapters) {
        const renderer = asObject(asObject(rawCh) && asObject(rawCh)!.chapterRenderer);
        if (!renderer) continue;
        const startMs = parseStrictNonNegMs(renderer.timeRangeStartMillis);
        const title = textOf(renderer.title, MAX_CHAPTER_TITLE_CHARS);
        if (Number.isFinite(startMs) && title) chapters.push({ startMs, title });
        if (chapters.length >= MAX_CHAPTERS) break;
      }
      if (chapters.length) break;
    }

    if (!chapters.length && Array.isArray(data.engagementPanels)) {
      for (const rawPanel of data.engagementPanels as unknown[]) {
        const panel = asObject(asObject(rawPanel) && asObject(rawPanel)!.engagementPanelSectionListRenderer);
        const content = asObject(panel && panel.content);
        const macroList = asObject(content && content.macroMarkersListRenderer);
        const contents = Array.isArray(macroList && macroList.contents)
          ? (macroList!.contents as unknown[]) : [];
        for (const rawItem of contents) {
          const item = asObject(asObject(rawItem) && asObject(rawItem)!.macroMarkersListItemRenderer);
          if (!item) continue;
          const title = textOf(item.title, MAX_CHAPTER_TITLE_CHARS);
          const onTap = asObject(item.onTap);
          const tapWatch = asObject(onTap && onTap.watchEndpoint);
          const startSec = parseStrictNonNegMs(tapWatch && tapWatch.startTimeSeconds);
          if (title && Number.isFinite(startSec)) {
            chapters.push({ startMs: startSec * 1000, title });
          }
          if (chapters.length >= MAX_CHAPTERS) break;
        }
        if (chapters.length) break;
      }
    }

    if (!chapters.length) return [];
    chapters.sort((a, b) => a.startMs - b.startMs);
    const deduped: VideoChapter[] = [];
    for (const ch of chapters) {
      if (deduped.length && deduped[deduped.length - 1].startMs === ch.startMs) continue;
      deduped.push(ch);
    }
    return deduped;
  } catch (_e) {
    return [];
  }
}

export function scanVideoMetadata(videoId: string): VideoMetadata | null {
  if (!videoId) return null;
  let matchedResponse: Record<string, unknown> | null = null;
  for (const response of playerResponseCandidates()) {
    const details = asObject(response.videoDetails);
    const respVid = typeof (details && details.videoId) === "string" ? String(details!.videoId) : "";
    if (respVid === videoId) {
      matchedResponse = response;
      break;
    }
  }
  if (!matchedResponse) return null;

  const details = asObject(matchedResponse.videoDetails);
  const micro = asObject(asObject(matchedResponse.microformat) &&
    asObject(matchedResponse.microformat)!.playerMicroformatRenderer);

  const rawChannelId = String(
    (details && details.channelId) || (micro && micro.externalChannelId) || ""
  ).trim();
  const channelId = CHANNEL_ID_RE.test(rawChannelId) ? rawChannelId : "";
  const channelName = textOf(
    (details && details.author) || (micro && micro.ownerChannelName) || "",
    MAX_CHANNEL_NAME_CHARS
  );
  const title = textOf(
    (details && details.title) || (micro && micro.title) || "",
    MAX_TITLE_CHARS
  );
  const fullDescription = typeof (details && details.shortDescription) === "string"
    ? String(details!.shortDescription)
    : (micro && asObject(micro.description) && typeof asObject(micro.description)!.simpleText === "string"
      ? String(asObject(micro.description)!.simpleText) : "");
  const description = multilineOf(fullDescription, MAX_DESCRIPTION_CHARS);

  const structuredChapters = extractChaptersFromInitialData(videoId);
  const chapters = structuredChapters.length
    ? structuredChapters
    : parseChaptersFromText(fullDescription);

  const category = textOf(micro && micro.category, 48);
  const keywords: string[] = [];
  const rawKeywords = Array.isArray(details && details.keywords) ? (details!.keywords as unknown[]) : [];
  for (const rawKw of rawKeywords) {
    if (keywords.length >= 24) break;
    const kw = textOf(rawKw, 48);
    if (kw && kw.length >= 2 && !keywords.includes(kw)) keywords.push(kw);
  }

  if (!title && !channelName && !channelId && !description && !chapters.length) return null;
  return {
    videoId,
    channelId,
    channelName,
    title,
    description,
    chapters,
    ...(category ? { category } : {}),
    ...(keywords.length ? { keywords } : {})
  };
}

export function videoMetadataFingerprint(meta: VideoMetadata | null): string {
  if (!meta) return "";
  return [
    meta.videoId,
    meta.channelId,
    meta.channelName,
    meta.title,
    meta.description.length,
    meta.chapters.map((ch) => `${ch.startMs}:${ch.title}`).join("|")
  ].join("\n");
}
