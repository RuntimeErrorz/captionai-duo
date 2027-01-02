// inject/player-session.ts — MAIN world.
// Player-response lookup, live-stream detection, catalog reconciliation,
// and visibility-aware video polling.

import type { CaptionCatalog, CaptionTrackInfo } from "./caption-tracks.ts";
import {
  currentPlayerResponseRef,
  subscribeYouTubeNavigationEvents
} from "./player-adapter.ts";

export { currentPlayerResponseRef };

export function isLiveStreamTimedtextUrl(url: unknown): boolean {
  try {
    return new URL(String(url || ""), location.href).searchParams.has("sq");
  } catch (_e) {
    return false;
  }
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
    if (!changed && videoId === lastPolledVideoId &&
        responseRef && responseRef === lastPolledPlayerResponse) {
      return;
    }
    lastPolledVideoId = videoId;
    lastPolledPlayerResponse = responseRef;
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
