// MAIN-world loader and player-response consumer for an optional manual
// translation caption track. Proof-bearing URLs stay in MAIN.

import * as defaultTrackTransport from "./track-transport.ts";
import type { CaptionTrackInfo } from "./caption-tracks.ts";
import type { CueItem } from "../shared/types.ts";

export function normalizeSelection(value: unknown): string {
  const text = String(value || "").trim().slice(0, 160);
  if (!text || text === "ai") return "ai";
  return /^[A-Za-z0-9._:-]+$/.test(text) ? text : "";
}

export interface FetchTrackOptions {
  trackId?: unknown;
  sourceUrl?: unknown;
  donorUrl?: unknown;
  markInternal?: ((url: string) => void) | null;
  isCurrent?: () => boolean;
  onCues?: (cues: CueItem[]) => void;
  onNocues?: (reason: string) => void;
}

export async function fetchTrack(
  options: FetchTrackOptions,
  transport: typeof defaultTrackTransport = defaultTrackTransport
): Promise<void> {
  const opts = options && typeof options === "object" ? options : {};
  const trackId = normalizeSelection(opts.trackId);
  const sourceUrl = String(opts.sourceUrl || "");
  const isCurrent = typeof opts.isCurrent === "function" ? opts.isCurrent : () => true;
  const noCues = (reason: string) => {
    if (!isCurrent() || typeof opts.onNocues !== "function") return;
    opts.onNocues(String(reason || "fetch-error").slice(0, 160));
  };
  if (!trackId || trackId === "ai" || !sourceUrl || !transport) {
    noCues("source-unavailable");
    return;
  }
  try {
    const result = await transport.fetchCaptionCues(
      sourceUrl, String(opts.donorUrl || ""), opts.markInternal
    );
    const cues = result.cues;
    if (!isCurrent()) return;
    if (!cues.length) {
      noCues("timedtext empty track");
      return;
    }
    if (typeof opts.onCues === "function") opts.onCues(cues);
  } catch (error: unknown) {
    const msg = error && typeof error === "object" && "message" in error
      ? String((error as { message?: unknown }).message || "fetch-error")
      : "fetch-error";
    const safeMsg = msg.replace(/https?:\/\/\S+/gi, "[url]");
    noCues(safeMsg);
  }
}

export interface TranslationTrackControllerDeps {
  trackTransport?: typeof defaultTrackTransport;
  normKey: (url: string) => string;
  post: (type: string, extra?: Record<string, unknown>) => void;
  postDiagnostic: (event: string, data?: Record<string, unknown>) => void;
  markInternal: (url: string) => void;
  getCurrentVideoId: () => string;
  getAvailableTracks: () => CaptionTrackInfo[];
  getSelectedCaptionTrackId: () => string;
  getPreferredCaptionTrackId: () => string;
  getTrackSource: (id: string) => string;
  recordTrackSource: (id: string, url: string) => void;
  getDonorUrl: () => string;
  requestPlayerTrack: ((track: CaptionTrackInfo) => boolean) | null;
}

