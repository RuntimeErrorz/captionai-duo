// MAIN-world YouTube caption-track catalog. Keep proof-bearing URLs inside the
// MAIN world; only the small, user-facing track metadata crosses the bridge.

import { isAllowedTimedtextUrl } from "../shared/youtube-url.ts";
import {
  collectPlayerResponses,
  orderedPlayerElements
} from "./player-adapter.ts";

export interface CaptionTrackInfo {
  id: string;
  languageCode: string;
  label: string;
  kind: "asr" | "manual";
}

export interface PlayerTrackOption {
  languageCode: string;
  kind: string;
  vssId?: string;
  trackName?: string;
}

export interface CaptionCatalog {
  tracks: CaptionTrackInfo[];
  sources: Record<string, string>;
  sourceKeys: Record<string, string>;
  playerOptions: Record<string, PlayerTrackOption>;
  preferredTrackId: string;
  fingerprint: string;
}

const TIMEDTEXT_MARK = "/api/timedtext";
const VOLATILE_PARAMS = [
  "fmt", "pot", "potc", "c", "cver", "cplayer", "cbr", "cbrver", "cbrand", "cmodel",
  "cos", "cosver", "cplatform", "tlang", "expire", "sig", "signature", "sparams",
  "xorb", "xobt", "xovt", "xoaf", "hl", "ei", "opi", "exp", "caps"
];
let latestPlayerOptions = new Map<string, PlayerTrackOption>();

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function playerResponses(): Record<string, unknown>[] {
  return collectPlayerResponses();
}

function captionTrackRenderer(response: Record<string, unknown> | null): Record<string, unknown> | null {
  const captions = asObject(response && response.captions);
  return asObject(captions && captions.playerCaptionsTracklistRenderer);
}

function captionTracksFrom(response: Record<string, unknown> | null): Record<string, unknown>[] {
  const renderer = captionTrackRenderer(response);
  return renderer && Array.isArray(renderer.captionTracks)
    ? (renderer.captionTracks as Record<string, unknown>[])
    : [];
}

function languageCode(value: unknown): string {
  const text = String(value || "").trim().replace(/_/g, "-");
  return /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$/.test(text)
    ? text.slice(0, 24) : "";
}

function trackLabel(value: unknown): string {
  const name = asObject(value);
  if (name && typeof name.simpleText === "string") return name.simpleText.trim().slice(0, 120);
  if (name && Array.isArray(name.runs)) {
    return name.runs.map((run) => String((run && (run as Record<string, unknown>).text) || "")).join("")
      .replace(/\s+/g, " ").trim().slice(0, 120);
  }
  return "";
}

function isLanguageCodeLabel(label: string, language: string): boolean {
  const left = languageCode(label).toLowerCase();
  const right = languageCode(language).toLowerCase();
  if (!left || !right) return false;
  return left === right || left.split("-")[0] === right.split("-")[0];
}

function trackLabelForSource(source: string, fallback: string): string {
  const key = sourceKey(source);
  let codeLabel = "";
  if (key) {
    for (const response of playerResponses()) {
      for (const raw of captionTracksFrom(response)) {
        const rawSource = canonicalSource(raw && raw.baseUrl);
        if (rawSource && sourceKey(rawSource) === key) {
          const label = trackLabel(raw && raw.name);
          if (!label) continue;
          if (!isLanguageCodeLabel(label, fallback)) return label;
          if (!codeLabel) codeLabel = label;
        }
      }
    }
  }
  return codeLabel || fallback;
}

function canonicalSource(value: unknown): string {
  try {
    const url = new URL(String(value || ""), location.href);
    const normalized = url.toString();
    if (!url.pathname.includes(TIMEDTEXT_MARK) || !isAllowedTimedtextUrl(normalized)) return "";
    return normalized;
  } catch (_e) { return ""; }
}

export function sourceKey(value: string): string {
  try {
    const url = new URL(value, location.href);
    for (const key of VOLATILE_PARAMS) url.searchParams.delete(key);
    url.searchParams.sort();
    return url.toString();
  } catch (_e) { return ""; }
}

