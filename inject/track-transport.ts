// MAIN-world timedtext transport shared by the source and manual-translation
// track loaders. Proof-bearing URLs never leave this execution world.

import { isAllowedTimedtextUrl } from "../shared/youtube-url.ts";
import type { CueItem, CuePart } from "../shared/types.ts";

const pageFetch = typeof window !== "undefined" && typeof window.fetch === "function"
  ? window.fetch.bind(window) : null;
const SESSION_PARAMS = [
  "pot", "potc", "c", "cver", "cplayer", "cbr", "cbrver", "cos", "cosver", "cplatform"
];
const NAMED_ENTITIES: Readonly<Record<string, string>> = Object.freeze(
  Object.assign(Object.create(null), {
    amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " "
  })
);

export function hasTlang(value: unknown): boolean {
  try {
    return new URL(String(value || ""), location.href).searchParams.has("tlang");
  } catch (_e) {
    return /[?&]tlang=/.test(String(value || ""));
  }
}

export function trackKindOf(value: unknown): "asr" | "manual" {
  try {
    return new URL(String(value || ""), location.href).searchParams.get("kind") === "asr"
      ? "asr" : "manual";
  } catch (_e) {
    return "manual";
  }
}

export function sourceLanguageOf(value: unknown): string {
  try {
    const lang = (new URL(String(value || ""), location.href).searchParams.get("lang") || "").replace(/_/g, "-");
    return /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$/.test(lang)
      ? lang.slice(0, 24) : "";
  } catch (_e) {
    return "";
  }
}

export function vidOfUrl(value: unknown, fallback?: unknown): string {
  try {
    return new URL(String(value || ""), location.href).searchParams.get("v") || String(fallback || "");
  } catch (_e) {
    return String(fallback || "");
  }
}

function buildUrl(base: string): string {
  const url = new URL(base, location.href);
  url.searchParams.delete("tlang");
  url.searchParams.set("fmt", "json3");
  return url.toString();
}

export function hasSessionParams(value: unknown): boolean {
  try {
    const params = new URL(String(value || ""), location.href).searchParams;
    return SESSION_PARAMS.some((name) => params.has(name));
  } catch (_e) { return false; }
}

// The player response's baseUrl is signed but may not contain the current
// session proof. Reuse only missing session parameters from a URL the
// player actually requested; never replace the target track's signature or
// language/track selectors.
export function graftSessionParams(base: string, donor: string): string {
  const target = new URL(base, location.href);
  const source = new URL(donor, location.href);
  for (const name of SESSION_PARAMS) {
    const value = source.searchParams.get(name);
    if (value !== null && value !== "" && !target.searchParams.get(name)) {
      target.searchParams.set(name, value);
    }
  }
  return target.toString();
}

export function parseJson3(json: unknown): CueItem[] {
  const cues: CueItem[] = [];
  const root = json && typeof json === "object" ? (json as Record<string, unknown>) : null;
  if (!root || !Array.isArray(root.events)) return cues;
  const finiteNumber = (value: unknown): number => {
    if (value == null || typeof value === "boolean") return NaN;
    if (typeof value === "string" && value.trim() === "") return NaN;
    const number = Number(value);
    return Number.isFinite(number) ? number : NaN;
  };
  for (const rawEvent of root.events) {
    const event = rawEvent && typeof rawEvent === "object" ? (rawEvent as Record<string, unknown>) : null;
    if (!event || !Array.isArray(event.segs)) continue;
    let text = "";
    let offset = 0;
    let lastPartEnd = 0;
    let contentPartCount = 0;
    const parts: CuePart[] = [];
    for (const rawSeg of event.segs) {
      const segment = rawSeg && typeof rawSeg === "object" ? (rawSeg as Record<string, unknown>) : null;
      if (!segment || typeof segment.utf8 !== "string") continue;
      text += segment.utf8;
      if (!segment.utf8.trim()) continue;
      const part: Partial<CuePart> & { text: string } = { text: segment.utf8 };
      const segmentOffset = finiteNumber(segment.tOffsetMs);
      if (Number.isFinite(segmentOffset) && segmentOffset >= 0) {
        offset = segmentOffset;
        part.offsetMs = segmentOffset;
        lastPartEnd = Math.max(lastPartEnd, offset);
      } else if (contentPartCount === 0) {
        // JSON3 omits tOffsetMs on the first ASR segment. It starts at the
        // event's tStartMs; leaving it un-timed would discard every later
        // onset in cueReferenceAtoms when it validates the token sequence.
        part.offsetMs = 0;
      }
      const segmentDuration = finiteNumber(segment.tDurationMs);
      if (Number.isFinite(segmentDuration) && segmentDuration >= 0) {
        part.durationMs = segmentDuration;
        lastPartEnd = Math.max(lastPartEnd, offset + segmentDuration);
      }
      parts.push(part as CuePart);
      contentPartCount++;
    }
    text = text.replace(/\s+/g, " ").trim();
    if (!text) continue;
    const startValue = finiteNumber(event.tStartMs);
    if (!Number.isFinite(startValue)) continue;
    const durationValue = finiteNumber(event.dDurationMs);
    const start = Math.max(0, startValue);
    const dur = Number.isFinite(durationValue) ? Math.max(0, durationValue) : 0;
    cues.push({
      start,
      dur,
      text,
      lastOff: start + Math.max(lastPartEnd, offset),
      parts
    });
  }
  return cues;
}

