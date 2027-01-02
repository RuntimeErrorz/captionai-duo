// inject/index.ts — MAIN world, document_start.
// Hooks XMLHttpRequest + fetch to capture the YouTube player's OWN
// /api/timedtext request URL (which carries a valid "pot"), then reuses that
// proof-bearing URL to fetch the selected json3 cue track.
//
// NEVER throw into the page: every hook body is wrapped in try/catch.

import { videoIdFromUrl } from "../shared/youtube-url.ts";
import * as trackCatalog from "./caption-tracks.ts";
import type { CaptionTrackInfo } from "./caption-tracks.ts";
import * as trackTransport from "./track-transport.ts";
import * as translationTrack from "./translation-track.ts";
import * as networkHooks from "./network-hooks.ts";
import * as playerSession from "./player-session.ts";
import * as sourceTrack from "./source-track.ts";
import * as videoMetadata from "./video-metadata.ts";

interface InjectGuardWindow extends Window {
  __ytdsInjected?: boolean;
}

(() => {
  const win = window as InjectGuardWindow;
  if (win.__ytdsInjected) return;
  try {
    Object.defineProperty(win, "__ytdsInjected", {
      value: true, writable: false, enumerable: false, configurable: false
    });
  } catch (_e) { win.__ytdsInjected = true; }

  const {
    hasTlang,
    sourceTrackUrl,
    normalizeCaptionTrackSelection,
    isTimedtext,
    hasSessionParams
  } = trackTransport;
  const vidOfUrl = (url: string) => trackTransport.vidOfUrl(url, videoIdFromLocation());
  const provenance = trackTransport.createTimedtextProvenance(20000);
  const rememberInternalTimedtext = provenance.rememberInternal;
  const isInternalTimedtext = provenance.isInternal;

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
  let liveStreamReason = "";
  let videoMetadataFingerprint = "";
  let currentVideoId = videoIdFromLocation();

  let cfg = false;
  let nocuesTimer: ReturnType<typeof setTimeout> | null = null;
  let reqNonce = 0;
  let bridgePort: MessagePort | null = null;

  function videoIdFromLocation(): string {
    return videoIdFromUrl(location.href);
  }

  function normKey(url: string): string {
    return trackCatalog.sourceKey(url) || url;
  }

  function post(type: string, extra?: Record<string, unknown>): void {
    const payload = Object.assign(
      { source: "ytds-inject", type, videoId: currentVideoId, nonce: reqNonce },
      extra || {}
    );
    if (bridgePort) {
      try {
        bridgePort.postMessage(payload);
        return;
      } catch (_e) {
        try { bridgePort.close(); } catch (_c) { /* ignore */ }
        bridgePort = null;
      }
    }
    try {
      window.postMessage(payload, location.origin);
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

  function captionTrackIdForUrl(url: string): string {
    return trackCatalog.trackIdForUrl(url, availableCaptionTracks, captionTrackSourceKeys);
  }

  function activeCaptionTrackId(url: string): string {
    return selectedCaptionTrackId === "auto"
      ? captionTrackIdForUrl(url) || preferredCaptionTrackId || "auto" : selectedCaptionTrackId;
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

  const sourceCtrl = sourceTrack.createSourceTrackController({
    trackTransport,
    normKey,
    vidOfUrl,
    captionTrackIdForUrl,
    activeCaptionTrackId,
    rememberInternalTimedtext,
    getCurrentVideoId: () => currentVideoId,
    getSelectedCaptionTrackId: () => selectedCaptionTrackId,
    getSessionDonorUrl: () => sessionDonorUrl,
    isConfigured: () => cfg,
    getReqNonce: () => reqNonce,
    clearNocuesTimer,
    post,
    postDiagnostic,
    consumeTranslationResponse: (url, text, meta) => translationCtrl.consumePlayerResponse(url, text, meta),
    handleTranslationUnavailable: (url) => translationCtrl.handleUnavailable(url)
  });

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

  function requestPlayerTrackOrFallback(track: CaptionTrackInfo | undefined): boolean {
    if (trackCatalog.requestPlayerTrack(track)) return true;
    sourceCtrl.clearAwaitingPlayerResponse();
    void sourceCtrl.produceCues(true);
    return false;
  }

  function notifyLiveStream(reason: string, transport: string): void {
    const normalizedReason = String(reason || "live-stream-player");
    if (!liveStreamNotified) {
      liveStreamNotified = true;
      liveStreamReason = normalizedReason;
      clearNocuesTimer();
      postDiagnostic("live-stream-detected", {
        reason: normalizedReason,
        transport: String(transport || "player-response")
      });
      post("live-stream", {
        isLive: true,
        reason: normalizedReason
      });
      if (cfg) {
        post("nocues", {
          reason: normalizedReason,
          detail: "live stream captions are not supported"
        });
      }
    }
  }

  function checkLiveStreamFromPlayer(): boolean {
    if (!currentVideoId) return false;
    if (liveStreamNotified) return true;
    try {
      const detected = playerSession.detectLiveStream(currentVideoId);
      if (detected.isLive) {
        notifyLiveStream(detected.reason || "live-stream-player", "player-response");
        return true;
      }
    } catch (_e) { /* never throw */ }
    return false;
  }

  function postCaptionTracks(force?: boolean, skipSourceSelection?: boolean): boolean {
    publishVideoMetadata(force);
    if (checkLiveStreamFromPlayer()) return false;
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
      sourceUrl: sourceCtrl.getSourceUrl(),
      sourceTrackId: sourceCtrl.getSourceTrackId(),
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
      sourceCtrl.setSourceTrackId(reconciled.sourceTrackId);
      translationCtrl.setPendingTrackId(reconciled.pendingTranslationTrackId);
      publishCaptionTracks(force ? "config" : "changed");
    }
    if (skipSourceSelection || selectedCaptionTrackId === "auto") {
      return availableCaptionTracks.length > 0;
    }
    const selectedSource = captionTrackSources.get(selectedCaptionTrackId) || "";
    if (selectedSource && (sourceCtrl.getSourceTrackId() !== selectedCaptionTrackId ||
        sourceCtrl.getSourceVid() !== currentVideoId || sourceCtrl.getPendingFreshSourceRequest())) {
      const selectedTrack = availableCaptionTracks.find((track) => track.id === selectedCaptionTrackId);
      const freshSourceRetry = sourceCtrl.getPendingFreshSourceRequest();
      if (freshSourceRetry) sourceCtrl.setPendingFreshSourceRequest(false);
      if (!freshSourceRetry) sourceCtrl.resetSelectedSource();
      sourceCtrl.selectSourceCandidate(selectedSource, true, {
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
    if (merged.changed && selectedCaptionTrackId === "auto" && !catalogPreferredCaptionTrackId) {
      preferredCaptionTrackId = availableCaptionTracks[availableCaptionTracks.length - 1].id;
    } else if (!preferredCaptionTrackId && availableCaptionTracks.length === 1) {
      preferredCaptionTrackId = availableCaptionTracks[0].id;
    }
    if (merged.changed) publishCaptionTracks();
    return true;
  }

  function selectedIncomingTrack(url: string) {
    return playerSession.selectIncomingTrackCandidate(url, {
      selectedCaptionTrackId,
      preferredCaptionTrackId,
      availableCaptionTracks,
      captionTrackSources
    }, { sourceTrackUrl, captionTrackIdForUrl, hasTlang });
  }

  function noteTimedtext(
    url: string,
    playerTransport: boolean,
    captureMeta: { transport: string; method: string }
  ): boolean {
    try {
      if (!isTimedtext(url) || isInternalTimedtext(url)) return false;
      if (playerSession.isLiveStreamTimedtextUrl(url)) {
        checkVideoChange();
        const sqVid = trackTransport.vidOfUrl(url, "");
        if (!currentVideoId || !sqVid || sqVid === currentVideoId) {
          notifyLiveStream("live-stream-sq", String((captureMeta && captureMeta.transport) || "observer"));
        }
        return false;
      }
      checkVideoChange();
      const urlVid = trackTransport.vidOfUrl(url, "");
      if (currentVideoId && urlVid && urlVid !== currentVideoId) return false;
      const donor = sourceTrackUrl(url);
      const currentSourceUrl = sourceCtrl.getSourceUrl();
      if (playerTransport) {
        provenance.rememberTransport(url);
        if (donor) provenance.rememberTransport(donor);
      } else if (provenance.hasTransport(url) || provenance.hasTransport(donor) ||
          (currentSourceUrl && vidOfUrl(currentSourceUrl) === currentVideoId && hasSessionParams(currentSourceUrl))) {
        return false;
      }
      const donorUpdated = !!(donor && vidOfUrl(donor) === currentVideoId &&
        hasSessionParams(donor) && donor !== sessionDonorUrl);
      if (donorUpdated) {
        sessionDonorUrl = donor;
        sourceCtrl.retryQuarantinedWithDonor();
      }
      postCaptionTracks(false, true);
      rememberObservedCaptionTrack(url);
      const incoming = selectedIncomingTrack(url);
      const translationTrackId = captionTrackIdForUrl(incoming.originalUrl);
      const transObserved = translationCtrl.observeIncoming(
        translationTrackId, incoming.originalUrl, !!playerTransport && !hasTlang(url)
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
      sourceCtrl.selectSourceCandidate(incoming.candidate, watches, captureMeta, incoming.trackId);
      return watches;
    } catch (_e) { return false; }
  }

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
        liveStreamReason = "";
        provenance.clearTransport();
        preferredCaptionTrackId = "";
        catalogPreferredCaptionTrackId = "";
        availableCaptionTracks = [];
        captionTrackSources = new Map();
        captionTrackSourceKeys = new Map();
        captionTrackFingerprint = "";
        videoMetadataFingerprint = "";
        sourceCtrl.resetSelectedSource();
        postCaptionTracks(true);
        return true;
      }
    } catch (_e) { /* never throw */ }
    return false;
  }

  playerSession.createVideoPollController({
    checkVideoChange,
    getCurrentVideoId: () => currentVideoId,
    onCatalogNeeded: (force) => postCaptionTracks(force)
  }).start();

  function armNocuesTimer(): void {
    clearNocuesTimer();
    const vid = currentVideoId;
    const nonceAtArm = reqNonce;
    nocuesTimer = setTimeout(() => {
      nocuesTimer = null;
      if (vid !== currentVideoId) return;
      if (nonceAtArm !== reqNonce) return;
      if (!sourceCtrl.getSourceUrl()) {
        postDiagnostic("timedtext-watchdog-expired", { waitMs: 6000 });
        post("nocues", { reason: "timedtext-not-seen" });
      }
    }, 6000);
  }

  function handleContentMessage(raw: unknown): void {
    const d = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
    if (!d || d.source !== "ytds-content") return;
    if (d.type === "caption-tracks-request") {
      checkVideoChange();
      if (String(d.videoId || "") === currentVideoId &&
          typeof d.nonce === "number" && Number.isInteger(d.nonce) && d.nonce >= 0 && d.nonce === reqNonce) {
        const alreadyNotifiedLive = liveStreamNotified;
        if (checkLiveStreamFromPlayer()) {
          if (alreadyNotifiedLive) {
            post("live-stream", { isLive: true, reason: liveStreamReason || "live-stream-player" });
          }
          return;
        }
        postCaptionTracks(d.force === true, true);
      }
      return;
    }
    if (d.type !== "config") return;
    if (typeof d.nonce !== "number" || !Number.isInteger(d.nonce) || d.nonce <= 0 || d.nonce > 0xFFFFFFFF) return;
    checkVideoChange();
    if (typeof d.videoId === "string" && d.videoId && currentVideoId && d.videoId !== currentVideoId) return;
    const nextTrackId = normalizeCaptionTrackSelection(d.captionTrackId);
    const nextTranslationTrackId = translationTrack.normalizeSelection(d.translationTrackId);
    if (!nextTrackId || !nextTranslationTrackId) return;
    const selectionChanged = selectedCaptionTrackId !== nextTrackId;
    const translationSelectionChanged = translationCtrl.getSelectedTrackId() !== nextTranslationTrackId;
    selectedCaptionTrackId = nextTrackId;
    translationCtrl.setSelectedTrackId(nextTranslationTrackId);
    cfg = true;
    reqNonce = d.nonce;
    const curSourceUrl = sourceCtrl.getSourceUrl();
    postDiagnostic("bridge-config-received", {
      hasCapturedSource: !!curSourceUrl,
      sourceVideoMatches: !!curSourceUrl && sourceCtrl.getSourceVid() === currentVideoId,
      captionTrackId: selectedCaptionTrackId,
      translationTrackId: translationCtrl.getSelectedTrackId()
    });
    const alreadyNotifiedLive = liveStreamNotified;
    postCaptionTracks(true, true);
    if (liveStreamNotified) {
      clearNocuesTimer();
      if (alreadyNotifiedLive) {
        post("live-stream", { isLive: true, reason: liveStreamReason || "live-stream-player" });
        post("nocues", {
          reason: liveStreamReason || "live-stream-player",
          detail: "live stream captions are not supported"
        });
      }
      return;
    }
    const actualSelectionChanged = selectionChanged || selectedCaptionTrackId !== nextTrackId;
    const actualTranslationChanged = translationSelectionChanged ||
      translationCtrl.getSelectedTrackId() !== nextTranslationTrackId;
    if (actualTranslationChanged || translationCtrl.needsRetry()) translationCtrl.fetchCues();
    if (actualSelectionChanged) {
      sourceCtrl.resetSelectedSource();
      const candidate = selectedCaptionTrackId === "auto"
        ? (captionTrackSources.get(preferredCaptionTrackId) || latestOriginalUrl)
        : captionTrackSources.get(selectedCaptionTrackId) || "";
      if (candidate) {
        const selectedTrack = availableCaptionTracks.find((track) => track.id === selectedCaptionTrackId);
        const playerRequested = selectedCaptionTrackId !== "auto";
        sourceCtrl.selectSourceCandidate(candidate, playerRequested,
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
    sourceCtrl.onConfigSettled(armNocuesTimer);
  }

  window.addEventListener("message", (evt: MessageEvent) => {
    try {
      if (evt.source !== window) return;
      if (evt.origin !== location.origin) return;
      const d = evt.data as Record<string, unknown> | null;
      if (!d || d.source !== "ytds-content") return;
      if (d.type === "bridge-port") {
        const incomingPort = Array.isArray(evt.ports) ? evt.ports[0] : null;
        if (incomingPort && typeof incomingPort.postMessage === "function") {
          if (bridgePort && bridgePort !== incomingPort) {
            try { bridgePort.close(); } catch (_c) { /* ignore */ }
          }
          incomingPort.onmessage = (portEvt: MessageEvent) => {
            try { handleContentMessage(portEvt && portEvt.data); } catch (_e) { /* never throw */ }
          };
          if (typeof incomingPort.start === "function") incomingPort.start();
          bridgePort = incomingPort;
          post("bridge-port-ack", {});
          checkVideoChange();
          const alreadyNotifiedLive = liveStreamNotified;
          if (checkLiveStreamFromPlayer() && alreadyNotifiedLive) {
            post("live-stream", { isLive: true, reason: liveStreamReason || "live-stream-player" });
          }
        }
        return;
      }
      handleContentMessage(d);
    } catch (_e) { /* never throw */ }
  }, false);

  networkHooks.install({
    isTimedtext,
    isInternalTimedtext,
    noteTimedtext,
    getSourceRevision: () => sourceCtrl.getSourceRevision(),
    consumePlayerTimedtext: sourceCtrl.consumePlayerTimedtext,
    playerResponseUnavailable: sourceCtrl.playerResponseUnavailable
  });
})();
