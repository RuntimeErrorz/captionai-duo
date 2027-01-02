// Teardown, YouTube SPA navigation and boot.
import {
  clearCaptionTrackState,
  clearManualTranslationCues,
  closeBridgePort,
  establishBridgePort,
  onInjectMessage,
  sendConfig
} from "./bridge.ts";
import { clearActiveChannelGlossary } from "./channel-glossary.ts";
import { cueTick, stopCueLoop } from "./cue-playback.ts";
import { scheduleCueRecovery, stopCueRecovery, syncCaptions } from "./cue-recovery.ts";
import { emitDebug } from "./diagnostics.ts";
import { clearDisplayMeasureCache, scheduleAiDisplayReflow } from "./display.ts";
import { contentHooks } from "./dom-hooks.ts";
import { initializePlayerToggle, syncPlayerToggle } from "./player-toggle.ts";
import {
  captionSession,
  emitCaptionStateTransition,
  resetCaptionSessionState
} from "./session.ts";
import {
  ensureOverlay,
  extensionContextAlive,
  INITIAL_CUE_RECOVERY_MS,
  loadSettings,
  removeOverlay,
  settings,
  stopForInvalidatedExtensionContext,
  styleOverlay,
  uiDom,
  videoIdFromLocation
} from "./state-ui.ts";
import { flushAiLedger } from "./translation-ledger.ts";
import { removeTranscriptSidebar, syncTranscriptSidebar } from "./transcript-sidebar.ts";