function decodeEntities(value: unknown): string {
  const text = String(value || "").replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, "");
  return text.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (all, dec, hex, named) => {
    if (dec !== undefined) {
      const code = parseInt(dec, 10);
      return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
    }
    if (hex !== undefined) {
      const code = parseInt(hex, 16);
      return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
    }
    const mapped = NAMED_ENTITIES[String(named).toLowerCase()];
    return mapped !== undefined ? mapped : all;
  }).replace(/\s+/g, " ").trim();
}

function timestampMs(value: unknown): number {
  const rawParts = String(value || "").trim().replace(",", ".").split(":");
  if ((rawParts.length !== 2 && rawParts.length !== 3) ||
      rawParts.some((part) => !part.trim() || /^-/.test(part.trim()))) {
    return NaN;
  }
  const parts = rawParts.map(Number);
  if (parts.some((part) => !Number.isFinite(part) || part < 0)) {
    return NaN;
  }
  return Math.round((parts.length === 3
    ? parts[0] * 3600 + parts[1] * 60 + parts[2]
    : parts[0] * 60 + parts[1]) * 1000);
}

function attributeValue(attributes: string, name: string): string {
  const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*["']([^"']*)["']`, "i").exec(attributes || "");
  return match ? match[1] : "";
}

function parseVtt(text: unknown): CueItem[] {
  const cues: CueItem[] = [];
  const lines = String(text || "").replace(/^\uFEFF/, "").split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const timing = /^(\S+)\s+-->\s+(\S+)/.exec(lines[index].trim());
    if (!timing) continue;
    const start = timestampMs(timing[1]);
    const end = timestampMs(timing[2]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
    const parts: string[] = [];
    for (index++; index < lines.length && lines[index].trim(); index++) parts.push(lines[index]);
    const value = decodeEntities(parts.join(" "));
    if (value) cues.push({ start, dur: end - start, text: value, lastOff: start });
  }
  return cues;
}

function parseXml(text: unknown): CueItem[] {
  const cues: CueItem[] = [];
  const source = String(text || "");
  const add = (attributes: string, value: string, seconds: boolean) => {
    const startValue = attributeValue(attributes, seconds ? "start" : "t").trim();
    if (!startValue) return;
    const durationValue = attributeValue(attributes, seconds ? "dur" : "d").trim();
    const scale = seconds ? 1000 : 1;
    const start = Number(startValue) * scale;
    const duration = durationValue ? Number(durationValue) * scale : 0;
    const cueText = decodeEntities(value);
    if (cueText && Number.isFinite(start) && start >= 0) {
      cues.push({
        start: Math.round(start),
        dur: Number.isFinite(duration) ? Math.max(0, Math.round(duration)) : 0,
        text: cueText,
        lastOff: Math.round(start)
      });
    }
  };
  let match: RegExpExecArray | null;
  const textPattern = /<text\b([^>]*?)(?:\/>|>([\s\S]*?)<\/text>)/gi;
  while ((match = textPattern.exec(source))) {
    if (match[2] !== undefined) add(match[1], match[2], true);
  }
  if (cues.length) return cues;
  const paragraphPattern = /<p\b([^>]*?)(?:\/>|>([\s\S]*?)<\/p>)/gi;
  while ((match = paragraphPattern.exec(source))) {
    if (match[2] !== undefined) add(match[1], match[2], false);
  }
  return cues;
}

export function parseCaptionResponse(value: unknown): CueItem[] {
  if (value && typeof value === "object") return parseJson3(value);
  const text = String(value || "").trim();
  if (!text) return [];
  try {
    const cues = parseJson3(JSON.parse(text));
    if (cues.length) return cues;
  } catch (_e) { /* XML/VTT response */ }
  if (/^WEBVTT(?:\s|$)/i.test(text)) return parseVtt(text);
  if (/^\s*</.test(text)) return parseXml(text);
  return parseVtt(text);
}

export async function xhrResponseText(xhr: XMLHttpRequest | null | undefined): Promise<string> {
  const type = String((xhr && xhr.responseType) || "");
  if (!type || type === "text") return (xhr && xhr.responseText) || "";
  if (type === "json") return xhr && xhr.response != null ? JSON.stringify(xhr.response) : "";
  if (type === "blob" && xhr && xhr.response && typeof (xhr.response as Blob).text === "function") {
    return (xhr.response as Blob).text();
  }
  if (type === "arraybuffer" && xhr && xhr.response && typeof TextDecoder === "function") {
    return new TextDecoder().decode(new Uint8Array(xhr.response as ArrayBuffer));
  }
  if (type === "document" && xhr && xhr.responseXML && typeof XMLSerializer === "function") {
    return new XMLSerializer().serializeToString(xhr.responseXML);
  }
  return "";
}

async function fetchJson3(url: string, markInternal?: ((url: string) => void) | null): Promise<unknown> {
  if (!pageFetch) throw new Error("fetch unavailable");
  if (!isAllowedTimedtextUrl(url)) throw new Error("timedtext url not allowed");
  if (typeof markInternal === "function") markInternal(url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await pageFetch(url, {
      method: "GET", credentials: "include", signal: controller.signal
    });
    if (!response.ok) throw new Error("timedtext http " + response.status);
    const text = await response.text();
    if (!text) throw new Error("timedtext empty body");
    try { return JSON.parse(text); } catch (_e) { return text; }
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchCaptionCues(
  base: string,
  donor?: string,
  markInternal?: ((url: string) => void) | null
): Promise<{ cues: CueItem[]; usedSession: boolean }> {
  const url = donor
    ? buildUrl(graftSessionParams(base, donor)) : buildUrl(base);
  const response = await fetchJson3(url, markInternal);
  const cues = parseCaptionResponse(response);
  if (!cues.length) throw new Error("timedtext contained no cues");
  return { cues, usedSession: !!donor };
}

export function sourceTrackUrl(value: unknown): string {
  try {
    const u = new URL(String(value || ""), location.href);
    u.searchParams.delete("tlang");
    return u.toString();
  } catch (_e) { return ""; }
}

export function potOfUrl(value: unknown): string {
  try { return new URL(String(value || ""), location.href).searchParams.get("pot") || ""; }
  catch (_e) { return ""; }
}

export function normalizeCaptionTrackSelection(value: unknown): string {
  const text = String(value || "").trim().slice(0, 160);
  if (!text || text === "auto") return "auto";
  return /^[A-Za-z0-9._:-]+$/.test(text) ? text : "";
}

export function isTimedtext(value: unknown): boolean {
  return typeof value === "string" && value.indexOf("/api/timedtext") !== -1 &&
    isAllowedTimedtextUrl(value);
}

export interface TimedtextProvenance {
  rememberInternal(url: string): void;
  isInternal(url: string): boolean;
  rememberTransport(url: string): void;
  hasTransport(url: string): boolean;
  clearTransport(): void;
}

export function createTimedtextProvenance(ttlMs?: number): TimedtextProvenance {
  const ttl = Math.max(1000, Number(ttlMs) || 20000);
  const internalUrls = new Map<string, number>();
  const transportUrls = new Set<string>();
  return {
    rememberInternal(url: string) {
      const now = Date.now();
      internalUrls.set(String(url), now + ttl);
      if (internalUrls.size <= 32) return;
      for (const [knownUrl, expiresAt] of internalUrls) {
        if (expiresAt <= now || internalUrls.size > 32) internalUrls.delete(knownUrl);
      }
    },
    isInternal(url: string) {
      const key = String(url || "");
      const expiresAt = internalUrls.get(key);
      if (!expiresAt) return false;
      if (expiresAt <= Date.now()) { internalUrls.delete(key); return false; }
      return true;
    },
    rememberTransport(url: string) {
      if (!url) return;
      transportUrls.add(url);
      if (transportUrls.size > 32) {
        const oldest = transportUrls.values().next().value;
        if (oldest !== undefined) transportUrls.delete(oldest);
      }
    },
    hasTransport(url: string) { return !!url && transportUrls.has(url); },
    clearTransport() { transportUrls.clear(); }
  };
}
