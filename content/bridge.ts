// Bridge messages from the MAIN-world timedtext interceptor.
import { normalizeChannelId, normalizeVideoMetadata } from "../shared/context-metadata.ts";
import { maybeScheduleAutoGlossaryDistill, refreshActiveChannelGlossary } from "./channel-glossary.ts";
import { notifyTranscriptDataChanged, removeTranscriptSidebar } from "./transcript-sidebar.ts";
import { computeCueEnds } from "./display.ts";
import { onCues } from "./cue-indicator.ts";
import type { IncomingCuesMessage } from "./cue-indicator.ts";
import { activeCueIdxInList, cueTick, stopCueLoop } from "./cue-playback.ts";
import {
  captionButtonDebugState,
  forceCaptionReload,
  restoreCaptionsIfWeEnabled,
  scheduleCueRecovery,
  stopCueRecovery
} from "./cue-recovery.ts";
import { emitDebug } from "./diagnostics.ts";
import { syncPlayerToggle } from "./player-toggle.ts";
import { captionSession, resetCaptionSessionState } from "./session.ts";
import {
  ensureOverlay,
  INITIAL_CUE_RECOVERY_MS,
  nextConfigNonce,
  removeOverlay,
  sanitizeCueList,
  settings,
  uiDom,
  videoIdFromLocation
} from "./state-ui.ts";
import type { CaptionTrackEntry } from "./types.ts";

// =========================================================================
// BRIDGE <- inject.js
// =========================================================================
export const INJECT_DIAGNOSTIC_EVENTS = new Set([
  "bridge-config-received",
  "timedtext-captured",
  "cue-fetch-start",
  "cue-fetch-success",
  "cue-fetch-empty",
  "cue-fetch-error",
  "translation-fetch-start",
  "translation-fetch-success",
  "translation-fetch-error",
  "player-timedtext-response",
  "timedtext-watchdog-expired",
  "live-stream-detected"
]);

let injectBridgePort: MessagePort | null = null;
let injectBridgePortReady = false;

export function establishBridgePort(): boolean {
  if (injectBridgePort) return true;
  if (typeof MessageChannel !== "function" || typeof window !== "object" || !window ||
      typeof window.postMessage !== "function") {
    return false;
  }
  try {
    const channel = new MessageChannel();
    const localPort = channel.port1;
    const remotePort = channel.port2;
    localPort.onmessage = (evt: MessageEvent) => {
      handleInjectPayload(evt && evt.data);
    };
    if (typeof localPort.start === "function") localPort.start();
    injectBridgePort = localPort;
    injectBridgePortReady = false;
    window.postMessage(
      { source: "ytds-content", type: "bridge-port" },
      location.origin,
      [remotePort]
    );
    return true;
  } catch (_e) {
    closeBridgePort();
    return false;
  }
}

export function closeBridgePort(): void {
  injectBridgePortReady = false;
  if (injectBridgePort) {
    try { injectBridgePort.close(); } catch (_e) { /* ignore */ }
    injectBridgePort = null;
  }
}

function postToInject(payload: Record<string, unknown>): void {
  if (injectBridgePort && injectBridgePortReady) {
    try {
      injectBridgePort.postMessage(payload);
      return;
    } catch (_e) {
      closeBridgePort();
    }
  }
  try {
    window.postMessage(payload, location.origin);
  } catch (_e) { /* ignore */ }
}

