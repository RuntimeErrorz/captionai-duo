// inject/player-session.ts — MAIN world.
// Player-response lookup, live-stream detection, catalog reconciliation,
// and visibility-aware video polling.

import type { CaptionCatalog, CaptionTrackInfo } from "./caption-tracks.ts";
import {
  collectPlayerResponses,
  currentPlayerResponseRef,
  orderedPlayerElements,
  parsePlayerResponseObject,
  subscribeYouTubeNavigationEvents
} from "./player-adapter.ts";

export { currentPlayerResponseRef };

export interface LiveStreamDetection {
  known: boolean;
  isLive: boolean;
  reason: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>) : null;
}

export function isLiveStreamTimedtextUrl(url: unknown): boolean {
  try {
    return new URL(String(url || ""), location.href).searchParams.has("sq");
  } catch (_e) {
    return false;
  }
}

export function isLiveStreamPlayerResponse(
  response: Record<string, unknown> | null | undefined,
  videoId: string
): LiveStreamDetection {
  const res = asRecord(response);
  if (!res || !videoId) return { known: false, isLive: false, reason: "" };
  const details = asRecord(res.videoDetails);
  const respVid = typeof (details && details.videoId) === "string" ? String(details!.videoId) : "";
  if (respVid !== videoId) return { known: false, isLive: false, reason: "" };

  // Archived live VOD replays keep videoDetails.isLiveContent === true while
  // isLive is false/absent and liveBroadcastDetails.isLiveNow is false. Only
  // active broadcasts and upcoming/offline live rooms lack VOD subtitles.
  if (details && details.isLive === true) {
    return { known: true, isLive: true, reason: "live-stream-player" };
  }
  const micro = asRecord(asRecord(res.microformat) && asRecord(res.microformat)!.playerMicroformatRenderer);
  const broadcast = asRecord(micro && micro.liveBroadcastDetails);
  if (broadcast && broadcast.isLiveNow === true) {
    return { known: true, isLive: true, reason: "live-stream-broadcast" };
  }
  const playability = asRecord(res.playabilityStatus);
  if ((details && details.isUpcoming === true) ||
      (playability && playability.status === "LIVE_STREAM_OFFLINE")) {
    return { known: true, isLive: true, reason: "live-stream-upcoming" };
  }
  return { known: true, isLive: false, reason: "" };
}

export function detectLiveStream(videoId: string): LiveStreamDetection {
  if (!videoId) return { known: false, isLive: false, reason: "" };
  let known = false;
  for (const response of collectPlayerResponses()) {
    const det = isLiveStreamPlayerResponse(response, videoId);
    if (det.isLive) return det;
    if (det.known) known = true;
  }
  for (const player of orderedPlayerElements()) {
    if (!player) continue;
    try {
      const videoData = typeof player.getVideoData === "function" ? asRecord(player.getVideoData()) : null;
      const dataVid = typeof (videoData && videoData.video_id) === "string"
        ? String(videoData!.video_id) : "";
      if (dataVid !== videoId) continue;
      if (videoData && videoData.isLive === true) {
        return { known: true, isLive: true, reason: "live-stream-player" };
      }
      if (player.classList && typeof player.classList.contains === "function" &&
          player.classList.contains("ytp-live")) {
        return { known: true, isLive: true, reason: "live-stream-player" };
      }
      known = true;
    } catch (_e) { /* never throw into the page */ }
  }
  return { known, isLive: false, reason: "" };
}

function responseRefMatchesVideoId(responseRef: unknown, videoId: string): boolean {
  const parsed = parsePlayerResponseObject(responseRef);
  if (!parsed) return false;
  const details = asRecord(parsed.videoDetails);
  const respVid = typeof (details && details.videoId) === "string" ? String(details!.videoId) : "";
  return !respVid || respVid === videoId;
}

function mergeTrackSource(
  sourcesMap: Map<string, string>,
  id: string,
  incomingSource: string,
  hasSessionParams: (url: string) => boolean,
  vidOfUrl: (url: string) => string
): void {
  const existing = sourcesMap.get(id);
  if (existing && hasSessionParams(existing) && !hasSessionParams(incomingSource) &&
      vidOfUrl(existing) === vidOfUrl(incomingSource)) {
    return;
  }
  sourcesMap.set(id, incomingSource);
}

export interface ReconcileCurrentState {
  force?: boolean;
  availableCaptionTracks: CaptionTrackInfo[];
  catalogPreferredCaptionTrackId: string;
  preferredCaptionTrackId: string;
  captionTrackSources: Map<string, string>;
  captionTrackSourceKeys: Map<string, string>;
  captionTrackFingerprint: string;
  selectedCaptionTrackId: string;
  selectedTranslationTrackId: string;
  sourceUrl: string;
  sourceTrackId: string;
  pendingTranslationTrackId: string;
}