// =========================================================================
// STATE / TEARDOWN / SPA NAV
// =========================================================================
export function teardownAll(reason?: string): void {
  emitCaptionStateTransition("content-lifecycle", "teardown", {
    reason: String(reason || "teardown")
  });
  stopCueLoop();
  resetCaptionSessionState(reason || "teardown");
  removeOverlay();
  if (typeof removeTranscriptSidebar === "function") removeTranscriptSidebar();
  if (typeof clearCaptionTrackState === "function") {
    clearCaptionTrackState();
  } else {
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
  captionSession.availableCaptionTracks = [];
  captionSession.preferredCaptionTrackId = "";
  captionSession.selectedCaptionTrackId = "auto";
  captionSession.selectedTranslationTrackId = "ai";
  if (reason !== "disabled") captionSession.liveStreamUnsupported = false;
  captionSession.videoMetadata = null;
  if (typeof clearActiveChannelGlossary === "function") {
    clearActiveChannelGlossary();
  } else {
    captionSession.channelGlossary = [];
    captionSession.channelGlossaryFingerprint = "";
  }
  if (typeof clearManualTranslationCues === "function") {
    clearManualTranslationCues(false);
  } else {
    captionSession.translationCueList = null;
  }
  stopCueRecovery();
}

export function applyStateToDom(sendConfiguration?: boolean): void {
  if (contentHooks.applyStateToDom) {
    contentHooks.applyStateToDom(sendConfiguration);
    return;
  }
  const active = !!(settings.enabled && captionSession.currentVideoId && !captionSession.liveStreamUnsupported);
  document.documentElement.classList.toggle("ytds-active", active);
  if (typeof syncPlayerToggle === "function") syncPlayerToggle();
  if (typeof syncTranscriptSidebar === "function") syncTranscriptSidebar();
  if (!settings.enabled) {
    teardownAll("disabled");
  } else if (captionSession.liveStreamUnsupported) {
    removeOverlay();
    if (typeof removeTranscriptSidebar === "function") removeTranscriptSidebar();
    stopCueRecovery();
  } else if (captionSession.currentVideoId) {
    // ensure overlay exists; cue mode will fill it once cues arrive.
    ensureOverlay();
    if (sendConfiguration) sendConfig("state");
  }
}

export function onNav(): void {
  if (typeof uiDom.settingsLoaded === "boolean" && !uiDom.settingsLoaded) return;
  const nextVideoId = videoIdFromLocation();
  // A cold YouTube load emits yt-navigate-finish after the content runtime has
  // already booted for that exact video. Treat it as player readiness, not a
  // cross-video navigation: tearing down here discards freshly received cues
  // and asks the MAIN bridge to consume the same proof-bearing URL twice.
  if (!nextVideoId && !captionSession.currentVideoId) {
    if (typeof syncPlayerToggle === "function") syncPlayerToggle();
    if (typeof syncTranscriptSidebar === "function") syncTranscriptSidebar();
    return;
  }
  if (nextVideoId && nextVideoId === captionSession.currentVideoId) {
    emitCaptionStateTransition("content-lifecycle", "same-video-navigation", {
      videoId: nextVideoId,
      hasCues: !!(captionSession.cueList && captionSession.cueList.length)
    });
    if (typeof syncPlayerToggle === "function") syncPlayerToggle();
    if (typeof syncTranscriptSidebar === "function") syncTranscriptSidebar();
    if (settings.enabled && !captionSession.liveStreamUnsupported) {
      ensureOverlay();
      if (!captionSession.cueList) {
        sendConfig("same-video-navigation", true);
        scheduleCueRecovery(INITIAL_CUE_RECOVERY_MS);
      } else if (typeof cueTick === "function") {
        cueTick();
      }
      syncCaptions("same-video-navigation");
    }
    return;
  }
  // Teardown while currentVideoId still identifies the outgoing video so
  // remote cancellation targets the old session.
  teardownAll("navigation");
  captionSession.currentVideoId = nextVideoId;
  captionSession.weEnabledCC = false;        // fresh video — re-evaluate caption state
  document.documentElement.classList.toggle(
    "ytds-active", !!(settings.enabled && captionSession.currentVideoId)
  );
  if (typeof syncPlayerToggle === "function") syncPlayerToggle();
  if (typeof syncTranscriptSidebar === "function") syncTranscriptSidebar();
  emitCaptionStateTransition("content-lifecycle", "navigation", {
    videoId: captionSession.currentVideoId || ""
  });
  if (settings.enabled && captionSession.currentVideoId) {
    ensureOverlay();
    emitDebug("cue-navigation", { videoId: captionSession.currentVideoId || "" });
    sendConfig("navigation"); // ask inject.js for cues on the new video
    scheduleCueRecovery(INITIAL_CUE_RECOVERY_MS);
    syncCaptions("navigation"); // auto-turn on YouTube CC so subs actually show
  }
}

// Recover identity when restored tabs delay yt-navigate-finish. A hidden tab
// cannot show captions, so the poll pauses there and re-checks on return;
// yt-navigate-finish still drives real navigations in the background.
export function isContextInvalidated(): boolean {
  return typeof extensionContextAlive === "function" && !extensionContextAlive();
}

export function checkNavigationIdentity(): void {
  if (isContextInvalidated()) { stopForInvalidatedExtensionContext(); return; }
  const nextVideoId = videoIdFromLocation();
  if (nextVideoId !== captionSession.currentVideoId) onNav();
}

export function startNavigationPoll(): void {
  if (isContextInvalidated() || captionSession.navigationPollTimer || typeof setInterval !== "function") return;
  captionSession.navigationPollTimer = setInterval(checkNavigationIdentity, 500);
}

export function stopNavigationPoll(): void {
  if (!captionSession.navigationPollTimer) return;
  clearInterval(captionSession.navigationPollTimer);
  captionSession.navigationPollTimer = null;
}

const onVisibilityChange = (): void => {
  if (isContextInvalidated()) { stopForInvalidatedExtensionContext(); return; }
  if (document.hidden) {
    stopNavigationPoll();
    if (typeof flushAiLedger === "function") flushAiLedger();
    return;
  }
  checkNavigationIdentity();
  startNavigationPoll();
  if (captionSession.cueRecoveryDeferred && typeof scheduleCueRecovery === "function") {
    scheduleCueRecovery(INITIAL_CUE_RECOVERY_MS);
  }
};
const onPageHide = (): void => {
  if (typeof flushAiLedger === "function") flushAiLedger();
};
const onFullscreenChange = (): void => {
  if (isContextInvalidated()) { stopForInvalidatedExtensionContext(); return; }
  if (uiDom.overlay) styleOverlay();
  scheduleAiDisplayReflow(true);
};
const onWindowResize = (): void => {
  if (isContextInvalidated()) { stopForInvalidatedExtensionContext(); return; }
  scheduleAiDisplayReflow(true);
};
const onFontsLoaded = (): void => {
  if (isContextInvalidated()) { stopForInvalidatedExtensionContext(); return; }
  if (typeof clearDisplayMeasureCache === "function") clearDisplayMeasureCache();
  scheduleAiDisplayReflow(true);
};

export function detachLifecycleListeners(): void {
  window.removeEventListener("yt-navigate-finish", onNav, true);
  window.removeEventListener("message", onInjectMessage, false);
  if (typeof closeBridgePort === "function") closeBridgePort();
  document.removeEventListener("visibilitychange", onVisibilityChange, false);
  document.removeEventListener("fullscreenchange", onFullscreenChange, false);
  window.removeEventListener("resize", onWindowResize, false);
  window.removeEventListener("pagehide", onPageHide, false);
  if (document.fonts && typeof document.fonts.removeEventListener === "function") {
    document.fonts.removeEventListener("loadingdone", onFontsLoaded);
  }
}

export function bootContentLifecycle(): Promise<void> {
  // single listener instances (added once; never accumulate)
  window.addEventListener("yt-navigate-finish", onNav, true);
  window.addEventListener("message", onInjectMessage, false);
  if (typeof establishBridgePort === "function") establishBridgePort();
  document.addEventListener("visibilitychange", onVisibilityChange, false);
  if (!document.hidden) startNavigationPoll();
  document.addEventListener("fullscreenchange", onFullscreenChange, false);
  window.addEventListener("resize", onWindowResize, false);
  window.addEventListener("pagehide", onPageHide, false);
  if (document.fonts && typeof document.fonts.addEventListener === "function") {
    document.fonts.addEventListener("loadingdone", onFontsLoaded);
  }

  // ---- boot ----------------------------------------------------------------
  return loadSettings().then(() => {
    if (isContextInvalidated()) return;
    captionSession.currentVideoId = videoIdFromLocation();
    emitCaptionStateTransition("content-lifecycle", "booted", {
      enabled: !!settings.enabled,
      readyState: document.readyState
    });
    emitDebug("content-boot", {
      enabled: !!settings.enabled,
      currentVideoId: captionSession.currentVideoId || "",
      readyState: document.readyState
    });
    applyStateToDom(true);
    initializePlayerToggle();
    if (captionSession.currentVideoId && !captionSession.liveStreamUnsupported) {
      syncCaptions("boot");      // auto-enable YouTube CC so subtitles show on load
      scheduleCueRecovery(INITIAL_CUE_RECOVERY_MS);
    }
  });
}