export function handleInjectPayload(rawData: unknown): void {
  if (!rawData || typeof rawData !== "object" || Array.isArray(rawData)) return;
  const d = rawData as Record<string, unknown>;
  if (d.source !== "ytds-inject") return;
  if (d.type === "bridge-port-ack") {
    injectBridgePortReady = true;
    return;
  }
  if (d.type === "live-stream") {
    if (d.isLive === true) {
      onLiveStreamDetected({ videoId: d.videoId, reason: d.reason });
    }
    return;
  }
  if (d.type === "video-metadata") {
    if (!captionSession.currentVideoId || d.videoId !== captionSession.currentVideoId) return;
    const meta = normalizeVideoMetadata(d.metadata);
    if (!meta || (meta.videoId && meta.videoId !== captionSession.currentVideoId)) return;
    const prevChannelId = String((captionSession.videoMetadata && captionSession.videoMetadata.channelId) || "");
    captionSession.videoMetadata = meta;
    emitDebug("video-metadata-received", {
      videoId: meta.videoId || captionSession.currentVideoId,
      channelId: meta.channelId,
      channelName: meta.channelName,
      titleChars: meta.title.length,
      descriptionChars: meta.description.length,
      chapterCount: meta.chapters.length
    });
    if (meta.channelId && meta.channelId !== prevChannelId &&
        typeof refreshActiveChannelGlossary === "function") {
      void refreshActiveChannelGlossary(meta.channelId, "metadata");
    }
    if (typeof maybeScheduleAutoGlossaryDistill === "function") {
      maybeScheduleAutoGlossaryDistill();
    }
    if ((!uiDom || uiDom.settingsLoaded !== false) && typeof notifyTranscriptDataChanged === "function") {
      notifyTranscriptDataChanged();
    }
    return;
  }
  if (d.type === "caption-tracks") {
    if (!captionSession.currentVideoId || d.videoId !== captionSession.currentVideoId) return;
    const tracks = Array.isArray(d.tracks)
      ? d.tracks.slice(0, 100).map(normalizeCaptionTrack).filter((item): item is CaptionTrackEntry => !!item) : [];
    captionSession.availableCaptionTracks = tracks;
    const preferred = normalizeCaptionTrackSelection(d.preferredTrackId);
    captionSession.preferredCaptionTrackId = tracks.some((track) => track.id === preferred)
      ? preferred : tracks.length === 1 ? tracks[0].id : "";
    const nonceMatches = !captionSession.configNonce ||
      (typeof d.nonce === "number" && Number.isInteger(d.nonce) && d.nonce > 0 && d.nonce === captionSession.configNonce);
    if (nonceMatches) {
      const reported = normalizeCaptionTrackSelection(d.selectedTrackId);
      if (reported === "auto" || tracks.some((track) => track.id === reported)) {
        captionSession.selectedCaptionTrackId = reported;
      }
      const reportedTranslation = normalizeTranslationTrackSelection(d.selectedTranslationTrackId);
      if (reportedTranslation === "ai" || tracks.some((track) => track.id === reportedTranslation)) {
        captionSession.selectedTranslationTrackId = reportedTranslation;
      } else if (!tracks.some((track) => track.id === captionSession.selectedTranslationTrackId)) {
        captionSession.selectedTranslationTrackId = "ai";
        clearManualTranslationCues();
      }
    }
    emitDebug("caption-track-catalog", {
      reason: String(d.catalogReason || "changed").slice(0, 40),
      trackCount: tracks.length,
      tracks: tracks.map((track) => ({
        id: track.id,
        languageCode: track.languageCode,
        label: track.label,
        kind: track.kind,
        labelFallback: String(track.label || "").toLowerCase() ===
          String(track.languageCode || "").toLowerCase()
      }))
    });
    return;
  }
  if (d.type === "diagnostic") {
    if (d.videoId !== captionSession.currentVideoId || !settings.enabled ||
        typeof d.event !== "string" || !INJECT_DIAGNOSTIC_EVENTS.has(d.event)) return;
    emitDebug(`inject-${d.event}`, Object.assign(
      {},
      d.data && typeof d.data === "object" && !Array.isArray(d.data)
        ? (d.data as Record<string, unknown>) : {},
      {
        messageNonce: typeof d.nonce === "number" && Number.isInteger(d.nonce) ? d.nonce : 0,
        currentNonce: captionSession.configNonce,
        staleNonce: d.nonce !== captionSession.configNonce
      }
    ));
    return;
  }
  if (typeof d.nonce !== "number" || !Number.isInteger(d.nonce) || d.nonce <= 0 ||
      d.nonce !== captionSession.configNonce) return;
  if (d.videoId !== captionSession.currentVideoId) return;
  if (!settings.enabled) return;

  if (d.type === "cues") onCues(d as IncomingCuesMessage);
  else if (d.type === "nocues") onNoCues(d as IncomingCuesMessage);
  else if (d.type === "translation-cues") onManualTranslationCues(d as IncomingCuesMessage);
  else if (d.type === "translation-nocues" || d.type === "translation-cleared") {
    if (d.type === "translation-cleared" ||
        d.captionTrackId === captionSession.selectedTranslationTrackId) {
      clearManualTranslationCues();
    }
  }
}

