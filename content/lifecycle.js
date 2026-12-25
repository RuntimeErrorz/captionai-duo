// Teardown, YouTube SPA navigation and boot.
"use strict";

// =========================================================================
// STATE / TEARDOWN / SPA NAV
// =========================================================================
function teardownAll(reason) {
  emitCaptionStateTransition("content-lifecycle", "teardown", {
    reason: String(reason || "teardown")
  });
  stopCueLoop();
  resetCaptionSessionState(reason || "teardown");
  removeOverlay();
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
  if (typeof clearManualTranslationCues === "function") {
    clearManualTranslationCues(false);
  } else {
    captionSession.translationCueList = null;
  }
  stopCueRecovery();
}

function applyStateToDom(sendConfiguration) {
  document.documentElement.classList.toggle(
    "ytds-active", !!(settings.enabled && captionSession.currentVideoId)
  );
  if (!settings.enabled) {
    teardownAll();
  } else {
    // ensure overlay exists; cue mode will fill it once cues arrive.
    ensureOverlay();
    if (sendConfiguration) sendConfig("state");
  }
}

function onNav() {
  if (typeof settingsLoaded === "boolean" && !settingsLoaded) return;
  const nextVideoId = videoIdFromLocation();
  // A cold YouTube load emits yt-navigate-finish after the content runtime has
  // already booted for that exact video. Treat it as player readiness, not a
  // cross-video navigation: tearing down here discards freshly received cues
  // and asks the MAIN bridge to consume the same proof-bearing URL twice.
  if (nextVideoId && nextVideoId === captionSession.currentVideoId) {
    emitCaptionStateTransition("content-lifecycle", "same-video-navigation", {
      videoId: nextVideoId,
      hasCues: !!(captionSession.cueList && captionSession.cueList.length)
    });
    if (settings.enabled) {
      ensureOverlay();
      if (!captionSession.cueList) {
        sendConfig("same-video-navigation", true);
        scheduleCueRecovery(INITIAL_CUE_RECOVERY_MS);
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
function isContextInvalidated() {
  return typeof extensionContextAlive === "function" && !extensionContextAlive();
}

function checkNavigationIdentity() {
  if (isContextInvalidated()) { stopForInvalidatedExtensionContext(); return; }
  const nextVideoId = videoIdFromLocation();
  if (nextVideoId !== captionSession.currentVideoId) onNav();
}

function startNavigationPoll() {
  if (isContextInvalidated() || captionSession.navigationPollTimer || typeof setInterval !== "function") return;
  captionSession.navigationPollTimer = setInterval(checkNavigationIdentity, 500);
}

function stopNavigationPoll() {
  if (!captionSession.navigationPollTimer) return;
  clearInterval(captionSession.navigationPollTimer);
  captionSession.navigationPollTimer = null;
}

const onVisibilityChange = () => {
  if (isContextInvalidated()) { stopForInvalidatedExtensionContext(); return; }
  if (document.hidden) { stopNavigationPoll(); return; }
  checkNavigationIdentity();
  startNavigationPoll();
};
const onFullscreenChange = () => {
  if (isContextInvalidated()) { stopForInvalidatedExtensionContext(); return; }
  if (overlay) styleOverlay();
  scheduleAiDisplayReflow(true);
};
const onWindowResize = () => {
  if (isContextInvalidated()) { stopForInvalidatedExtensionContext(); return; }
  scheduleAiDisplayReflow(true);
};
const onFontsLoaded = () => {
  if (isContextInvalidated()) { stopForInvalidatedExtensionContext(); return; }
  scheduleAiDisplayReflow(true);
};

function detachLifecycleListeners() {
  window.removeEventListener("yt-navigate-finish", onNav, true);
  window.removeEventListener("message", onInjectMessage, false);
  document.removeEventListener("visibilitychange", onVisibilityChange, false);
  document.removeEventListener("fullscreenchange", onFullscreenChange, false);
  window.removeEventListener("resize", onWindowResize, false);
  if (document.fonts && typeof document.fonts.removeEventListener === "function") {
    document.fonts.removeEventListener("loadingdone", onFontsLoaded);
  }
}

// single listener instances (added once; never accumulate)
window.addEventListener("yt-navigate-finish", onNav, true);
window.addEventListener("message", onInjectMessage, false);
document.addEventListener("visibilitychange", onVisibilityChange, false);
if (!document.hidden) startNavigationPoll();
document.addEventListener("fullscreenchange", onFullscreenChange, false);
window.addEventListener("resize", onWindowResize, false);
if (document.fonts && typeof document.fonts.addEventListener === "function") {
  document.fonts.addEventListener("loadingdone", onFontsLoaded);
}

// ---- boot ----------------------------------------------------------------
loadSettings().then(() => {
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
  if (captionSession.currentVideoId) {
    syncCaptions("boot");      // auto-enable YouTube CC so subtitles show on load
    scheduleCueRecovery(INITIAL_CUE_RECOVERY_MS);
  }
});
