// inject/index.ts — MAIN world, document_start.
// Hooks XMLHttpRequest + fetch to capture the YouTube player's OWN
// /api/timedtext request URL (which carries a valid "pot"), then reuses that
// proof-bearing URL to fetch the selected json3 cue track.
//
// NEVER throw into the page: every hook body is wrapped in try/catch.

import { videoIdFromUrl } from "../shared/youtube-url.ts";
import type { CueItem } from "../shared/types.ts";
import * as trackCatalog from "./caption-tracks.ts";
import type { CaptionTrackInfo } from "./caption-tracks.ts";
import * as trackTransport from "./track-transport.ts";
import * as translationTrack from "./translation-track.ts";
import * as networkHooks from "./network-hooks.ts";
import type { NetworkHookResponseMeta } from "./network-hooks.ts";
import * as playerSession from "./player-session.ts";
import * as videoMetadata from "./video-metadata.ts";

interface InjectGuardWindow extends Window {
  __ytdsInjected?: boolean;
}

(() => {
  const win = window as InjectGuardWindow;
  // ---- guard against double injection -------------------------------------
  if (win.__ytdsInjected) return;
  try {
    Object.defineProperty(win, "__ytdsInjected", {
      value: true, writable: false, enumerable: false, configurable: false
    });
  } catch (_e) { win.__ytdsInjected = true; }

  const {
    hasTlang,
    trackKindOf,
    sourceLanguageOf,
    sourceTrackUrl,
    normalizeCaptionTrackSelection,
    isTimedtext,
    hasSessionParams
  } = trackTransport;
  const vidOfUrl = (url: string) => trackTransport.vidOfUrl(url, videoIdFromLocation());
  const provenance = trackTransport.createTimedtextProvenance(20000);
  const rememberInternalTimedtext = provenance.rememberInternal;
  const isInternalTimedtext = provenance.isInternal;
  let sourceUrl = "";
  // The videoId that sourceUrl was captured for. produceCues bails if this no
  // longer matches the current location video, so a stale (previous-video) URL
  // can never be fetched and posted under the new videoId.
  let sourceVid = "";
  // Identity of the captured source track, ignoring fmt/pot/tlang. Used so our own
  // json3 re-fetches (and pot rotations on the same track) are not mistaken for
  // a brand-new source — which would otherwise re-trigger produceCues in a loop.
  let sourceKey = "";
  let sourceTrackId = "";
  // Monotonic identity of the player's selected source track. Two different
  // timedtext tracks can be requested close together. Only the newest capture
  // may publish cues; otherwise completed fetches can replace each other's
  // timeline in content.
  let sourceRevision = 0;
  let selectedCaptionTrackId = "auto";
  let availableCaptionTracks: CaptionTrackInfo[] = [];
  let captionTrackSources = new Map<string, string>();
  let captionTrackSourceKeys = new Map<string, string>();
  let captionTrackFingerprint = "";
  let catalogPreferredCaptionTrackId = "";
  let preferredCaptionTrackId = "";
  let latestOriginalUrl = "";
  let sessionDonorUrl = "";
  let liveStreamNotified = false;
  let videoMetadataFingerprint = "";

  let currentVideoId = videoIdFromLocation();

  // pending config from content (set once popup config arrives)
  let cfg = false;
  let nocuesTimer: ReturnType<typeof setTimeout> | null = null; // fires if no timedtext URL shows up
  let producedForUrl = ""; // dedupe: last sourceUrl we produced cues for
  let cueFetchInFlightUrl = "";
  let quarantinedSourceUrl = "";
  let playerResponseTimer: ReturnType<typeof setTimeout> | null = null;
  let awaitingPlayerResponseUrl = "";
  let capturedPlayerCues: CueItem[] | null = null;
  let capturedPlayerCuesUrl = "";
  let lastPublishedUrl = "";
  let lastPublishedNonce = 0;
  let freshSourceRequestedForUrl = "";
  let pendingFreshSourceRequest = false;
  // Correlation token echoed back to content so it can drop any
  // 'cues'/'nocues' that does not correspond to its latest sendConfig().
  let reqNonce = 0;

  // ---- helpers -------------------------------------------------------------
  function videoIdFromLocation(): string {
    return videoIdFromUrl(location.href);
  }

  function normKey(url: string): string {
    return trackCatalog.sourceKey(url) || url;
  }

  // ---- bridge to content ---------------------------------------------------
  function post(type: string, extra?: Record<string, unknown>): void {
    try {
      window.postMessage(Object.assign(
        { source: "ytds-inject", type, videoId: currentVideoId, nonce: reqNonce },
        extra || {}
      ), location.origin);
    } catch (_e) { /* never throw */ }
  }

  function postDiagnostic(event: string, data?: Record<string, unknown>): void {
    post("diagnostic", {
      event: String(event || "event"),
      data: data && typeof data === "object" ? data : {}
    });
  }

  function clearNocuesTimer(): void {
    if (nocuesTimer) { clearTimeout(nocuesTimer); nocuesTimer = null; }
  }

  function clearPlayerResponseTimer(): void {
    if (playerResponseTimer) { clearTimeout(playerResponseTimer); playerResponseTimer = null; }
  }

  function captionTrackIdForUrl(url: string): string {
    return trackCatalog.trackIdForUrl(url, availableCaptionTracks, captionTrackSourceKeys);
  }

  function sourceTrackIdForUrl(url: string): string {
    return captionTrackIdForUrl(sourceTrackUrl(url));
  }

  function sourceIdentityMatches(url: string): boolean {
    if (sourceUrl && (sourceTrackUrl(url) === sourceUrl || normKey(url) === sourceKey)) return true;
    const incomingTrackId = sourceTrackIdForUrl(url);
    if (sourceTrackId && incomingTrackId) return sourceTrackId === incomingTrackId;
    return false;
  }

  function publishCaptionTracks(reason?: string): void {
    post("caption-tracks", {
      tracks: availableCaptionTracks.map((track) => ({ ...track })),
      selectedTrackId: selectedCaptionTrackId,
      preferredTrackId: preferredCaptionTrackId,
      selectedTranslationTrackId: translationCtrl.getSelectedTrackId(),
      catalogReason: String(reason || "changed").slice(0, 40)
    });
  }

  function publishVideoMetadata(force?: boolean): void {
    try {
      const meta = videoMetadata.scanVideoMetadata(currentVideoId);
      if (!meta) return;
      const fp = videoMetadata.videoMetadataFingerprint(meta);
      if (cfg && !force && fp === videoMetadataFingerprint) return;
      if (cfg) videoMetadataFingerprint = fp;
      post("video-metadata", { metadata: meta });
    } catch (_e) { /* never throw */ }
  }

  function postCaptionTracks(force?: boolean, skipSourceSelection?: boolean): boolean {
    publishVideoMetadata(force);
    let catalog = null;
    try { catalog = trackCatalog.scan(currentVideoId); } catch (_e) {
      return availableCaptionTracks.length > 0;
    }
    if (!catalog || !Array.isArray(catalog.tracks) || !catalog.tracks.length) {
      return availableCaptionTracks.length > 0;
    }
    const reconciled = playerSession.reconcileCaptionCatalog(catalog, {
      force,
      availableCaptionTracks,
      catalogPreferredCaptionTrackId,
      preferredCaptionTrackId,
      captionTrackSources,
      captionTrackSourceKeys,
      captionTrackFingerprint,
      selectedCaptionTrackId,
      selectedTranslationTrackId: translationCtrl.getSelectedTrackId(),
      sourceUrl,
      sourceTrackId,
      pendingTranslationTrackId: translationCtrl.getPendingTrackId()
    }, { hasSessionParams, vidOfUrl, normKey });
    if (reconciled.changed) {
      availableCaptionTracks = reconciled.availableCaptionTracks;
      catalogPreferredCaptionTrackId = reconciled.catalogPreferredCaptionTrackId;
      preferredCaptionTrackId = reconciled.preferredCaptionTrackId;
      captionTrackSources = reconciled.captionTrackSources;
      captionTrackSourceKeys = reconciled.captionTrackSourceKeys;
      captionTrackFingerprint = reconciled.captionTrackFingerprint;
      selectedCaptionTrackId = reconciled.selectedCaptionTrackId;
      translationCtrl.setSelectedTrackId(reconciled.selectedTranslationTrackId);
      sourceTrackId = reconciled.sourceTrackId;
      translationCtrl.setPendingTrackId(reconciled.pendingTranslationTrackId);
      publishCaptionTracks(force ? "config" : "changed");
    }
    if (skipSourceSelection || selectedCaptionTrackId === "auto") {
      return availableCaptionTracks.length > 0;
    }
    const selectedSource = captionTrackSources.get(selectedCaptionTrackId) || "";
    if (selectedSource && (sourceTrackId !== selectedCaptionTrackId || sourceVid !== currentVideoId || pendingFreshSourceRequest)) {
      const selectedTrack = availableCaptionTracks.find((track) => track.id === selectedCaptionTrackId);
      const playerRequested = true;
      const freshSourceRetry = pendingFreshSourceRequest;
      if (freshSourceRetry) pendingFreshSourceRequest = false;
      if (!freshSourceRetry) resetSelectedSource();
      selectSourceCandidate(selectedSource, playerRequested, {
        transport: "player-track", method: ""
      }, selectedCaptionTrackId);
      requestPlayerTrackOrFallback(selectedTrack);
    }
    return availableCaptionTracks.length > 0;
  }

  function rememberObservedCaptionTrack(url: string): boolean {
    let merged = null;
    try {
      merged = trackCatalog.mergeObserved(
        url, currentVideoId, availableCaptionTracks,
        captionTrackSources, captionTrackSourceKeys
      );
    } catch (_e) { return false; }
    if (!merged) return false;
    availableCaptionTracks = merged.tracks;
    captionTrackSources = merged.sources;
    captionTrackSourceKeys = merged.sourceKeys;
    if (merged.changed && selectedCaptionTrackId === "auto" &&
        !catalogPreferredCaptionTrackId) {
      preferredCaptionTrackId = availableCaptionTracks[availableCaptionTracks.length - 1].id;
    } else if (!preferredCaptionTrackId && availableCaptionTracks.length === 1) {
      preferredCaptionTrackId = availableCaptionTracks[0].id;
    }
    if (merged.changed) publishCaptionTracks();
    return true;
  }

  function requestPlayerTrackOrFallback(track: CaptionTrackInfo | undefined): boolean {
    if (trackCatalog.requestPlayerTrack(track)) return true;
    awaitingPlayerResponseUrl = "";
    clearPlayerResponseTimer();
    void produceCues(true);
    return false;
  }

  function selectedIncomingTrack(url: string) {
    return playerSession.selectIncomingTrackCandidate(url, {
      selectedCaptionTrackId,
      preferredCaptionTrackId,
      availableCaptionTracks,
      captionTrackSources
    }, { sourceTrackUrl, captionTrackIdForUrl, hasTlang });
  }

  function activeCaptionTrackId(url: string): string {
    return selectedCaptionTrackId === "auto"
      ? captionTrackIdForUrl(url) || preferredCaptionTrackId || "auto" : selectedCaptionTrackId;
  }

  function resetSelectedSource(): void {
    sourceUrl = "";
    sourceVid = "";
    sourceKey = "";
    sourceTrackId = "";
    sourceRevision++;
    producedForUrl = "";
    cueFetchInFlightUrl = "";
    quarantinedSourceUrl = "";
    awaitingPlayerResponseUrl = "";
    capturedPlayerCues = null;
    capturedPlayerCuesUrl = "";
    lastPublishedUrl = "";
    lastPublishedNonce = 0;
    freshSourceRequestedForUrl = "";
    pendingFreshSourceRequest = false;
    clearNocuesTimer();
    clearPlayerResponseTimer();
  }

  function sourceStillCurrent(url: string, revision: number): boolean {
    return sourceVid === currentVideoId &&
      revision === sourceRevision && sourceIdentityMatches(url);
  }

  const translationCtrl = translationTrack.createController({
    trackTransport,
    normKey,
    post,
    postDiagnostic,
    markInternal: rememberInternalTimedtext,
    getCurrentVideoId: () => currentVideoId,
    getAvailableTracks: () => availableCaptionTracks,
    getSelectedCaptionTrackId: () => selectedCaptionTrackId,
    getPreferredCaptionTrackId: () => preferredCaptionTrackId,
    getTrackSource: (id) => captionTrackSources.get(id) || "",
    recordTrackSource: (id, url) => {
      captionTrackSources.set(id, url);
      captionTrackSourceKeys.set(normKey(url), id);
    },
    getDonorUrl: () => (sessionDonorUrl && vidOfUrl(sessionDonorUrl) === currentVideoId ? sessionDonorUrl : ""),
    requestPlayerTrack: (track) => trackCatalog.requestPlayerTrack(track)
  });

  function publishCues(cues: CueItem[], url: string, revision: number, origin: string): void {
    if (!Array.isArray(cues) || !cues.length || !sourceStillCurrent(url, revision)) return;
    const candidateUrl = sourceTrackUrl(url);
    const activeTrackId = activeCaptionTrackId(candidateUrl);
    capturedPlayerCues = cues;
    capturedPlayerCuesUrl = candidateUrl;
    producedForUrl = candidateUrl;
    quarantinedSourceUrl = "";
    if (!cfg) return;
    const publishNonce = reqNonce;
    if (lastPublishedUrl === candidateUrl && lastPublishedNonce === publishNonce) return;
    lastPublishedUrl = candidateUrl;
    lastPublishedNonce = publishNonce;
    postDiagnostic("cue-fetch-success", {
      cueCount: cues.length,
      fetchNonce: publishNonce,
      sourceRevision: revision,
      trackKind: trackKindOf(candidateUrl),
      sourceLang: sourceLanguageOf(candidateUrl),
      captionTrackId: activeTrackId,
      responseOrigin: String(origin || "refetch")
    });
    post("cues", {
      cues,
      trackKind: trackKindOf(candidateUrl),
      sourceLang: sourceLanguageOf(candidateUrl),
      captionTrackId: activeTrackId,
      nonce: publishNonce
    });
  }

  function rejectCurrentSource(
    url: string,
    revision: number,
    reason: string,
    detail: string,
    requestFreshSource?: boolean
  ): void {
    if (!sourceStillCurrent(url, revision)) return;
    const candidateUrl = sourceTrackUrl(url);
    quarantinedSourceUrl = candidateUrl;
    producedForUrl = "";
    capturedPlayerCues = null;
    capturedPlayerCuesUrl = "";
    lastPublishedUrl = "";
    lastPublishedNonce = 0;
    const shouldRequestFreshSource = !!requestFreshSource &&
      freshSourceRequestedForUrl !== candidateUrl;
    if (shouldRequestFreshSource) {
      freshSourceRequestedForUrl = candidateUrl;
      pendingFreshSourceRequest = true;
    }
    if (!cfg) return;
    const notifyFreshSource = pendingFreshSourceRequest &&
      freshSourceRequestedForUrl === candidateUrl;
    if (notifyFreshSource) pendingFreshSourceRequest = selectedCaptionTrackId !== "auto";
    post("nocues", {
      reason: String(reason || "fetch-error"),
      detail: String(detail || "").slice(0, 240),
      sourceLang: sourceLanguageOf(candidateUrl),
      captionTrackId: selectedCaptionTrackId,
      requestFreshSource: notifyFreshSource
    });
  }

  function consumePlayerTimedtext(
    url: string,
    text: string,
    revision: number,
    responseMeta?: NetworkHookResponseMeta
  ): void {
    if (translationCtrl.consumePlayerResponse(url, text, responseMeta as unknown as Record<string, unknown>)) return;
    if (!sourceStillCurrent(url, revision)) return;
    awaitingPlayerResponseUrl = "";
    clearPlayerResponseTimer();
    const body = typeof text === "string" ? text : "";
    const meta = responseMeta && typeof responseMeta === "object"
      ? responseMeta : ({} as Partial<NetworkHookResponseMeta>);
    const status = typeof meta.status === "number" && Number.isFinite(meta.status) ? meta.status : 0;
    postDiagnostic("player-timedtext-response", {
      sourceRevision: revision,
      transport: String(meta.transport || "unknown"),
      method: String(meta.method || "GET").slice(0, 12),
      status,
      contentType: String(meta.contentType || "").slice(0, 120),
      responseChars: body.length,
      elapsedMs: Math.max(0, Math.round(Number(meta.elapsedMs) || 0)),
      captionTrackId: selectedCaptionTrackId
    });
    // Status 0 is an aborted/incomplete player request, not an empty track.
    if (status <= 0) {
      postDiagnostic("cue-fetch-error", {
        fetchNonce: reqNonce,
        sourceRevision: revision,
        detail: "player timedtext transport incomplete",
        responseOrigin: "player",
        transient: true
      });
      if (capturedPlayerCuesUrl !== sourceTrackUrl(url)) awaitPlayerResponse(url, revision);
      return;
    }
    if (status < 200 || status >= 300) {
      const detail = `player timedtext http ${status}`;
      postDiagnostic("cue-fetch-error", {
        fetchNonce: reqNonce,
        sourceRevision: revision,
        detail,
        responseOrigin: "player"
      });
      rejectCurrentSource(url, revision, "fetch-error", detail, true);
      return;
    }
    if (!body) {
      postDiagnostic("cue-fetch-error", {
        fetchNonce: reqNonce,
        sourceRevision: revision,
        detail: "player timedtext empty body",
        responseOrigin: "player"
      });
      rejectCurrentSource(
        url, revision, "fetch-error", "player timedtext empty body", true
      );
      return;
    }
    const cues = trackTransport.parseCaptionResponse(body);
    if (cues.length) {
      publishCues(cues, url, revision, "player");
      return;
    }
    // A valid caption response with no text is authoritative. Repeating it
    // with the same proof token cannot create cues.
    postDiagnostic("cue-fetch-empty", {
      fetchNonce: reqNonce,
      sourceRevision: revision,
      responseOrigin: "player"
    });
    rejectCurrentSource(url, revision, "empty-track", "player timedtext contained no cues");
  }

  function playerResponseUnavailable(url: string, revision: number, transientAbort?: boolean): void {
    if (translationCtrl.handleUnavailable(url)) return;
    if (!sourceStillCurrent(url, revision)) return;
    if (transientAbort) {
      awaitPlayerResponse(url, revision);
      return;
    }
    awaitingPlayerResponseUrl = "";
    clearPlayerResponseTimer();
    void produceCues(true);
  }

  function awaitPlayerResponse(url: string, revision: number): void {
    awaitingPlayerResponseUrl = url;
    clearPlayerResponseTimer();
    playerResponseTimer = setTimeout(() => {
      playerResponseTimer = null;
      if (awaitingPlayerResponseUrl !== url || !sourceStillCurrent(url, revision)) return;
      awaitingPlayerResponseUrl = "";
      void produceCues(true);
    }, 2500);
  }

  // A player request can start before content sends its first config. Keep
  // that request authoritative across the config boundary, but only start the
  // timeout once config exists and we can report a failed source.
  function trackPendingPlayerResponse(url: string, revision: number): void {
    awaitingPlayerResponseUrl = url;
    clearPlayerResponseTimer();
    if (cfg) awaitPlayerResponse(url, revision);
  }

  // Produce cues from the configured caption track.
  async function produceCues(force: boolean): Promise<void> {
    if (!cfg || !sourceUrl) return;
    // The captured source URL must belong to the CURRENT video. Without this,
    // a config round-trip on SPA nav could refetch the previous video's URL and
    // post it stamped with the new videoId.
    if (sourceVid !== currentVideoId) return;
    if (!force && producedForUrl && sourceIdentityMatches(producedForUrl)) return;
    if (quarantinedSourceUrl && quarantinedSourceUrl === sourceUrl) return;
    if (awaitingPlayerResponseUrl === sourceUrl) return;
    if (awaitingPlayerResponseUrl && sourceIdentityMatches(awaitingPlayerResponseUrl)) return;
    if (cueFetchInFlightUrl && sourceIdentityMatches(cueFetchInFlightUrl)) return;
    producedForUrl = sourceUrl;
    cueFetchInFlightUrl = sourceUrl;
    clearNocuesTimer();
    const vid = currentVideoId;
    const mySourceUrl = sourceUrl;
    const mySourceRevision = sourceRevision;
    // Record the config nonce at fetch start for start/error diagnostics.
    // publishCues stamps the live reqNonce (with URL+nonce deduplication) so
    // an in-flight refetch still satisfies a replayed config for the same track.
    const myNonce = reqNonce;
    const kind = trackKindOf(mySourceUrl);
    const sourceLang = sourceLanguageOf(mySourceUrl);
    postDiagnostic("cue-fetch-start", {
      force: !!force,
      fetchNonce: myNonce,
      sourceRevision: mySourceRevision,
      trackKind: kind,
      sourceLang,
      captionTrackId: selectedCaptionTrackId,
      hasSessionDonor: !!sessionDonorUrl && vidOfUrl(sessionDonorUrl) === currentVideoId
    });
    try {
      const donor = sessionDonorUrl && vidOfUrl(sessionDonorUrl) === currentVideoId
        ? sessionDonorUrl : "";
      const result = await trackTransport.fetchCaptionCues(
        mySourceUrl, donor, rememberInternalTimedtext
      );
      // ignore if we navigated away mid-fetch (or the source no longer matches)
      if (vid !== currentVideoId || !sourceStillCurrent(mySourceUrl, mySourceRevision)) return;
      publishCues(result.cues, mySourceUrl, mySourceRevision,
        result.usedSession ? "refetch-session" : "refetch");
    } catch (err: unknown) {
      // Could not fetch/parse. Ask content to rotate the player's
      // proof-bearing source immediately, but only for the same video/request.
      if (vid !== currentVideoId || !sourceStillCurrent(mySourceUrl, mySourceRevision)) return;
      producedForUrl = "";
      const errMsg = err && typeof err === "object" && "message" in err
        ? String((err as { message?: unknown }).message || "cue fetch failed")
        : String(err || "cue fetch failed");
      const detail = errMsg.replace(/https?:\/\/\S+/gi, "[url]").slice(0, 240);
      postDiagnostic("cue-fetch-error", {
        fetchNonce: myNonce,
        sourceRevision: mySourceRevision,
        detail
      });
      rejectCurrentSource(mySourceUrl, mySourceRevision, "fetch-error", detail, true);
    } finally {
      if (cueFetchInFlightUrl === mySourceUrl) cueFetchInFlightUrl = "";
    }
  }

  // Called whenever we capture a fresh source URL.
  function onSourceCaptured(expectPlayerResponse: boolean): void {
    if (expectPlayerResponse) {
      trackPendingPlayerResponse(sourceUrl, sourceRevision);
      return;
    }
    if (!cfg) return; // wait for config before fetching
    void produceCues(false);
  }

  function selectSourceCandidate(
    candidate: string,
    expectPlayerResponse: boolean,
    captureMeta: { transport?: string; method?: string } | null | undefined,
    trackId?: string
  ): void {
    if (!candidate) return;
    const key = normKey(candidate);
    const nextTrackId = normalizeCaptionTrackSelection(trackId || captionTrackIdForUrl(candidate) ||
      (selectedCaptionTrackId !== "auto" ? selectedCaptionTrackId : ""));
    const identityChanged = sourceTrackId && nextTrackId
      ? sourceTrackId !== nextTrackId : key !== sourceKey;
    const exactChanged = candidate !== sourceUrl;
    sourceUrl = candidate;
    sourceVid = vidOfUrl(candidate);
    sourceKey = key;
    sourceTrackId = nextTrackId;
    if (exactChanged) {
      quarantinedSourceUrl = "";
      if (identityChanged) {
        producedForUrl = "";
        capturedPlayerCues = null;
        capturedPlayerCuesUrl = "";
        lastPublishedUrl = "";
        lastPublishedNonce = 0;
        freshSourceRequestedForUrl = "";
        pendingFreshSourceRequest = false;
      }
    }
    if (identityChanged) {
      sourceRevision++;
      postDiagnostic("timedtext-captured", {
        sourceRevision,
        sourceVideoMatches: sourceVid === currentVideoId,
        trackKind: trackKindOf(candidate),
        sourceLang: sourceLanguageOf(candidate),
        captionTrackId: selectedCaptionTrackId,
        sourceTrackId,
        transport: String((captureMeta && captureMeta.transport) || "observer"),
        method: String((captureMeta && captureMeta.method) || "GET").slice(0, 12)
      });
      onSourceCaptured(!!expectPlayerResponse);
    } else if (expectPlayerResponse) {
      trackPendingPlayerResponse(sourceUrl, sourceRevision);
    } else if (exactChanged && cfg && producedForUrl === "" && !awaitingPlayerResponseUrl) {
      // Same track with a freshly rotated pot/signature after a failure.
      // Retry immediately instead of waiting for a video navigation.
      void produceCues(true);
    }
  }

  // Record a timedtext URL and select the automatic source or explicit
  // catalog entry. Return whether this is the selected player's response.
  function noteTimedtext(
    url: string,
    playerTransport: boolean,
    captureMeta: { transport: string; method: string }
  ): boolean {
    try {
      if (!isTimedtext(url) || isInternalTimedtext(url)) return false;
      // YouTube live streams emit incremental sequence chunks (sq=<n>). Report
      // live-stream-sq once per video instead of letting recovery thrash CC.
      if (playerSession.isLiveStreamTimedtextUrl(url)) {
        checkVideoChange();
        const sqVid = trackTransport.vidOfUrl(url, "");
        if (!currentVideoId || !sqVid || sqVid === currentVideoId) {
          if (!liveStreamNotified) {
            liveStreamNotified = true;
            clearNocuesTimer();
            postDiagnostic("live-stream-detected", {
              transport: String((captureMeta && captureMeta.transport) || "observer")
            });
            if (cfg) {
              post("nocues", {
                reason: "live-stream-sq",
                detail: "live stream incremental captions are not supported"
              });
            }
          }
        }
        return false;
      }
      checkVideoChange();
      const urlVid = trackTransport.vidOfUrl(url, "");
      if (currentVideoId && urlVid && urlVid !== currentVideoId) return false;
      const donor = sourceTrackUrl(url);
      if (playerTransport) {
        provenance.rememberTransport(url);
        if (donor) provenance.rememberTransport(donor);
      } else if (provenance.hasTransport(url) || provenance.hasTransport(donor) ||
          (sourceUrl && vidOfUrl(sourceUrl) === currentVideoId && hasSessionParams(sourceUrl))) {
        // Ignore late Resource Timing entries so an older URL cannot clobber a newer pot.
        return false;
      }
      const donorUpdated = !!(donor && vidOfUrl(donor) === currentVideoId &&
        hasSessionParams(donor) && donor !== sessionDonorUrl);
      if (donorUpdated) {
        sessionDonorUrl = donor;
        if (sourceUrl && !hasSessionParams(sourceUrl) && quarantinedSourceUrl === sourceUrl) {
          quarantinedSourceUrl = "";
          if (cfg && producedForUrl === "" && !awaitingPlayerResponseUrl) void produceCues(true);
        }
      }
      postCaptionTracks(false, true);
      rememberObservedCaptionTrack(url);
      const incoming = selectedIncomingTrack(url);
      const translationTrackId = captionTrackIdForUrl(incoming.originalUrl);
      const transObserved = translationCtrl.observeIncoming(
        translationTrackId, incoming.originalUrl, !!playerTransport
      );
      if (transObserved.matched) return transObserved.watches;
      if (!incoming.originalUrl ||
          (selectedCaptionTrackId !== "auto" && incoming.matchedId !== selectedCaptionTrackId)) {
        return false;
      }
      if (selectedCaptionTrackId === "auto") {
        latestOriginalUrl = incoming.candidate || incoming.originalUrl;
      }
      if (incoming.matchedId) {
        captionTrackSources.set(incoming.matchedId, incoming.originalUrl);
        captionTrackSourceKeys.set(normKey(incoming.originalUrl), incoming.matchedId);
      }
      const watches = !!playerTransport && incoming.watches;
      selectSourceCandidate(incoming.candidate, watches, captureMeta, incoming.trackId);
      return watches;
    } catch (_e) { return false; }
  }

  // ---- video-change reset --------------------------------------------------
  // Returns true if a change was detected and state was reset.
  function checkVideoChange(): boolean {
    try {
      const v = videoIdFromLocation();
      if (v !== currentVideoId) {
        currentVideoId = v;
        latestOriginalUrl = "";
        sessionDonorUrl = "";
        selectedCaptionTrackId = "auto";
        translationCtrl.resetForVideo();
        liveStreamNotified = false;
        provenance.clearTransport();
        preferredCaptionTrackId = "";
        catalogPreferredCaptionTrackId = "";
        availableCaptionTracks = [];
        captionTrackSources = new Map();
        captionTrackSourceKeys = new Map();
        captionTrackFingerprint = "";
        videoMetadataFingerprint = "";
        resetSelectedSource();
        postCaptionTracks(true);
        return true;
      }
    } catch (_e) { /* never throw */ }
    return false;
  }

  // Track-catalog polling only matters while captions can be seen. Hidden
  // tabs pause it; content's navigation config message still resets state.
  playerSession.createVideoPollController({
    checkVideoChange,
    getCurrentVideoId: () => currentVideoId,
    onCatalogNeeded: (force) => postCaptionTracks(force)
  }).start();

  // ---- nocues watchdog -----------------------------------------------------
  function armNocuesTimer(): void {
    clearNocuesTimer();
    const vid = currentVideoId;
    const nonceAtArm = reqNonce;
    nocuesTimer = setTimeout(() => {
      nocuesTimer = null;
      if (vid !== currentVideoId) return;
      if (nonceAtArm !== reqNonce) return;
      if (!sourceUrl) {
        postDiagnostic("timedtext-watchdog-expired", { waitMs: 6000 });
        post("nocues", { reason: "timedtext-not-seen" });
      }
    }, 6000);
  }

  // ---- receive config from content -----------------------------------------
  window.addEventListener("message", (evt: MessageEvent) => {
    try {
      if (evt.source !== window) return;
      if (evt.origin !== location.origin) return;
      const d = evt.data as Record<string, unknown> | null;
      if (!d || d.source !== "ytds-content") return;
      if (d.type === "caption-tracks-request") {
        checkVideoChange();
        if (String(d.videoId || "") === currentVideoId &&
            typeof d.nonce === "number" && Number.isInteger(d.nonce) && d.nonce >= 0 && d.nonce === reqNonce) {
          postCaptionTracks(d.force === true, true);
        }
      } else if (d.type === "config") {
        if (typeof d.nonce !== "number" || !Number.isInteger(d.nonce) || d.nonce <= 0) return;
        // Treat the config message as the authoritative nav signal: reset any
        // stale capture synchronously if the location video changed, rather
        // than waiting up to 500ms for the poll. This closes the cross-video
        // contamination window — produceCues will only run for a sourceUrl
        // captured for the now-current video.
        checkVideoChange();
        const nextTrackId = normalizeCaptionTrackSelection(d.captionTrackId);
        const nextTranslationTrackId = translationTrack.normalizeSelection(d.translationTrackId);
        if (!nextTrackId || !nextTranslationTrackId) return;
        const selectionChanged = selectedCaptionTrackId !== nextTrackId;
        const translationSelectionChanged = translationCtrl.getSelectedTrackId() !== nextTranslationTrackId;
        selectedCaptionTrackId = nextTrackId;
        translationCtrl.setSelectedTrackId(nextTranslationTrackId);
        cfg = true;
        // Adopt the content-supplied nonce so our posts correlate to THIS
        // sendConfig(); content drops any reply with an older nonce.
        reqNonce = d.nonce;
        postDiagnostic("bridge-config-received", {
          hasCapturedSource: !!sourceUrl,
          sourceVideoMatches: !!sourceUrl && sourceVid === currentVideoId,
          captionTrackId: selectedCaptionTrackId,
          translationTrackId: translationCtrl.getSelectedTrackId()
        });
        postCaptionTracks(true, true);
        const actualSelectionChanged = selectionChanged || selectedCaptionTrackId !== nextTrackId;
        const actualTranslationChanged = translationSelectionChanged ||
          translationCtrl.getSelectedTrackId() !== nextTranslationTrackId;
        if (actualTranslationChanged || translationCtrl.needsRetry()) translationCtrl.fetchCues();
        if (actualSelectionChanged) {
          resetSelectedSource();
          const candidate = selectedCaptionTrackId === "auto"
            ? (captionTrackSources.get(preferredCaptionTrackId) || latestOriginalUrl)
            : captionTrackSources.get(selectedCaptionTrackId) || "";
          if (candidate) {
            const selectedTrack = availableCaptionTracks.find((track) => track.id === selectedCaptionTrackId);
            const playerRequested = selectedCaptionTrackId !== "auto";
            selectSourceCandidate(candidate, playerRequested,
              { transport: playerRequested ? "player-track" : "config", method: "" },
              selectedCaptionTrackId === "auto"
                ? (captionTrackIdForUrl(candidate) || preferredCaptionTrackId)
                : selectedCaptionTrackId);
            if (playerRequested) requestPlayerTrackOrFallback(selectedTrack);
          } else {
            armNocuesTimer();
          }
          return;
        }
        if (liveStreamNotified) {
          clearNocuesTimer();
          post("nocues", {
            reason: "live-stream-sq",
            detail: "live stream incremental captions are not supported"
          });
          return;
        }
        if (capturedPlayerCues && sourceIdentityMatches(capturedPlayerCuesUrl)) {
          publishCues(capturedPlayerCues, sourceUrl, sourceRevision, "player-cache");
        } else if (awaitingPlayerResponseUrl && sourceIdentityMatches(awaitingPlayerResponseUrl)) {
          // The player's response is still authoritative; arm the timeout now
          // if the request was observed before this config message arrived.
          awaitPlayerResponse(sourceUrl, sourceRevision);
        } else if (sourceUrl && quarantinedSourceUrl === sourceUrl) {
          if (pendingFreshSourceRequest) {
            rejectCurrentSource(
              sourceUrl, sourceRevision, "fetch-error",
              "player timedtext source unavailable", false
            );
          }
        } else if (sourceUrl && sourceVid === currentVideoId) {
          void produceCues(true); // already captured for this video
        } else {
          armNocuesTimer(); // wait for player's timedtext fetch
        }
      }
    } catch (_e) { /* never throw */ }
  }, false);

  // ---- install player network hooks ----------------------------------------
  networkHooks.install({
    isTimedtext,
    isInternalTimedtext,
    noteTimedtext,
    getSourceRevision: () => sourceRevision,
    consumePlayerTimedtext,
    playerResponseUnavailable
  });
})();
