// MAIN-world source-track capture, refetch, quarantine, and publication controller.

import type { CueItem } from "../shared/types.ts";
import type { NetworkHookResponseMeta } from "./network-hooks.ts";
import type * as trackTransportNs from "./track-transport.ts";

export interface SourceTrackControllerDeps {
  trackTransport: typeof trackTransportNs;
  normKey: (url: string) => string;
  vidOfUrl: (url: string) => string;
  captionTrackIdForUrl: (url: string) => string;
  activeCaptionTrackId: (url: string) => string;
  rememberInternalTimedtext: (url: string) => void;
  getCurrentVideoId: () => string;
  getSelectedCaptionTrackId: () => string;
  getSessionDonorUrl: () => string;
  isConfigured: () => boolean;
  getReqNonce: () => number;
  clearNocuesTimer: () => void;
  post: (type: string, extra?: Record<string, unknown>) => void;
  postDiagnostic: (event: string, data?: Record<string, unknown>) => void;
  consumeTranslationResponse: (url: string, text: string, meta?: Record<string, unknown>) => boolean;
  handleTranslationUnavailable: (url: string) => boolean;
}

export function createSourceTrackController(deps: SourceTrackControllerDeps) {
  const {
    trackTransport,
    normKey,
    vidOfUrl,
    captionTrackIdForUrl,
    activeCaptionTrackId,
    rememberInternalTimedtext,
    getCurrentVideoId,
    getSelectedCaptionTrackId,
    getSessionDonorUrl,
    isConfigured,
    getReqNonce,
    clearNocuesTimer,
    post,
    postDiagnostic,
    consumeTranslationResponse,
    handleTranslationUnavailable
  } = deps;
  const {
    trackKindOf,
    sourceLanguageOf,
    sourceTrackUrl,
    normalizeCaptionTrackSelection
  } = trackTransport;

  let sourceUrl = "";
  let sourceVid = "";
  let sourceKey = "";
  let sourceTrackId = "";
  let sourceRevision = 0;
  let producedForUrl = "";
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

  function clearPlayerResponseTimer(): void {
    if (playerResponseTimer) { clearTimeout(playerResponseTimer); playerResponseTimer = null; }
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

  function sourceStillCurrent(url: string, revision: number): boolean {
    return sourceVid === getCurrentVideoId() &&
      revision === sourceRevision && sourceIdentityMatches(url);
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

  function publishCues(cues: CueItem[], url: string, revision: number, origin: string): void {
    if (!Array.isArray(cues) || !cues.length || !sourceStillCurrent(url, revision)) return;
    const candidateUrl = sourceTrackUrl(url);
    const activeTrackId = activeCaptionTrackId(candidateUrl);
    capturedPlayerCues = cues;
    capturedPlayerCuesUrl = candidateUrl;
    producedForUrl = candidateUrl;
    quarantinedSourceUrl = "";
    if (!isConfigured()) return;
    const publishNonce = getReqNonce();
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
    if (!isConfigured()) return;
    const notifyFreshSource = pendingFreshSourceRequest &&
      freshSourceRequestedForUrl === candidateUrl;
    if (notifyFreshSource) pendingFreshSourceRequest = getSelectedCaptionTrackId() !== "auto";
    post("nocues", {
      reason: String(reason || "fetch-error"),
      detail: String(detail || "").slice(0, 240),
      sourceLang: sourceLanguageOf(candidateUrl),
      captionTrackId: getSelectedCaptionTrackId(),
      requestFreshSource: notifyFreshSource
    });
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

  function trackPendingPlayerResponse(url: string, revision: number): void {
    awaitingPlayerResponseUrl = url;
    clearPlayerResponseTimer();
    if (isConfigured()) awaitPlayerResponse(url, revision);
  }

  async function produceCues(force: boolean): Promise<void> {
    if (!isConfigured() || !sourceUrl) return;
    const currentVideoId = getCurrentVideoId();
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
    const myNonce = getReqNonce();
    const kind = trackKindOf(mySourceUrl);
    const sourceLang = sourceLanguageOf(mySourceUrl);
    const sessionDonorUrl = getSessionDonorUrl();
    const hasDonor = !!sessionDonorUrl && vidOfUrl(sessionDonorUrl) === currentVideoId;
    postDiagnostic("cue-fetch-start", {
      force: !!force,
      fetchNonce: myNonce,
      sourceRevision: mySourceRevision,
      trackKind: kind,
      sourceLang,
      captionTrackId: getSelectedCaptionTrackId(),
      hasSessionDonor: hasDonor
    });
    try {
      const donor = hasDonor ? sessionDonorUrl : "";
      const result = await trackTransport.fetchCaptionCues(
        mySourceUrl, donor, rememberInternalTimedtext
      );
      if (vid !== getCurrentVideoId() || !sourceStillCurrent(mySourceUrl, mySourceRevision)) return;
      publishCues(result.cues, mySourceUrl, mySourceRevision,
        result.usedSession ? "refetch-session" : "refetch");
    } catch (err: unknown) {
      if (vid !== getCurrentVideoId() || !sourceStillCurrent(mySourceUrl, mySourceRevision)) return;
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

  function consumePlayerTimedtext(
    url: string,
    text: string,
    revision: number,
    responseMeta?: NetworkHookResponseMeta
  ): void {
    if (consumeTranslationResponse(url, text, responseMeta as unknown as Record<string, unknown>)) return;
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
      captionTrackId: getSelectedCaptionTrackId()
    });
    if (status <= 0) {
      postDiagnostic("cue-fetch-error", {
        fetchNonce: getReqNonce(),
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
        fetchNonce: getReqNonce(),
        sourceRevision: revision,
        detail,
        responseOrigin: "player"
      });
      rejectCurrentSource(url, revision, "fetch-error", detail, true);
      return;
    }
    if (!body) {
      postDiagnostic("cue-fetch-error", {
        fetchNonce: getReqNonce(),
        sourceRevision: revision,
        detail: "player timedtext empty body",
        responseOrigin: "player"
      });
      rejectCurrentSource(url, revision, "fetch-error", "player timedtext empty body", true);
      return;
    }
    const cues = trackTransport.parseCaptionResponse(body);
    if (cues.length) {
      publishCues(cues, url, revision, "player");
      return;
    }
    postDiagnostic("cue-fetch-empty", {
      fetchNonce: getReqNonce(),
      sourceRevision: revision,
      responseOrigin: "player"
    });
    rejectCurrentSource(url, revision, "empty-track", "player timedtext contained no cues");
  }

  function playerResponseUnavailable(url: string, revision: number, transientAbort?: boolean): void {
    if (handleTranslationUnavailable(url)) return;
    if (!sourceStillCurrent(url, revision)) return;
    if (transientAbort) {
      awaitPlayerResponse(url, revision);
      return;
    }
    awaitingPlayerResponseUrl = "";
    clearPlayerResponseTimer();
    void produceCues(true);
  }

  function selectSourceCandidate(
    candidate: string,
    expectPlayerResponse: boolean,
    captureMeta: { transport?: string; method?: string } | null | undefined,
    trackId?: string
  ): void {
    if (!candidate) return;
    const key = normKey(candidate);
    const selectedCaptionTrackId = getSelectedCaptionTrackId();
    const normalizedTrackId = normalizeCaptionTrackSelection(trackId || captionTrackIdForUrl(candidate) ||
      (selectedCaptionTrackId !== "auto" ? selectedCaptionTrackId : ""));
    const nextTrackId = normalizedTrackId === "auto" ? "" : normalizedTrackId;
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
        sourceVideoMatches: sourceVid === getCurrentVideoId(),
        trackKind: trackKindOf(candidate),
        sourceLang: sourceLanguageOf(candidate),
        captionTrackId: selectedCaptionTrackId,
        sourceTrackId,
        transport: String((captureMeta && captureMeta.transport) || "observer"),
        method: String((captureMeta && captureMeta.method) || "GET").slice(0, 12)
      });
      if (expectPlayerResponse) {
        trackPendingPlayerResponse(sourceUrl, sourceRevision);
      } else if (isConfigured()) {
        void produceCues(false);
      }
    } else if (expectPlayerResponse) {
      trackPendingPlayerResponse(sourceUrl, sourceRevision);
    } else if (exactChanged && isConfigured() && producedForUrl === "" && !awaitingPlayerResponseUrl) {
      void produceCues(true);
    }
  }

  return {
    getSourceUrl: () => sourceUrl,
    getSourceVid: () => sourceVid,
    getSourceTrackId: () => sourceTrackId,
    setSourceTrackId: (id: string) => { sourceTrackId = id; },
    getSourceRevision: () => sourceRevision,
    getPendingFreshSourceRequest: () => pendingFreshSourceRequest,
    setPendingFreshSourceRequest: (v: boolean) => { pendingFreshSourceRequest = v; },
    clearAwaitingPlayerResponse: () => {
      awaitingPlayerResponseUrl = "";
      clearPlayerResponseTimer();
    },
    retryQuarantinedWithDonor: () => {
      if (sourceUrl && !trackTransport.hasSessionParams(sourceUrl) && quarantinedSourceUrl === sourceUrl) {
        quarantinedSourceUrl = "";
        if (isConfigured() && producedForUrl === "" && !awaitingPlayerResponseUrl) void produceCues(true);
      }
    },
    onConfigSettled: (armNocuesTimer: () => void) => {
      if (capturedPlayerCues && sourceIdentityMatches(capturedPlayerCuesUrl)) {
        publishCues(capturedPlayerCues, sourceUrl, sourceRevision, "player-cache");
      } else if (awaitingPlayerResponseUrl && sourceIdentityMatches(awaitingPlayerResponseUrl)) {
        awaitPlayerResponse(sourceUrl, sourceRevision);
      } else if (sourceUrl && quarantinedSourceUrl === sourceUrl) {
        rejectCurrentSource(
          sourceUrl, sourceRevision,
          pendingFreshSourceRequest ? "fetch-error" : "empty-track",
          pendingFreshSourceRequest ? "player timedtext source unavailable" : "player timedtext track returned no cues",
          false
        );
      } else if (sourceUrl && sourceVid === getCurrentVideoId()) {
        void produceCues(true);
      } else {
        armNocuesTimer();
      }
    },
    resetSelectedSource,
    publishCues,
    rejectCurrentSource,
    consumePlayerTimedtext,
    playerResponseUnavailable,
    produceCues,
    selectSourceCandidate
  };
}
