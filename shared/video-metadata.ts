// Pure video-metadata normalization, chapter parsing, and prompt compression.
// Zero runtime dependencies; shared across content, background, and popup.

import type { VideoChapter, VideoMetadata } from "./types.ts";

export const MAX_VIDEO_METADATA_TITLE_CHARS = 160;
export const MAX_VIDEO_METADATA_CHANNEL_NAME_CHARS = 100;
export const MAX_VIDEO_METADATA_DESCRIPTION_CHARS = 600;
export const MAX_VIDEO_METADATA_CHAPTERS = 40;
export const MAX_VIDEO_METADATA_CHAPTER_TITLE_CHARS = 100;
export const MAX_VIDEO_METADATA_KEYWORDS = 24;
export const MAX_VIDEO_METADATA_KEYWORD_CHARS = 48;
export const MAX_PROMPT_VIDEO_METADATA_CHARS = 1000;
export const MAX_PROMPT_DESCRIPTION_CHARS = 360;
export const MAX_PROMPT_CHAPTERS = 24;
export const MAX_PROMPT_CHAPTERS_CHARS = 420;

const FORBIDDEN_MAP_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const CHANNEL_ID_PATTERN = /^[A-Za-z0-9._@-]{2,64}$/;
const VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{6,32}$/;

function strictNonNegativeMs(value: unknown): number {
  if (typeof value !== "number" && typeof value !== "string") return NaN;
  if (typeof value === "string" && value.trim() === "") return NaN;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0 || num > 7 * 24 * 60 * 60 * 1000) return NaN;
  return Math.round(num);
}

export function cleanMetadataSingleLine(value: unknown, maxChars: number): string {
  return String(value == null ? "" : value)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxChars);
}

function cleanMultiline(value: unknown, maxChars: number): string {
  return String(value == null ? "" : value)
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, maxChars);
}

export function normalizeChannelId(value: unknown): string {
  const id = String(value == null ? "" : value).trim();
  if (!id || FORBIDDEN_MAP_KEYS.has(id) || !CHANNEL_ID_PATTERN.test(id)) return "";
  return id;
}

export function formatTimestampClock(msValue: unknown): string {
  const ms = strictNonNegativeMs(msValue);
  const totalSeconds = Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  const pad = (n: number): string => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

// Parse standard YouTube description chapter lines (e.g. "0:00 Intro",
// "01:23:45 - Round 1", "(05:10) Summary"). Requires at least 2 distinct
// timestamped entries to distinguish a real chapter table from a lone timestamp.
export function parseChaptersFromDescription(descriptionValue: unknown): VideoChapter[] {
  const text = String(descriptionValue == null ? "" : descriptionValue).replace(/\r\n?/g, "\n");
  if (!text) return [];
  const raw: VideoChapter[] = [];
  const lineRe = /^\s*[[(]?(\d{1,2}):(\d{2})(?::(\d{2}))?[\])]?\s*(?:[-–—:|•·]\s*|\s+)(.+?)\s*$/;
  for (const line of text.split("\n")) {
    if (raw.length >= MAX_VIDEO_METADATA_CHAPTERS * 2) break;
    const match = lineRe.exec(line);
    if (!match) continue;
    const first = Number(match[1]);
    const second = Number(match[2]);
    const third = match[3] != null ? Number(match[3]) : null;
    let totalSeconds = 0;
    if (third != null) {
      if (second >= 60 || third >= 60) continue;
      totalSeconds = first * 3600 + second * 60 + third;
    } else {
      if (second >= 60) continue;
      totalSeconds = first * 60 + second;
    }
    const title = cleanMetadataSingleLine(match[4], MAX_VIDEO_METADATA_CHAPTER_TITLE_CHARS);
    if (!title) continue;
    raw.push({ startMs: totalSeconds * 1000, title });
  }
  if (raw.length < 2) return [];
  raw.sort((a, b) => a.startMs - b.startMs);
  const out: VideoChapter[] = [];
  for (const entry of raw) {
    if (out.length && out[out.length - 1].startMs === entry.startMs) continue;
    out.push(entry);
    if (out.length >= MAX_VIDEO_METADATA_CHAPTERS) break;
  }
  return out.length >= 2 ? out : [];
}

export function normalizeVideoMetadata(value: unknown): VideoMetadata | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const rawVideoId = String(raw.videoId == null ? "" : raw.videoId).trim();
  const videoId = VIDEO_ID_PATTERN.test(rawVideoId) ? rawVideoId : "";
  const channelId = normalizeChannelId(raw.channelId);
  const channelName = cleanMetadataSingleLine(raw.channelName, MAX_VIDEO_METADATA_CHANNEL_NAME_CHARS);
  const title = cleanMetadataSingleLine(raw.title, MAX_VIDEO_METADATA_TITLE_CHARS);
  const fullDescription = cleanMultiline(raw.description, 8000);
  const description = fullDescription.slice(0, MAX_VIDEO_METADATA_DESCRIPTION_CHARS).trim();

  const chapters: VideoChapter[] = [];
  const rawChapters = Array.isArray(raw.chapters) ? raw.chapters : [];
  for (const item of rawChapters.slice(0, MAX_VIDEO_METADATA_CHAPTERS)) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const startMs = strictNonNegativeMs(rec.startMs);
    const chTitle = cleanMetadataSingleLine(rec.title, MAX_VIDEO_METADATA_CHAPTER_TITLE_CHARS);
    if (!Number.isFinite(startMs) || !chTitle) continue;
    chapters.push({ startMs, title: chTitle });
  }
  chapters.sort((a, b) => a.startMs - b.startMs);
  const dedupedChapters: VideoChapter[] = [];
  for (const ch of chapters) {
    if (dedupedChapters.length && dedupedChapters[dedupedChapters.length - 1].startMs === ch.startMs) {
      continue;
    }
    dedupedChapters.push(ch);
  }
  const finalChapters = dedupedChapters.length
    ? dedupedChapters
    : parseChaptersFromDescription(fullDescription);

  const category = cleanMetadataSingleLine(raw.category, 48);
  const keywords: string[] = [];
  const seenKw = new Set<string>();
  const rawKeywords = Array.isArray(raw.keywords) ? raw.keywords : [];
  for (const item of rawKeywords) {
    if (keywords.length >= MAX_VIDEO_METADATA_KEYWORDS) break;
    const kw = cleanMetadataSingleLine(item, MAX_VIDEO_METADATA_KEYWORD_CHARS);
    if (!kw || kw.length < 2) continue;
    const lower = kw.toLowerCase();
    if (seenKw.has(lower)) continue;
    seenKw.add(lower);
    keywords.push(kw);
  }

  if (!title && !channelName && !channelId && !description && !finalChapters.length) {
    return null;
  }
  return {
    videoId,
    channelId,
    channelName,
    title,
    description,
    chapters: finalChapters,
    ...(category ? { category } : {}),
    ...(keywords.length ? { keywords } : {})
  };
}

