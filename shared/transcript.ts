// Pure helpers for the interactive bilingual transcript sidebar:
// timestamp formatting, active-sentence lookup, bilingual search, and
// timestamped Markdown note generation.

import { formatTimestampClock } from "./context-metadata.ts";
import type { TranscriptEntry, VideoChapter } from "./types.ts";

export { formatTimestampClock as formatTranscriptTime };

function normalizeSearchText(value: unknown): string {
  let text = String(value == null ? "" : value).replace(/\s+/g, " ").trim();
  try { text = text.normalize("NFKC"); } catch (_e) { /* old JS engine */ }
  return text.toLocaleLowerCase();
}

export function tokenizeTranscriptQuery(queryValue: unknown): string[] {
  const normalized = normalizeSearchText(queryValue);
  if (!normalized) return [];
  return normalized.split(/\s+/).filter(Boolean).slice(0, 12);
}

export function filterTranscriptEntries(
  entriesValue: unknown,
  queryValue: unknown
): TranscriptEntry[] {
  const entries = Array.isArray(entriesValue) ? (entriesValue as TranscriptEntry[]) : [];
  const terms = tokenizeTranscriptQuery(queryValue);
  if (!terms.length) return entries;
  return entries.filter((entry) => {
    if (!entry) return false;
    const haystack = `${normalizeSearchText(entry.source)} ${normalizeSearchText(entry.translation)}`;
    return terms.every((term) => haystack.includes(term));
  });
}

// Find the transcript row matching the current playback position.
// Prefers exact activeGroupIdx match when valid so the sidebar stays locked
// to the exact semantic sentence painted on the video overlay; falls back to
// binary search over startMs/endMs for gaps, manual tracks, or seeks.
export function activeTranscriptIndex(
  entriesValue: unknown,
  timeMsValue: unknown,
  activeGroupIdxValue?: unknown
): number {
  const entries = Array.isArray(entriesValue) ? (entriesValue as TranscriptEntry[]) : [];
  if (!entries.length) return -1;

  const activeGroup = typeof activeGroupIdxValue === "number" && Number.isInteger(activeGroupIdxValue)
    ? activeGroupIdxValue : -1;
  if (activeGroup >= 0) {
    let lo = 0;
    let hi = entries.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const entry = entries[mid];
      if (!entry || !Number.isInteger(entry.firstGroup) || !Number.isInteger(entry.lastGroup)) break;
      if (activeGroup < entry.firstGroup) hi = mid - 1;
      else if (activeGroup > entry.lastGroup) lo = mid + 1;
      else return mid;
    }
  }

  const timeMs = typeof timeMsValue === "number" && Number.isFinite(timeMsValue) ? timeMsValue : NaN;
  if (!Number.isFinite(timeMs) || timeMs < 0) return -1;

  let lo = 0;
  let hi = entries.length - 1;
  let candidate = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const entry = entries[mid];
    if (!entry || !Number.isFinite(entry.startMs)) {
      hi = mid - 1;
      continue;
    }
    if (entry.startMs <= timeMs) {
      candidate = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (candidate < 0) return -1;
  for (let i = candidate; i >= 0 && candidate - i <= 6; i--) {
    const entry = entries[i];
    if (entry && Number.isFinite(entry.endMs) && timeMs < entry.endMs) return i;
  }
  // During a brief gap between sentences, keep highlighting the most recently
  // started sentence rather than jumping back to nothing.
  return candidate;
}

export interface TranscriptMarkdownOptions {
  title?: string;
  videoId?: string;
  channelName?: string;
  chapters?: VideoChapter[];
  order?: string;
  query?: string;
}

function escapeMarkdownInline(text: string): string {
  return String(text || "").replace(/\s+/g, " ").trim();
}

export function buildTranscriptMarkdown(
  entriesValue: unknown,
  options?: TranscriptMarkdownOptions | null
): string {
  const entries = Array.isArray(entriesValue) ? (entriesValue as TranscriptEntry[]) : [];
  const opts = options || {};
  const videoId = /^[A-Za-z0-9_-]{6,32}$/.test(String(opts.videoId || "")) ? String(opts.videoId) : "";
  const title = escapeMarkdownInline(opts.title || "") || (videoId ? `YouTube (${videoId})` : "YouTube Transcript");
  const channelName = escapeMarkdownInline(opts.channelName || "");
  const query = escapeMarkdownInline(opts.query || "");
  const transTop = opts.order !== "orig-top";
  const chapters = Array.isArray(opts.chapters)
    ? opts.chapters
        .filter((ch): ch is VideoChapter => !!ch && Number.isFinite(ch.startMs) && !!String(ch.title || "").trim())
        .slice()
        .sort((a, b) => a.startMs - b.startMs)
    : [];

  const lines: string[] = [`# ${title}`];
  const metaParts: string[] = [];
  if (channelName) metaParts.push(`- Channel: ${channelName}`);
  if (videoId) metaParts.push(`- Link: https://www.youtube.com/watch?v=${videoId}`);
  if (query) metaParts.push(`- Filter: \`${query.replace(/`/g, "'")}\``);
  if (metaParts.length) {
    lines.push("", ...metaParts);
  }
  lines.push("");

  let nextChapterIdx = 0;
  for (const entry of entries) {
    if (!entry) continue;
    const orig = escapeMarkdownInline(entry.source);
    const trans = escapeMarkdownInline(entry.translation);
    if (!orig && !trans) continue;

    while (nextChapterIdx < chapters.length && chapters[nextChapterIdx].startMs <= entry.startMs + 500) {
      const ch = chapters[nextChapterIdx++];
      const chTime = formatTimestampClock(ch.startMs);
      lines.push(`## ${chTime} ${escapeMarkdownInline(ch.title)}`, "");
    }

    const clock = formatTimestampClock(entry.startMs);
    const safeStartMs = typeof entry.startMs === "number" && Number.isFinite(entry.startMs) ? entry.startMs : 0;
    const sec = Math.max(0, Math.floor(safeStartMs / 1000));
    const stamp = videoId
      ? `[${clock}](https://www.youtube.com/watch?v=${videoId}&t=${sec}s)`
      : `[${clock}]`;
    const first = transTop ? (trans || orig) : (orig || trans);
    const second = transTop ? (trans ? orig : "") : (orig ? trans : "");
    lines.push(`- **${stamp}** ${first}`);
    if (second && second !== first) {
      lines.push(`  > ${second}`);
    }
  }

  return lines.join("\n").trimEnd() + "\n";
}