function hash(value: string): string {
  let result = 2166136261;
  for (let i = 0; i < value.length; i++) {
    result ^= value.charCodeAt(i);
    result = Math.imul(result, 16777619);
  }
  return (result >>> 0).toString(36);
}

export function observed(value: string): { track: CaptionTrackInfo; source: string; sourceKey: string } | null {
  const source = canonicalSource(value);
  if (!source) return null;
  let url: URL;
  try { url = new URL(source, location.href); } catch (_e) { return null; }
  const language = languageCode(url.searchParams.get("lang"));
  const key = sourceKey(source);
  if (!language || !key) return null;
  const kind: "asr" | "manual" = url.searchParams.get("kind") === "asr" ? "asr" : "manual";
  return {
    track: {
      id: `track:${language.toLowerCase()}:${kind}:${hash(key)}`,
      languageCode: language,
      label: trackLabelForSource(source, language),
      kind
    },
    source,
    sourceKey: key
  };
}

export function mergeObserved(
  value: string,
  videoId: string,
  tracks: CaptionTrackInfo[],
  sources: Map<string, string>,
  sourceKeys: Map<string, string>
): { tracks: CaptionTrackInfo[]; sources: Map<string, string>; sourceKeys: Map<string, string>; changed: boolean } | null {
  const obs = observed(value);
  if (!obs || !Array.isArray(tracks) || !(sources instanceof Map) ||
      !(sourceKeys instanceof Map)) return null;
  try {
    const sourceVideoId = new URL(obs.source, location.href).searchParams.get("v");
    if (videoId && sourceVideoId && sourceVideoId !== videoId) return null;
  } catch (_e) { return null; }

  const nextSources = new Map(sources);
  const nextSourceKeys = new Map(sourceKeys);
  const existingId = nextSourceKeys.get(obs.sourceKey);
  if (existingId) {
    nextSources.set(existingId, obs.source);
    return { tracks, sources: nextSources, sourceKeys: nextSourceKeys, changed: false };
  }

  const sameTrack = tracks.filter((track) =>
    track.languageCode.toLowerCase() === obs.track.languageCode.toLowerCase() &&
    track.kind === obs.track.kind
  );
  if (sameTrack.length === 1) {
    nextSources.set(sameTrack[0].id, obs.source);
    nextSourceKeys.set(obs.sourceKey, sameTrack[0].id);
    return { tracks, sources: nextSources, sourceKeys: nextSourceKeys, changed: false };
  }
  if (tracks.length >= 100) return null;

  let track = { ...obs.track };
  let id = track.id;
  let suffix = 1;
  while (tracks.some((item) => item.id === id)) id = `${track.id}:${suffix++}`;
  if (id !== track.id) track = { ...track, id };
  nextSources.set(track.id, obs.source);
  nextSourceKeys.set(obs.sourceKey, track.id);
  return {
    tracks: tracks.concat(track),
    sources: nextSources,
    sourceKeys: nextSourceKeys,
    changed: true
  };
}

export function trackIdForUrl(
  value: string,
  tracks: CaptionTrackInfo[],
  sourceKeys: Map<string, string>
): string {
  const key = sourceKey(value);
  if (key && sourceKeys instanceof Map && sourceKeys.has(key)) return sourceKeys.get(key) || "";
  if (!Array.isArray(tracks)) return "";
  let url: URL;
  try { url = new URL(value, location.href); } catch (_e) { return ""; }
  const language = languageCode(url.searchParams.get("lang"));
  const kind: "asr" | "manual" = url.searchParams.get("kind") === "asr" ? "asr" : "manual";
  const matches = tracks.filter((track) =>
    track.languageCode.toLowerCase() === language.toLowerCase() && track.kind === kind
  );
  return matches.length === 1 ? matches[0].id : "";
}

function safeIdPart(value: unknown): string {
  return String(value || "").toLowerCase().replace(/[^a-z0-9._-]+/g, "-").slice(0, 60);
}