export function onInjectMessage(evt: MessageEvent): void {
  if (evt.source !== window) return;
  if (evt.origin !== location.origin) return;
  handleInjectPayload(evt.data);
}

export function sendConfig(reason?: string, reuseNonce?: boolean): void {
  try {
    const nonce = reuseNonce && Number.isInteger(captionSession.configNonce) && captionSession.configNonce > 0
      ? captionSession.configNonce : nextConfigNonce();
    captionSession.configNonce = nonce;
    emitDebug("cue-config-sent", {
      nonce,
      reason: String(reason || "request"),
      captionTrackId: normalizeCaptionTrackSelection(captionSession.selectedCaptionTrackId) || "auto",
      translationTrackId: normalizeTranslationTrackSelection(captionSession.selectedTranslationTrackId) || "ai",
      captionButton: captionButtonDebugState()
    });
    postToInject({
      source: "ytds-content",
      type: "config",
      videoId: captionSession.currentVideoId || "",
      nonce,
      captionTrackId: normalizeCaptionTrackSelection(captionSession.selectedCaptionTrackId) || "auto",
      translationTrackId: normalizeTranslationTrackSelection(captionSession.selectedTranslationTrackId) || "ai"
    });
  } catch (_e) { /* ignore */ }
}

export function normalizeCaptionTrackSelection(value: unknown): string {
  const text = String(value || "").trim().slice(0, 160);
  if (!text || text === "auto") return "auto";
  return /^[A-Za-z0-9._:-]+$/.test(text) ? text : "";
}

export function normalizeTranslationTrackSelection(value: unknown): string {
  const text = String(value || "").trim().slice(0, 160);
  if (!text || text === "ai") return "ai";
  return /^[A-Za-z0-9._:-]+$/.test(text) ? text : "";
}

export function clearCaptionTrackState(): void {
  captionSession.cueList = null;
  captionSession.cueVideoId = "";
  captionSession.activeCueIdx = -1;
  captionSession.sentGroups = null;
  captionSession.cueToGroup = null;
  captionSession.cueToGroups = null;
  captionSession.semanticBatchWindows = [];
  captionSession.semanticGroupToBatch = [];
  captionSession.cueTrackKind = "";
  captionSession.cueSourceLang = "";
  captionSession.cueTrackSignature = "";
  captionSession.duplicateCueEvents = 0;
  captionSession.lastDebugCueIdx = -1;
}

export function isLiveStreamNoCuesReason(reason: unknown): boolean {
  const text = String(reason || "");
  return text === "live-stream-sq" || text.startsWith("live-stream");
}

export function onLiveStreamDetected(data: {
  videoId?: unknown;
  reason?: unknown;
} | null | undefined): void {
  if (!data || typeof data !== "object") return;
  const activeVideoId = captionSession.currentVideoId ||
    (typeof videoIdFromLocation === "function" ? videoIdFromLocation() : "");
  if (!activeVideoId || data.videoId !== activeVideoId) return;
  const firstNotice = !captionSession.liveStreamUnsupported;
  captionSession.liveStreamUnsupported = true;
  if (typeof stopCueLoop === "function") stopCueLoop();
  if (typeof resetCaptionSessionState === "function") {
    resetCaptionSessionState("live-stream-auto-closed");
  }
  clearCaptionTrackState();
  clearManualTranslationCues(false);
  if (typeof stopCueRecovery === "function") stopCueRecovery();
  if (typeof restoreCaptionsIfWeEnabled === "function") restoreCaptionsIfWeEnabled();
  if (typeof removeOverlay === "function") removeOverlay();
  if (typeof removeTranscriptSidebar === "function") removeTranscriptSidebar();
  if (typeof document === "object" && document && document.documentElement &&
      document.documentElement.classList) {
    document.documentElement.classList.remove("ytds-active");
  }
  if (typeof syncPlayerToggle === "function") syncPlayerToggle();
  if (firstNotice && typeof emitDebug === "function") {
    emitDebug("live-stream-auto-closed", {
      videoId: activeVideoId,
      reason: String(data.reason || "live-stream").slice(0, 60)
    });
  }
}