export function createController(deps: TranslationTrackControllerDeps) {
  const transport = (deps && deps.trackTransport) || defaultTrackTransport;
  let selectedTrackId = "ai";
  let pendingTrackId = "";
  let loadedTrackId = "";
  let fetchInFlight = false;
  let fetchRevision = 0;
  let awaitingUrl = "";
  let awaitingTrackId = "";
  let awaitingRevision = 0;

  function resetForVideo(): void {
    selectedTrackId = "ai";
    pendingTrackId = "";
    loadedTrackId = "";
    fetchInFlight = false;
    awaitingUrl = "";
    awaitingTrackId = "";
    awaitingRevision = 0;
    fetchRevision++;
  }

  function requestFresh(trackId: string): void {
    const tracks = deps.getAvailableTracks();
    const track = tracks.find((item) => item.id === trackId);
    const selectedCaption = deps.getSelectedCaptionTrackId();
    const preferredCaption = deps.getPreferredCaptionTrackId();
    const sameAsSource = trackId === selectedCaption ||
      (selectedCaption === "auto" && trackId === preferredCaption);
    if (!track || sameAsSource || pendingTrackId === trackId ||
        !deps.requestPlayerTrack) return;
    pendingTrackId = trackId;
    if (!deps.requestPlayerTrack(track)) pendingTrackId = "";
  }

  function fetchCues(sourceOverride?: string): void {
    const trackId = selectedTrackId;
    const revision = sourceOverride ? fetchRevision : ++fetchRevision;
    if (!sourceOverride) {
      pendingTrackId = "";
      awaitingUrl = "";
      awaitingTrackId = "";
      awaitingRevision = 0;
    }
    if (trackId === "ai") {
      loadedTrackId = "";
      fetchInFlight = false;
      awaitingUrl = "";
      awaitingTrackId = "";
      awaitingRevision = 0;
      deps.post("translation-cleared", { captionTrackId: "ai" });
      return;
    }
    const url = String(sourceOverride || deps.getTrackSource(trackId) || "");
    if (!url) {
      loadedTrackId = "";
      fetchInFlight = false;
      deps.postDiagnostic("translation-fetch-error", { captionTrackId: trackId, detail: "source-unavailable" });
      deps.post("translation-nocues", { captionTrackId: trackId, reason: "source-unavailable" });
      requestFresh(trackId);
      return;
    }
    const videoId = deps.getCurrentVideoId();
    fetchInFlight = true;
    deps.postDiagnostic("translation-fetch-start", {
      captionTrackId: trackId,
      sourceLang: transport.sourceLanguageOf(url),
      sourceUrlKind: transport.trackKindOf(url)
    });
    void fetchTrack({
      trackId,
      sourceUrl: url,
      donorUrl: deps.getDonorUrl(),
      markInternal: deps.markInternal,
      isCurrent: () => videoId === deps.getCurrentVideoId() &&
        revision === fetchRevision && trackId === selectedTrackId,
      onCues: (cues) => {
        fetchInFlight = false;
        loadedTrackId = trackId;
        deps.postDiagnostic("translation-fetch-success", {
          captionTrackId: trackId,
          cueCount: Array.isArray(cues) ? cues.length : 0
        });
        deps.post("translation-cues", {
          cues,
          trackKind: transport.trackKindOf(url),
          sourceLang: transport.sourceLanguageOf(url),
          captionTrackId: trackId
        });
      },
      onNocues: (reason) => {
        fetchInFlight = false;
        loadedTrackId = "";
        deps.postDiagnostic("translation-fetch-error", { captionTrackId: trackId, detail: reason });
        deps.post("translation-nocues", { captionTrackId: trackId, reason });
        if (!sourceOverride) requestFresh(trackId);
      }
    }, transport);
  }

  function observeIncoming(
    trackId: string,
    originalUrl: string,
    playerTransport: boolean
  ): { matched: boolean; watches: boolean } {
    if (!pendingTrackId || trackId !== pendingTrackId || selectedTrackId !== pendingTrackId) {
      return { matched: false, watches: false };
    }
    pendingTrackId = "";
    deps.recordTrackSource(trackId, originalUrl);
    if (playerTransport) {
      fetchInFlight = true;
      awaitingUrl = originalUrl;
      awaitingTrackId = trackId;
      awaitingRevision = ++fetchRevision;
      return { matched: true, watches: true };
    }
    fetchCues(originalUrl);
    return { matched: true, watches: false };
  }

  function consumePlayerResponse(
    url: string,
    text: unknown,
    responseMeta?: Record<string, unknown> | null
  ): boolean {
    const trackId = awaitingTrackId;
    const expectedUrl = awaitingUrl;
    const revision = awaitingRevision;
    if (!expectedUrl || !trackId || deps.normKey(url) !== deps.normKey(expectedUrl)) return false;
    awaitingUrl = "";
    awaitingTrackId = "";
    awaitingRevision = 0;
    if (trackId !== selectedTrackId || revision !== fetchRevision) {
      return true;
    }
    const body = typeof text === "string" ? text : "";
    const meta = responseMeta && typeof responseMeta === "object" ? responseMeta : {};
    const status = typeof meta.status === "number" && Number.isFinite(meta.status) ? meta.status : 0;
    if (status >= 200 && status < 300 && body) {
      const cues = transport.parseCaptionResponse(body);
      if (cues.length) {
        fetchInFlight = false;
        loadedTrackId = trackId;
        deps.postDiagnostic("translation-fetch-success", {
          captionTrackId: trackId,
          cueCount: cues.length,
          responseOrigin: "player"
        });
        deps.post("translation-cues", {
          cues,
          trackKind: transport.trackKindOf(url),
          sourceLang: transport.sourceLanguageOf(url),
          captionTrackId: trackId
        });
        return true;
      }
    }
    fetchInFlight = false;
    fetchCues(url);
    return true;
  }

  function handleUnavailable(url: string): boolean {
    if (!awaitingUrl || deps.normKey(url) !== deps.normKey(awaitingUrl)) return false;
    const fallbackUrl = awaitingUrl;
    const trackId = awaitingTrackId;
    const revision = awaitingRevision;
    awaitingUrl = "";
    awaitingTrackId = "";
    awaitingRevision = 0;
    if (trackId === selectedTrackId && revision === fetchRevision) {
      fetchInFlight = false;
      fetchCues(fallbackUrl);
    }
    return true;
  }

  return {
    getSelectedTrackId: () => selectedTrackId,
    setSelectedTrackId: (id: string) => { selectedTrackId = id; },
    getPendingTrackId: () => pendingTrackId,
    setPendingTrackId: (id: string) => { pendingTrackId = id; },
    needsRetry: () => selectedTrackId !== "ai" && loadedTrackId !== selectedTrackId && !fetchInFlight,
    resetForVideo,
    fetchCues,
    observeIncoming,
    consumePlayerResponse,
    handleUnavailable
  };
}