export type ReconcileResult =
  | { changed: false }
  | {
      changed: true;
      availableCaptionTracks: CaptionTrackInfo[];
      catalogPreferredCaptionTrackId: string;
      preferredCaptionTrackId: string;
      captionTrackSources: Map<string, string>;
      captionTrackSourceKeys: Map<string, string>;
      captionTrackFingerprint: string;
      selectedCaptionTrackId: string;
      selectedTranslationTrackId: string;
      sourceTrackId: string;
      pendingTranslationTrackId: string;
    };

export function reconcileCaptionCatalog(
  catalog: CaptionCatalog,
  current: ReconcileCurrentState,
  helpers: {
    hasSessionParams: (url: string) => boolean;
    vidOfUrl: (url: string) => string;
    normKey: (url: string) => string;
  }
): ReconcileResult {
  const nextTracks = catalog.tracks.slice(0, 100);
  const nextCatalogPreferred = nextTracks.some((track) => track.id === catalog.preferredTrackId)
    ? catalog.preferredTrackId : "";
  const retainedPreferred = current.preferredCaptionTrackId && nextTracks.some((track) =>
    track.id === current.preferredCaptionTrackId) ? current.preferredCaptionTrackId : "";
  const nextPreferred = nextCatalogPreferred || retainedPreferred ||
    (nextTracks.length === 1 ? nextTracks[0].id : "");
  const catalogSources = new Map(Object.entries(catalog.sources || {}));
  const catalogSourceKeys = new Map(
    Object.entries(catalog.sourceKeys || {}).map(([id, key]) => [key, id])
  );
  const changed = !!current.force || catalog.fingerprint !== current.captionTrackFingerprint ||
    nextPreferred !== current.preferredCaptionTrackId ||
    nextCatalogPreferred !== current.catalogPreferredCaptionTrackId;

  if (!changed) {
    for (const [id, source] of catalogSources) {
      mergeTrackSource(current.captionTrackSources, id, source, helpers.hasSessionParams, helpers.vidOfUrl);
    }
    for (const [key, id] of catalogSourceKeys) current.captionTrackSourceKeys.set(key, id);
    return { changed: false };
  }

  const migrateTrackId = (id: string): string => {
    if (!id || id === "auto" || id === "ai" || nextTracks.some((track) => track.id === id)) return id;
    const prev = current.availableCaptionTracks.find((track) => track.id === id);
    if (!prev) return id;
    const replacement = nextTracks.filter((track) =>
      track.languageCode.toLowerCase() === prev.languageCode.toLowerCase() && track.kind === prev.kind
    );
    return replacement.length === 1 ? replacement[0].id : id;
  };

  const nextTrackIds = new Set(nextTracks.map((track) => track.id));
  const mergedSources = new Map<string, string>();
  const catalogKeyById = new Map<string, string>();
  for (const [key, id] of catalogSourceKeys) {
    if (nextTrackIds.has(id) && !catalogKeyById.has(id)) catalogKeyById.set(id, key);
  }
  for (const [id, source] of catalogSources) {
    if (!nextTrackIds.has(id)) continue;
    let existing = current.captionTrackSources.get(id);
    if (!existing) {
      const catKey = catalogKeyById.get(id);
      const oldId = catKey ? current.captionTrackSourceKeys.get(catKey) : "";
      if (oldId) existing = current.captionTrackSources.get(oldId);
    }
    if (existing) mergedSources.set(id, existing);
    mergeTrackSource(mergedSources, id, source, helpers.hasSessionParams, helpers.vidOfUrl);
  }
  const mergedSourceKeys = new Map<string, string>();
  for (const [key, id] of current.captionTrackSourceKeys) {
    const migrated = migrateTrackId(id);
    if (nextTrackIds.has(migrated)) mergedSourceKeys.set(key, migrated);
  }
  for (const [key, id] of catalogSourceKeys) {
    if (nextTrackIds.has(id)) mergedSourceKeys.set(key, id);
  }

  return {
    changed: true,
    availableCaptionTracks: nextTracks,
    catalogPreferredCaptionTrackId: nextCatalogPreferred,
    preferredCaptionTrackId: nextPreferred,
    captionTrackSources: mergedSources,
    captionTrackSourceKeys: mergedSourceKeys,
    captionTrackFingerprint: String(catalog.fingerprint || ""),
    selectedCaptionTrackId: migrateTrackId(current.selectedCaptionTrackId),
    selectedTranslationTrackId: migrateTrackId(current.selectedTranslationTrackId),
    sourceTrackId: (current.sourceUrl && catalogSourceKeys.get(helpers.normKey(current.sourceUrl))) ||
      migrateTrackId(current.sourceTrackId),
    pendingTranslationTrackId: migrateTrackId(current.pendingTranslationTrackId)
  };
}