export function onNoCues(data: IncomingCuesMessage | null | undefined): void {
  if (!data || !captionSession.currentVideoId || data.videoId !== captionSession.currentVideoId) return;
  if (typeof data.nonce !== "number" || !Number.isInteger(data.nonce) || data.nonce <= 0 ||
      data.nonce !== captionSession.configNonce) return;
  if (isLiveStreamNoCuesReason(data.reason)) {
    emitDebug("cues-unavailable", {
      reason: String(data.reason || "live-stream"),
      detail: String(data.detail || "").slice(0, 240),
      requestFreshSource: false,
      captionButton: captionButtonDebugState()
    });
    onLiveStreamDetected(data);
    return;
  }
  stopCueLoop();
  resetCaptionSessionState("caption-cues-unavailable");
  clearCaptionTrackState();
  if (typeof notifyTranscriptDataChanged === "function") notifyTranscriptDataChanged(true);
  emitDebug("cues-unavailable", {
    reason: String(data.reason || "unknown"),
    detail: String(data.detail || "").slice(0, 240),
    requestFreshSource: !!data.requestFreshSource,
    captionButton: captionButtonDebugState()
  });
  if (!settings.enabled) return;
  if (data.requestFreshSource) forceCaptionReload("empty-player-source");
  scheduleCueRecovery();
}

export function normalizeCaptionTrack(value: unknown): CaptionTrackEntry | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const id = normalizeCaptionTrackSelection(raw.id);
  const languageCode = String(raw.languageCode || "").trim().replace(/_/g, "-").slice(0, 24);
  const label = String(raw.label || languageCode).replace(/\s+/g, " ").trim().slice(0, 120);
  if (!id || id === "auto" ||
      !/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$/.test(languageCode) || !label) return null;
  return { id, languageCode, label, kind: raw.kind === "asr" ? "asr" : "manual" };
}

// A valid cue response is also authoritative evidence that the current video
// has an active caption track. Keep that evidence in the content-side catalog
// so a navigation cannot leave the popup empty when YouTube's player response
// arrives later (or omits its caption-track renderer altogether).
export function rememberCaptionTrackFromCue(data: {
  sourceLang?: unknown;
  trackKind?: unknown;
  captionTrackId?: unknown;
} | null | undefined): boolean {
  if (!data || typeof data !== "object") return false;
  const languageCode = String(data.sourceLang || "").trim().replace(/_/g, "-").slice(0, 24);
  if (!/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$/.test(languageCode)) return false;
  const kind: "asr" | "manual" = data.trackKind === "asr" ? "asr" : "manual";
  const reportedId = normalizeCaptionTrackSelection(data.captionTrackId);
  const id = reportedId && reportedId !== "auto"
    ? reportedId : `track:${languageCode.toLowerCase()}:${kind}:observed`;
  const tracks = Array.isArray(captionSession.availableCaptionTracks)
    ? captionSession.availableCaptionTracks : [];
  let track = tracks.find((item) => item && item.id === id);
  if (!track) {
    const sameKind = tracks.filter((item) => item &&
      item.languageCode === languageCode && item.kind === kind);
    if (sameKind.length === 1) track = sameKind[0];
  }
  let changed = false;
  if (!track) {
    if (tracks.length >= 100) return false;
    track = { id, languageCode, label: languageCode, kind };
    captionSession.availableCaptionTracks = tracks.concat(track);
    changed = true;
  }
  if (captionSession.selectedCaptionTrackId === "auto" &&
      (!captionSession.preferredCaptionTrackId ||
       !captionSession.availableCaptionTracks.some((item) =>
         item.id === captionSession.preferredCaptionTrackId))) {
    captionSession.preferredCaptionTrackId = track.id;
    changed = true;
  }
  return changed;
}

export function requestCaptionTrackCatalog(force?: boolean): void {
  postToInject({
    source: "ytds-content",
    type: "caption-tracks-request",
    videoId: String(captionSession.currentVideoId || ""),
    nonce: Number(captionSession.configNonce) || 0,
    force: force === true
  });
}