function playerTrackOptions(
  raw: Record<string, unknown> | null | undefined,
  language: string,
  kind: "asr" | "manual"
): PlayerTrackOption {
  const options: PlayerTrackOption = { languageCode: language, kind: kind === "asr" ? "asr" : "" };
  const rawVssId = String((raw && raw.vssId) || "").trim();
  const vssId = /^[A-Za-z0-9._-]{1,60}$/.test(rawVssId) ? rawVssId : "";
  const trackName = String((raw && raw.trackName) || "").replace(/\s+/g, " ").trim().slice(0, 120);
  if (vssId) options.vssId = vssId;
  if (trackName) options.trackName = trackName;
  return options;
}

function sameAudioLanguage(left: unknown, right: unknown): boolean {
  const a = languageCode(left).toLowerCase().split("-");
  const b = languageCode(right).toLowerCase().split("-");
  return !!a[0] && a[0] === b[0];
}

function rawAudioTrackId(audio: Record<string, unknown> | null): string {
  if (!audio) return "";
  if (typeof audio.audioTrackId === "string" && audio.audioTrackId) return audio.audioTrackId;
  if (typeof audio.id === "string" && audio.id) return audio.id;
  return "";
}

function audioTrackLanguage(audio: Record<string, unknown> | null): string {
  if (!audio) return "";
  const rawId = rawAudioTrackId(audio);
  const idLang = rawId ? rawId.split(".")[0] : "";
  return languageCode(audio.languageCode || audio.language || idLang);
}

function isOriginalAudioStream(audio: Record<string, unknown> | null): boolean {
  if (!audio || audio.isAutoDubbed === true) return false;
  return /\.4$/.test(rawAudioTrackId(audio));
}

function isDubbedAudioStream(audio: Record<string, unknown> | null): boolean {
  if (!audio) return false;
  if (audio.isAutoDubbed === true) return true;
  return /\.10$/.test(rawAudioTrackId(audio));
}

function originalAudioTrack(response: Record<string, unknown> | null): Record<string, unknown> | null {
  const renderer = captionTrackRenderer(response);
  const audioTracks = Array.isArray(renderer && renderer.audioTracks)
    ? (renderer!.audioTracks as Record<string, unknown>[]) : [];
  if (!audioTracks.length) return null;
  const originalStream = audioTracks.find((a) => isOriginalAudioStream(a));
  if (originalStream) return originalStream;
  const offNonDubbed = audioTracks.find((a) => a && !isDubbedAudioStream(a) &&
    a.captionsInitialState === "CAPTIONS_INITIAL_STATE_OFF_RECOMMENDED"
  );
  if (offNonDubbed) return offNonDubbed;
  const defaultNonDubbed = audioTracks.find((a) => a && !isDubbedAudioStream(a) &&
    (a.isDefault === true || a.audioIsDefault === true || a.visibility === "DEFAULT")
  );
  if (defaultNonDubbed) return defaultNonDubbed;
  const primaryStream = audioTracks.find((a) => a && !isDubbedAudioStream(a) && !!rawAudioTrackId(a));
  if (primaryStream) return primaryStream;
  const offRecommended = audioTracks.find((a) => a &&
    a.captionsInitialState === "CAPTIONS_INITIAL_STATE_OFF_RECOMMENDED"
  );
  if (offRecommended) return offRecommended;
  const explicitDefault = audioTracks.find((a) => a &&
    (a.isDefault === true || a.audioIsDefault === true || a.visibility === "DEFAULT")
  );
  if (explicitDefault) return explicitDefault;
  return audioTracks[0] || null;
}