export function selectIncomingTrackCandidate(
  url: string,
  state: {
    selectedCaptionTrackId: string;
    preferredCaptionTrackId: string;
    availableCaptionTracks: CaptionTrackInfo[];
    captionTrackSources: Map<string, string>;
  },
  helpers: {
    sourceTrackUrl: (url: string) => string;
    captionTrackIdForUrl: (url: string) => string;
    hasTlang: (url: string) => boolean;
  }
): { originalUrl: string; matchedId: string; candidate: string; watches: boolean; trackId: string } {
  const originalUrl = helpers.sourceTrackUrl(url);
  const matchedId = helpers.captionTrackIdForUrl(originalUrl);
  if (state.selectedCaptionTrackId === "auto") {
    const preferredId = state.preferredCaptionTrackId &&
      state.availableCaptionTracks.some((track) => track.id === state.preferredCaptionTrackId)
      ? state.preferredCaptionTrackId : state.availableCaptionTracks.length === 1
        ? state.availableCaptionTracks[0].id : "";
    if (preferredId && matchedId && matchedId !== preferredId) {
      const preferredSource = state.captionTrackSources.get(preferredId) || "";
      if (preferredSource) {
        return { originalUrl, matchedId, candidate: preferredSource, watches: false, trackId: preferredId };
      }
    }
    return {
      originalUrl,
      matchedId,
      candidate: originalUrl,
      watches: !helpers.hasTlang(url),
      trackId: matchedId || preferredId
    };
  }
  const candidate = matchedId === state.selectedCaptionTrackId ? originalUrl : "";
  return { originalUrl, matchedId, candidate, watches: !!candidate && !helpers.hasTlang(url), trackId: matchedId };
}

export function createVideoPollController(options: {
  checkVideoChange?: () => boolean;
  getCurrentVideoId?: () => string;
  onCatalogNeeded?: (force: boolean) => void;
}) {
  const checkVideoChange = options && typeof options.checkVideoChange === "function"
    ? options.checkVideoChange : () => false;
  const getCurrentVideoId = options && typeof options.getCurrentVideoId === "function"
    ? options.getCurrentVideoId : () => "";
  const onCatalogNeeded = options && typeof options.onCatalogNeeded === "function"
    ? options.onCatalogNeeded : () => {};
  let lastPolledVideoId = "";
  let lastPolledPlayerResponse: unknown = null;
  let videoPollTimer: ReturnType<typeof setInterval> | null = null;
  const pageDocument = typeof document === "object" && document ? document : null;
  const pageHidden = () => !!(pageDocument && pageDocument.hidden === true);

  function pollVideoAndTracks(): void {
    const changed = checkVideoChange();
    const videoId = getCurrentVideoId();
    if (!videoId) {
      lastPolledVideoId = "";
      lastPolledPlayerResponse = null;
      return;
    }
    const responseRef = currentPlayerResponseRef();
    const responseMatches = !!responseRef && responseRefMatchesVideoId(responseRef, videoId);
    if (!changed && videoId === lastPolledVideoId &&
        responseMatches && responseRef === lastPolledPlayerResponse) {
      return;
    }
    lastPolledVideoId = videoId;
    lastPolledPlayerResponse = responseMatches ? responseRef : null;
    onCatalogNeeded(false);
  }

  function syncVideoPoll(): void {
    if (pageHidden()) {
      if (videoPollTimer) {
        clearInterval(videoPollTimer);
        videoPollTimer = null;
      }
      return;
    }
    if (videoPollTimer) return;
    pollVideoAndTracks();
    videoPollTimer = setInterval(pollVideoAndTracks, 500);
  }

  let unsubNav: (() => void) | null = null;

  function start(): void {
    if (pageDocument && typeof pageDocument.addEventListener === "function") {
      pageDocument.addEventListener("visibilitychange", syncVideoPoll, false);
    }
    if (!unsubNav) {
      unsubNav = subscribeYouTubeNavigationEvents(() => {
        if (!pageHidden()) pollVideoAndTracks();
      });
    }
    if (!pageHidden()) videoPollTimer = setInterval(pollVideoAndTracks, 500);
  }

  return { start, pollVideoAndTracks, syncVideoPoll };
}