function readChannelFromDom(): { channelId: string; channelName: string; title: string } {
  if (typeof document === "undefined" || !document) {
    return { channelId: "", channelName: "", title: "" };
  }
  let channelId = "";
  let channelName = "";
  let title = "";
  try {
    const metaChannel = document.querySelector('meta[itemprop="channelId"]') as HTMLMetaElement | null;
    if (metaChannel && metaChannel.content) {
      channelId = normalizeChannelId(metaChannel.content);
    }
    const ownerLinks = typeof document.querySelectorAll === "function"
      ? Array.from(document.querySelectorAll(
          'ytd-watch-metadata ytd-video-owner-renderer a[href], ytd-watch-metadata ytd-channel-name a[href], #owner ytd-channel-name a[href]'
        ))
      : [];
    for (const node of ownerLinks) {
      const link = node as HTMLAnchorElement;
      if (typeof link.closest === "function" && link.closest("[hidden]")) continue;
      const href = String(link.getAttribute && link.getAttribute("href") || "");
      const text = String(link.textContent || "").replace(/\s+/g, " ").trim();
      if (!channelName && text) channelName = text.slice(0, 100);
      if (!channelId && href) {
        const ucMatch = /\/channel\/(UC[A-Za-z0-9_-]{10,40})/.exec(href);
        if (ucMatch) channelId = normalizeChannelId(ucMatch[1]);
        else {
          const handleMatch = /^\/(@[A-Za-z0-9._-]{2,60})(?:\/|$|\?)/.exec(href);
          if (handleMatch) channelId = normalizeChannelId(handleMatch[1]);
        }
      }
      if (channelId && channelName) break;
    }
    const titleSelector = "h1.ytd-watch-metadata yt-formatted-string, h1.title yt-formatted-string";
    const firstTitleEl = document.querySelector(titleSelector);
    const firstHidden = !!(firstTitleEl && typeof (firstTitleEl as Element).closest === "function" &&
      (firstTitleEl as Element).closest("[hidden]"));
    if (firstTitleEl && !firstHidden && firstTitleEl.textContent) {
      title = firstTitleEl.textContent.replace(/\s+/g, " ").trim().slice(0, 160);
    } else if (firstHidden && typeof document.querySelectorAll === "function") {
      for (const titleEl of Array.from(document.querySelectorAll(titleSelector))) {
        if (typeof (titleEl as Element).closest === "function" && (titleEl as Element).closest("[hidden]")) {
          continue;
        }
        const rawTitle = (titleEl.textContent || "").replace(/\s+/g, " ").trim();
        if (rawTitle) {
          title = rawTitle.slice(0, 160);
          break;
        }
      }
    }
  } catch (_e) { /* ignore DOM fallback errors */ }
  return { channelId, channelName, title };
}

export function ensureDomFallbackVideoMetadata(): void {
  if (!captionSession.currentVideoId) return;
  const existing = captionSession.videoMetadata;
  if (existing && existing.channelId) return;
  const dom = readChannelFromDom();
  if (!dom.channelId && !dom.channelName && !dom.title) return;
  const merged = normalizeVideoMetadata({
    videoId: captionSession.currentVideoId,
    channelId: (existing && existing.channelId) || dom.channelId,
    channelName: (existing && existing.channelName) || dom.channelName,
    title: (existing && existing.title) || dom.title,
    description: (existing && existing.description) || "",
    chapters: (existing && existing.chapters) || []
  });
  if (!merged) return;
  const prevChannelId = String((existing && existing.channelId) || "");
  captionSession.videoMetadata = merged;
  if (merged.channelId && merged.channelId !== prevChannelId &&
      typeof refreshActiveChannelGlossary === "function") {
    void refreshActiveChannelGlossary(merged.channelId, "dom-fallback");
  }
}

export function captionTrackResponse() {
  ensureDomFallbackVideoMetadata();
  const meta = captionSession.videoMetadata;
  const liveStream = !!captionSession.liveStreamUnsupported;
  return {
    ok: true,
    videoId: captionSession.currentVideoId,
    channelId: String((meta && meta.channelId) || ""),
    channelName: String((meta && meta.channelName) || ""),
    videoTitle: String((meta && meta.title) || ""),
    liveStream,
    tracks: liveStream ? [] : captionSession.availableCaptionTracks.map((track) => ({ ...track })),
    preferredTrackId: liveStream ? "" : captionSession.preferredCaptionTrackId,
    selectedTrackId: normalizeCaptionTrackSelection(captionSession.selectedCaptionTrackId) || "auto",
    selectedTranslationTrackId:
      normalizeTranslationTrackSelection(captionSession.selectedTranslationTrackId) || "ai"
  };
}