function audioLanguageCandidates(response: Record<string, unknown> | null): string[] {
  const out: string[] = [];
  const add = (value: unknown) => {
    const language = languageCode(value);
    if (language && !out.includes(language)) out.push(language);
  };
  const details = asObject(response && response.videoDetails);
  const microformat = asObject(response && response.microformat);
  const microPlayer = asObject(microformat && microformat.playerMicroformatRenderer);
  add(details && (details.defaultAudioLanguage || details.audioLanguage));
  add(microPlayer && (microPlayer.defaultAudioLanguage || microPlayer.audioLanguage));
  const origAudio = originalAudioTrack(response);
  if (origAudio && !isDubbedAudioStream(origAudio)) {
    add(audioTrackLanguage(origAudio));
  }
  const renderer = captionTrackRenderer(response);
  const audioTracks = Array.isArray(renderer && renderer.audioTracks)
    ? (renderer!.audioTracks as Record<string, unknown>[]) : [];
  for (const audio of audioTracks) {
    if (isOriginalAudioStream(audio)) add(audioTrackLanguage(audio));
  }
  const streaming = asObject(response && response.streamingData);
  const adaptiveAudios: Record<string, unknown>[] = [];
  for (const format of Array.isArray(streaming && streaming.adaptiveFormats)
    ? (streaming!.adaptiveFormats as Record<string, unknown>[]) : []) {
    const audio = asObject(format && format.audioTrack);
    if (audio) adaptiveAudios.push(audio);
  }
  // Prefer YouTube's original (.4) and non-dubbed default audio tracks; never
  // let AI-dubbed (.10 / isAutoDubbed) formats override the video's language.
  for (const audio of adaptiveAudios) {
    if (isOriginalAudioStream(audio)) add(audioTrackLanguage(audio));
  }
  for (const audio of adaptiveAudios) {
    if (!isDubbedAudioStream(audio) && (audio.audioIsDefault === true || audio.isDefault === true)) {
      add(audioTrackLanguage(audio));
    }
  }
  const nonDubbedLangs = new Set<string>();
  for (const audio of audioTracks) {
    if (!audio || typeof audio !== "object" || isDubbedAudioStream(audio)) continue;
    const lang = audioTrackLanguage(audio);
    if (lang) nonDubbedLangs.add(lang);
  }
  for (const audio of adaptiveAudios) {
    if (isDubbedAudioStream(audio)) continue;
    const lang = audioTrackLanguage(audio);
    if (lang) nonDubbedLangs.add(lang);
  }
  if (nonDubbedLangs.size === 1) {
    for (const lang of nonDubbedLangs) add(lang);
  }
  return out;
}

function parseTrackIndex(value: unknown): number {
  if (value == null || typeof value === "boolean") return NaN;
  if (typeof value === "string" && value.trim() === "") return NaN;
  const index = Number(value);
  return Number.isInteger(index) ? index : NaN;
}