function truncateAtBoundary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const slice = text.slice(0, maxChars).trimEnd();
  const lastSentence = Math.max(
    slice.lastIndexOf(". "),
    slice.lastIndexOf("。"),
    slice.lastIndexOf("! "),
    slice.lastIndexOf("? "),
    slice.lastIndexOf("；")
  );
  if (lastSentence >= Math.floor(maxChars * 0.55)) {
    return slice.slice(0, lastSentence + 1).trim();
  }
  const lastSpace = slice.lastIndexOf(" ");
  if (lastSpace >= Math.floor(maxChars * 0.7)) {
    return slice.slice(0, lastSpace).trim() + "…";
  }
  return slice.slice(0, Math.max(1, maxChars - 1)).trim() + "…";
}

// Strip URL-only lines, timestamp lines, hashtag spam, and boilerplate promo
// lines so only high-signal summary prose enters the first-window system prompt.
export function compressVideoDescription(descriptionValue: unknown, maxChars = MAX_PROMPT_DESCRIPTION_CHARS): string {
  const raw = cleanMultiline(descriptionValue, 4000);
  if (!raw) return "";
  const lines = raw.split("\n");
  const kept: string[] = [];
  const timestampLineRe = /^\s*[[(]?\d{1,2}:\d{2}(?::\d{2})?[\])]?\s*(?:[-–—:|•·]\s*|\s+).+$/;
  const hashtagOnlyRe = /^(?:#[^\s#]+\s*)+$/;
  const urlOnlyRe = /^(?:https?:\/\/|www\.)\S+$/i;
  const socialPrefixRe = /^(?:twitter|x|instagram|tiktok|facebook|discord|patreon|twitch|merch|sponsor|business inquiries|follow\s+(?:me|us)|subscribe)\s*[:：]/i;

  for (const rawLine of lines) {
    let line = rawLine.replace(/https?:\/\/\S+/gi, "").replace(/\bwww\.\S+/gi, "").trim();
    if (!line) continue;
    if (timestampLineRe.test(rawLine)) continue;
    if (hashtagOnlyRe.test(line)) continue;
    if (urlOnlyRe.test(rawLine.trim())) continue;
    if (socialPrefixRe.test(line) && line.length < 120) continue;
    line = line.replace(/\s+/g, " ").trim();
    if (!line || line.length < 3) continue;
    kept.push(line);
    if (kept.join(" ").length >= maxChars * 1.4) break;
  }
  const merged = kept.join(" ").replace(/\s+/g, " ").trim();
  return merged ? truncateAtBoundary(merged, maxChars) : "";
}

export function compressVideoMetadataForPrompt(value: unknown): string {
  const meta = normalizeVideoMetadata(value);
  if (!meta) return "";
  const lines: string[] = [];
  if (meta.title) lines.push(`Title: ${meta.title.slice(0, 140)}`);
  if (meta.channelName) lines.push(`Channel: ${meta.channelName.slice(0, 80)}`);
  const rawDesc = value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>).description
    : undefined;
  const summary = compressVideoDescription(
    typeof rawDesc === "string" && rawDesc.trim() ? rawDesc : meta.description,
    MAX_PROMPT_DESCRIPTION_CHARS
  );
  if (summary) lines.push(`Summary: ${summary}`);
  if (meta.chapters.length) {
    const chapterParts: string[] = [];
    let chapterChars = 0;
    for (const ch of meta.chapters.slice(0, MAX_PROMPT_CHAPTERS)) {
      const part = `${formatTimestampClock(ch.startMs)} ${ch.title}`;
      const nextCost = chapterChars ? part.length + 3 : part.length;
      if (chapterParts.length && chapterChars + nextCost > MAX_PROMPT_CHAPTERS_CHARS) break;
      chapterParts.push(part);
      chapterChars += nextCost;
    }
    if (chapterParts.length) lines.push(`Chapters: ${chapterParts.join(" | ")}`);
  }
  if (!lines.length) return "";
  const body = lines.join("\n");
  return body.length <= MAX_PROMPT_VIDEO_METADATA_CHARS
    ? body : truncateAtBoundary(body, MAX_PROMPT_VIDEO_METADATA_CHARS);
}