export function clearManualTranslationCues(repaint = true): void {
  captionSession.translationCueList = null;
  if (repaint && typeof notifyTranscriptDataChanged === "function") notifyTranscriptDataChanged(true);
  if (repaint && captionSession.cueList) cueTick();
}

export function manualTranslationSelected(): boolean {
  return captionSession.selectedTranslationTrackId !== "ai";
}

export function manualTranslationTextAt(timeMs: number): string {
  const list = captionSession.translationCueList;
  if (!Array.isArray(list) || !list.length) return "";
  const idx = typeof activeCueIdxInList === "function" ? activeCueIdxInList(list, timeMs) : -1;
  return idx >= 0 ? list[idx].text : "";
}

export function onManualTranslationCues(data: IncomingCuesMessage | null | undefined): void {
  if (!data || data.videoId !== captionSession.currentVideoId ||
      typeof data.nonce !== "number" || !Number.isInteger(data.nonce) || data.nonce <= 0 ||
      data.nonce !== captionSession.configNonce ||
      !manualTranslationSelected() || data.captionTrackId !== captionSession.selectedTranslationTrackId) return;
  const list = sanitizeCueList(data.cues);
  if (!list || !list.length) return;
  list.sort((a, b) => a.start - b.start);
  computeCueEnds(list);
  captionSession.translationCueList = list;
  if (typeof notifyTranscriptDataChanged === "function") notifyTranscriptDataChanged(true);
  if (captionSession.cueList) cueTick();
}

export function clearCaptionTrackPresentation(clearTranslation = true): void {
  stopCueLoop();
  stopCueRecovery();
  resetCaptionSessionState("caption-track-selection");
  clearCaptionTrackState();
  if (clearTranslation) clearManualTranslationCues(false);
  if (typeof notifyTranscriptDataChanged === "function") notifyTranscriptDataChanged(true);
  if (uiDom.overlay) removeOverlay();
  if (settings.enabled) ensureOverlay();
}

export function setCaptionTrackSelection(value: unknown) {
  if (captionSession.liveStreamUnsupported) return { ok: false, reason: "livestream" };
  const trackId = normalizeCaptionTrackSelection(value);
  if (!trackId) return { ok: false, reason: "invalid-track" };
  if (trackId !== "auto" &&
      !captionSession.availableCaptionTracks.some((track) => track.id === trackId)) {
    return { ok: false, reason: "unknown-track" };
  }
  if (trackId === captionSession.selectedCaptionTrackId) return captionTrackResponse();
  captionSession.selectedCaptionTrackId = trackId;
  // The translation track is independent. Keep its loaded timeline when only
  // the original language changes.
  clearCaptionTrackPresentation(false);
  if (settings.enabled) {
    sendConfig("caption-track-selection");
    if (typeof scheduleCueRecovery === "function") scheduleCueRecovery(INITIAL_CUE_RECOVERY_MS);
  }
  return captionTrackResponse();
}

export function setCaptionTranslationSelection(value: unknown) {
  if (captionSession.liveStreamUnsupported) return { ok: false, reason: "livestream" };
  const trackId = normalizeTranslationTrackSelection(value);
  if (!trackId) return { ok: false, reason: "invalid-track" };
  if (trackId !== "ai" &&
      !captionSession.availableCaptionTracks.some((track) => track.id === trackId)) {
    return { ok: false, reason: "unknown-track" };
  }
  if (trackId === captionSession.selectedTranslationTrackId) return captionTrackResponse();
  captionSession.selectedTranslationTrackId = trackId;
  clearCaptionTrackPresentation();
  if (settings.enabled) {
    sendConfig("translation-track-selection");
    if (typeof scheduleCueRecovery === "function") scheduleCueRecovery(INITIAL_CUE_RECOVERY_MS);
  }
  return captionTrackResponse();
}