function preferredRawTrackIndex(
  response: Record<string, unknown> | null,
  rawTracks: Record<string, unknown>[],
  allTracks: Record<string, unknown>[]
): number {
  const renderer = captionTrackRenderer(response);

  // 1. YouTube explicitly marked this track as the original-language transcription
  const explicitOriginal = rawTracks.findIndex((track) => track && track.isOriginal === true);
  if (explicitOriginal >= 0) return explicitOriginal;

  // 2. Video audio language (declared by creator / player response / original audio track)
  const audioCandidates = audioLanguageCandidates(response);
  for (const language of audioCandidates) {
    const exactLang = language.toLowerCase();
    // First prefer manual or default in this audio language
    const bestExact = rawTracks.findIndex((track) => track &&
      languageCode(track.languageCode).toLowerCase() === exactLang &&
      (track.kind !== "asr" || track.isDefault === true || track.isOriginal === true));
    if (bestExact >= 0) return bestExact;
    // Any exact match (e.g. ASR in the original audio language)
    const anyExact = rawTracks.findIndex((track) => track &&
      languageCode(track.languageCode).toLowerCase() === exactLang);
    if (anyExact >= 0) return anyExact;
    // Primary language match (e.g. "en" matching "en-US")
    const primary = rawTracks.findIndex((track) => track &&
      sameAudioLanguage(track.languageCode, language));
    if (primary >= 0) return primary;
  }

  // 3. Single spoken ASR language: when a video has no explicit audio-language
  // metadata, a single ASR track identifies the video's spoken language even if
  // many translated manual subtitle tracks are listed alphabetically first.
  const asrTracks = rawTracks.filter((track) => track && track.kind === "asr" && languageCode(track.languageCode));
  const asrPrimaryLangs = new Set(
    asrTracks.map((track) => languageCode(track.languageCode).toLowerCase().split("-")[0]).filter(Boolean)
  );
  if (asrPrimaryLangs.size === 1) {
    const spokenLang = languageCode(asrTracks[0].languageCode);
    const exactLang = spokenLang.toLowerCase();
    const manualExact = rawTracks.findIndex((track) => track &&
      languageCode(track.languageCode).toLowerCase() === exactLang && track.kind !== "asr");
    if (manualExact >= 0) return manualExact;
    const manualPrimary = rawTracks.findIndex((track) => track &&
      sameAudioLanguage(track.languageCode, spokenLang) && track.kind !== "asr");
    if (manualPrimary >= 0) return manualPrimary;
    const asrIndex = rawTracks.indexOf(asrTracks[0]);
    if (asrIndex >= 0) return asrIndex;
  }

  const audioAssignedTrackIndex = (audio: Record<string, unknown> | null): number => {
    if (!audio) return NaN;
    if (audio.defaultCaptionTrackIndex != null) return parseTrackIndex(audio.defaultCaptionTrackIndex);
    // captionTrackIndices lists all available tracks (often alphabetically);
    // only treat it as authoritative when it points to a single track.
    if (Array.isArray(audio.captionTrackIndices) && audio.captionTrackIndices.length === 1) {
      return parseTrackIndex(audio.captionTrackIndices[0]);
    }
    return NaN;
  };

  // 4. Original audio track's assigned default caption (for multi-audio / AI-dubbed videos)
  const origAudio = originalAudioTrack(response);
  if (origAudio) {
    const origIndex = audioAssignedTrackIndex(origAudio);
    if (Number.isInteger(origIndex) && origIndex >= 0 && origIndex < allTracks.length) {
      const filteredIndex = rawTracks.indexOf(allTracks[origIndex]);
      if (filteredIndex >= 0) return filteredIndex;
    }
  }

  // 5. Default audio track's caption track indices across any non-dubbed audio track
  for (const audio of Array.isArray(renderer && renderer.audioTracks)
    ? (renderer!.audioTracks as Record<string, unknown>[]) : []) {
    if (!audio || typeof audio !== "object" || isDubbedAudioStream(audio)) continue;
    const index = audioAssignedTrackIndex(audio);
    if (Number.isInteger(index) && index >= 0 && index < allTracks.length) {
      const filteredIndex = rawTracks.indexOf(allTracks[index]);
      if (filteredIndex >= 0) return filteredIndex;
    }
  }

  // 5. Creator-specified default subtitle track
  const explicitDefault = rawTracks.findIndex((track) => track && track.isDefault === true);
  if (explicitDefault >= 0) return explicitDefault;

  // 6. Only a single caption track exists
  if (rawTracks.length === 1) return 0;

  // 7. Regional viewer recommendation from YouTube (defaultCaptionTrackIndex)
  // Only used as a last resort when the video declares no audio language
  const defaultIndex = parseTrackIndex(renderer && renderer.defaultCaptionTrackIndex);
  if (Number.isInteger(defaultIndex) && defaultIndex >= 0 && defaultIndex < allTracks.length) {
    const filteredIndex = rawTracks.indexOf(allTracks[defaultIndex]);
    if (filteredIndex >= 0) return filteredIndex;
  }

  return -1;
}

function buildTrackLabelIndex(responses: Record<string, unknown>[]): Map<string, string> {
  const labels = new Map<string, string>();
  for (const response of responses) {
    for (const raw of captionTracksFrom(response)) {
      const rawSource = canonicalSource(raw && raw.baseUrl);
      if (!rawSource) continue;
      const key = sourceKey(rawSource);
      const label = trackLabel(raw && raw.name);
      if (!key || !label) continue;
      const language = languageCode(raw && raw.languageCode);
      const existing = labels.get(key);
      if (!existing || (isLanguageCodeLabel(existing, language) && !isLanguageCodeLabel(label, language))) {
        labels.set(key, label);
      }
    }
  }
  return labels;
}

function createCatalog(videoId: string): CaptionCatalog | null {
  if (!videoId) return null;
  const responses = playerResponses();
  let rawTracks: Record<string, unknown>[] = [];
  let allTracks: Record<string, unknown>[] = [];
  let playerResponse: Record<string, unknown> | null = null;
  for (const response of responses) {
    const details = response && typeof response.videoDetails === "object"
      ? (response.videoDetails as Record<string, unknown>) : null;
    const responseVideoId = typeof (details && details.videoId) === "string"
      ? String(details!.videoId) : "";
    if (responseVideoId && responseVideoId !== videoId) continue;
    const candidateTracks = captionTracksFrom(response);
    const currentTracks = candidateTracks.filter((raw) => {
      const source = canonicalSource(raw && raw.baseUrl);
      if (!source) return false;
      try {
        const sourceVideoId = new URL(source, location.href).searchParams.get("v");
        return !videoId || !sourceVideoId || sourceVideoId === videoId;
      } catch (_e) { return false; }
    });
    if (currentTracks.length) {
      rawTracks = currentTracks;
      allTracks = candidateTracks;
      playerResponse = response;
      break;
    }
  }
  if (!rawTracks.length) return null;

  const labelIndex = buildTrackLabelIndex(responses);
  const tracks: CaptionTrackInfo[] = [];
  const sources: Record<string, string> = Object.create(null);
  const sourceKeys: Record<string, string> = Object.create(null);
  const playerOptions: Record<string, PlayerTrackOption> = Object.create(null);
  const seenSources = new Map<string, string>();
  const usedIds = new Set<string>();
  const preferredIndex = preferredRawTrackIndex(playerResponse, rawTracks, allTracks);
  let preferredTrackId = "";
  rawTracks.forEach((raw, index) => {
    const source = canonicalSource(raw && raw.baseUrl);
    const key = sourceKey(source);
    const language = languageCode(raw && raw.languageCode);
    if (!source || !key || !language) return;
    if (seenSources.has(key)) {
      if (index === preferredIndex && !preferredTrackId) preferredTrackId = seenSources.get(key) || "";
      return;
    }
    const kind: "asr" | "manual" = raw && raw.kind === "asr" ? "asr" : "manual";
    const label = labelIndex.get(key) || trackLabel(raw && raw.name) || language;
    const vssId = safeIdPart(raw && raw.vssId);
    const baseId = `track:${language.toLowerCase()}:${kind}:${vssId || hash(key)}`;
    let id = baseId;
    if (usedIds.has(id)) id = `${baseId}:${index}`;
    usedIds.add(id);
    seenSources.set(key, id);
    tracks.push({ id, languageCode: language, label, kind });
    if (index === preferredIndex) preferredTrackId = id;
    sources[id] = source;
    sourceKeys[id] = key;
    playerOptions[id] = playerTrackOptions(raw, language, kind);
  });
  return {
    tracks,
    sources,
    sourceKeys,
    playerOptions,
    preferredTrackId: preferredTrackId || (tracks.length === 1 ? tracks[0].id : ""),
    fingerprint: tracks.map((track) =>
      [track.id, track.languageCode, track.label, track.kind].join("|")
    ).join("\n")
  };
}

export function scan(videoId: string): CaptionCatalog | null {
  const catalog = createCatalog(videoId);
  if (catalog && catalog.playerOptions) {
    latestPlayerOptions = new Map(Object.entries(catalog.playerOptions));
  }
  return catalog;
}

export function requestPlayerTrack(track: CaptionTrackInfo | null | undefined): boolean {
  if (!track) return false;
  const options: PlayerTrackOption = latestPlayerOptions.get(track.id) || {
    languageCode: track.languageCode, kind: track.kind === "asr" ? "asr" : ""
  };
  for (const player of orderedPlayerElements()) {
    if (!player || typeof player.setOption !== "function") continue;
    try {
      player.setOption("captions", "track", { ...options });
      return true;
    } catch (_e) { /* try the next player surface */ }
  }
  return false;
}
