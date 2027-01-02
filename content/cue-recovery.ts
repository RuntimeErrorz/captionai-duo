// YouTube CC button auto-enable and timedtext recovery controller.
import { sendConfig } from "./bridge.ts";
import { emitDebug } from "./diagnostics.ts";
import { captureCaptionSession, captionSession, isCaptionSessionCurrent } from "./session.ts";
import { extensionContextAlive, getPlayer, getVideo, settings } from "./state-ui.ts";

export interface CaptionButtonDebugInfo {
  present: boolean;
  pressed: string;
  disabled: string;
}

export function queryCaptionButton(): HTMLElement | null {
  const player = typeof getPlayer === "function" ? getPlayer() : null;
  if (player && typeof player.querySelector === "function") {
    return player.querySelector(".ytp-subtitles-button") as HTMLElement | null;
  }
  return document.querySelector(".ytp-subtitles-button") as HTMLElement | null;
}

export function captionButtonDebugState(): CaptionButtonDebugInfo {
  const cc = queryCaptionButton();
  if (!cc) return { present: false, pressed: "", disabled: "" };
  return {
    present: true,
    pressed: String(cc.getAttribute("aria-pressed") || ""),
    disabled: String(cc.getAttribute("aria-disabled") || "")
  };
}

// The overlay needs the player to actually FETCH a timedtext track (that is
// how inject.js gets the pot-bearing URL). So when the extension is on we turn
// YouTube's CC on for the user by clicking the native button; turning the
// extension off restores it — but only if WE were the ones who turned it on.
export function captionReadinessDebugState(reason?: string): Record<string, unknown> {
  const video = typeof getVideo === "function" ? getVideo() : null;
  return {
    reason: String(reason || "unspecified"),
    documentReadyState: String((typeof document === "object" && document && document.readyState) || ""),
    playerPresent: typeof getPlayer === "function" && !!getPlayer(),
    videoPresent: !!video,
    videoReadyState: video ? Number(video.readyState) : -1,
    videoNetworkState: video ? Number(video.networkState) : -1,
    videoPaused: video ? !!video.paused : true,
    videoTimeMs: video ? Math.round((Number(video.currentTime) || 0) * 1000) : 0,
    captionButton: captionButtonDebugState()
  };
}

export const MAX_NO_TRACK_RECOVERY_ATTEMPTS = 8;
export const MAX_TRACK_RECOVERY_ATTEMPTS = 16;

export function stopCaptionEnableRetries(): void {
  if (captionSession.captionEnableTimer) {
    clearTimeout(captionSession.captionEnableTimer);
    captionSession.captionEnableTimer = null;
  }
}

export function ensureCaptionsOn(retries: number, reason?: string): void {
  stopCaptionEnableRetries();
  if (!settings.enabled || !captionSession.currentVideoId || captionSession.cueList ||
      captionSession.liveStreamUnsupported) return;
  const sessionToken = typeof captureCaptionSession === "function" ? captureCaptionSession() : null;
  const videoId = captionSession.currentVideoId;
  const scheduleRetry = (): void => {
    if (retries <= 0) return;
    captionSession.captionEnableTimer = setTimeout(() => {
      captionSession.captionEnableTimer = null;
      if (typeof extensionContextAlive === "function" && !extensionContextAlive()) return;
      if (sessionToken && typeof isCaptionSessionCurrent === "function" &&
          !isCaptionSessionCurrent(sessionToken)) return;
      if (!settings.enabled || captionSession.currentVideoId !== videoId ||
          captionSession.cueList || captionSession.liveStreamUnsupported) return;
      ensureCaptionsOn(retries - 1, reason);
    }, 600);
  };
  const cc = queryCaptionButton();
  if (!cc || cc.getAttribute("aria-pressed") === null) {
    scheduleRetry();
    return;                                   // button / state not ready yet
  }
  if (cc.getAttribute("aria-disabled") === "true") {
    // Disabled is often TRANSIENT: on a cold page load YouTube keeps the CC
    // button disabled until the video's track list arrives, several seconds
    // after the button exists. Keep retrying within the window; a video with
    // genuinely no track lets the retries lapse without clicking.
    scheduleRetry();
    return;
  }
  if (cc.getAttribute("aria-pressed") !== "true") {
    emitDebug("caption-enable-requested", captionReadinessDebugState(reason));
    cc.click();
    captionSession.weEnabledCC = true;
  }
}

export function restoreCaptionsIfWeEnabled(): void {
  stopCaptionEnableRetries();
  if (!captionSession.weEnabledCC) return;
  captionSession.weEnabledCC = false;
  const cc = queryCaptionButton();
  if (cc && cc.getAttribute("aria-pressed") === "true") cc.click();
}

export function syncCaptions(reason?: string): void {
  // 20 × 600ms ≈ 12s window: covers slow cold loads where the CC button
  // stays aria-disabled for several seconds while the track list loads.
  if (settings.enabled && captionSession.currentVideoId && !captionSession.liveStreamUnsupported) {
    ensureCaptionsOn(20, reason || "sync");
  } else {
    restoreCaptionsIfWeEnabled();
  }
}

export function clearForceReloadTimers(): void {
  if (!Array.isArray(captionSession.forceReloadTimers)) {
    captionSession.forceReloadTimers = [];
    return;
  }
  for (const timer of captionSession.forceReloadTimers) clearTimeout(timer);
  captionSession.forceReloadTimers = [];
}

export function stopCueRecovery(): void {
  stopCaptionEnableRetries();
  clearForceReloadTimers();
  if (captionSession.cueRecoveryTimer) {
    clearTimeout(captionSession.cueRecoveryTimer);
    captionSession.cueRecoveryTimer = null;
  }
  captionSession.cueRecoveryDeferred = false;
  captionSession.cueRecoveryAttempt = 0;
}

export function forceCaptionReload(reason?: string): void {
  if (captionSession.forceReloadInProgress || captionSession.liveStreamUnsupported) return;
  clearForceReloadTimers();
  const trackTimer = (fn: () => void, ms: number): void => {
    const id = setTimeout(() => {
      if (Array.isArray(captionSession.forceReloadTimers)) {
        const idx = captionSession.forceReloadTimers.indexOf(id);
        if (idx >= 0) captionSession.forceReloadTimers.splice(idx, 1);
      }
      fn();
    }, ms);
    if (Array.isArray(captionSession.forceReloadTimers)) captionSession.forceReloadTimers.push(id);
  };
  const cc = queryCaptionButton();
  emitDebug("caption-reload-requested", captionReadinessDebugState(reason || "recovery"));
  if (!cc) { ensureCaptionsOn(6, reason || "recovery"); return; }
  const sessionToken = captureCaptionSession();
  const videoId = captionSession.currentVideoId;
  const initiallyEnabled = cc.getAttribute("aria-pressed") === "true";
  const ownershipAfterReload = captionSession.weEnabledCC || !initiallyEnabled;
  const cycleEnabledTrack = (): void => {
    if (!isCaptionSessionCurrent(sessionToken) ||
        captionSession.currentVideoId !== videoId || captionSession.cueList) return;
    const active = queryCaptionButton();
    if (!active || active.getAttribute("aria-pressed") !== "true") return;
    captionSession.forceReloadInProgress = true;
    try { active.click(); } catch (_e) { captionSession.forceReloadInProgress = false; return; }
    // Once we clicked CC off, decouple the restore timer from clearForceReloadTimers()
    // and cueList arrival so an in-flight cue fetch completing during the 300ms
    // window can never leave the user's YouTube CC stuck OFF (even if the user
    // disables the extension mid-cycle when CC was originally theirs).
    setTimeout(() => {
      captionSession.forceReloadInProgress = false;
      if ((typeof extensionContextAlive === "function" && !extensionContextAlive()) ||
          captionSession.currentVideoId !== videoId) return;
      const disabledNow = typeof settings === "object" && settings && !settings.enabled;
      if (disabledNow && ownershipAfterReload) return;
      const fresh = queryCaptionButton();
      if (fresh && fresh.getAttribute("aria-pressed") !== "true" &&
          fresh.getAttribute("aria-disabled") !== "true") {
        try { fresh.click(); } catch (_e) { /* ignore */ }
      }
      // A recovery cycle must not claim ownership of CC if the user had
      // already enabled it before the extension intervened.
      captionSession.weEnabledCC = disabledNow ? false : ownershipAfterReload;
      emitDebug("caption-reload-completed",
        captionReadinessDebugState(reason || "recovery"));
    }, 300);
  };

  if (initiallyEnabled) {
    cycleEnabledTrack();
  } else {
    if (cc.getAttribute("aria-disabled") === "true") {
      ensureCaptionsOn(8, reason || "recovery");
      return;
    }
    try { cc.click(); } catch (_e) { return; }
    captionSession.weEnabledCC = true;
    // Turning CC on is not itself a reload when the failed request left the
    // button off: YouTube can reuse the same stale URL. Once the state settles,
    // perform the actual off/on cycle that rotates the track credentials.
    trackTimer(cycleEnabledTrack, 180);
  }
}

export function scheduleCueRecovery(delayOverride?: unknown): void {
  if (captionSession.cueRecoveryTimer || !settings.enabled || captionSession.cueList ||
      !captionSession.currentVideoId || captionSession.liveStreamUnsupported) return;
  if (typeof document === "object" && document && document.hidden === true) {
    captionSession.cueRecoveryDeferred = true;
    return;
  }
  captionSession.cueRecoveryDeferred = false;
  const btn = captionButtonDebugState();
  const hasTracks = Array.isArray(captionSession.availableCaptionTracks) &&
    captionSession.availableCaptionTracks.length > 0;
  if (!hasTracks && (!btn.present || btn.disabled === "true") &&
      captionSession.cueRecoveryAttempt >= MAX_NO_TRACK_RECOVERY_ATTEMPTS) {
    return;
  }
  const maxTrackAttempts = typeof MAX_TRACK_RECOVERY_ATTEMPTS === "number"
    ? MAX_TRACK_RECOVERY_ATTEMPTS : 16;
  if (captionSession.cueRecoveryAttempt >= maxTrackAttempts) return;
  const requestedDelay = delayOverride == null || typeof delayOverride === "boolean" ||
    (typeof delayOverride === "string" && delayOverride.trim() === "") ? NaN : Number(delayOverride);
  const delay = Number.isFinite(requestedDelay) && requestedDelay > 0
    ? Math.round(requestedDelay)
    : Math.min(15000, 2500 + captionSession.cueRecoveryAttempt * 1500);
  emitDebug("cue-recovery-scheduled", {
    attempt: captionSession.cueRecoveryAttempt + 1,
    delayMs: delay,
    captionButton: btn
  });
  captionSession.cueRecoveryTimer = setTimeout(() => {
    captionSession.cueRecoveryTimer = null;
    if (typeof extensionContextAlive === "function" && !extensionContextAlive()) return;
    if (!settings.enabled || captionSession.cueList || !captionSession.currentVideoId ||
        captionSession.liveStreamUnsupported) {
      stopCueRecovery();
      return;
    }
    if (typeof document === "object" && document && document.hidden === true) {
      captionSession.cueRecoveryDeferred = true;
      return;
    }
    captionSession.cueRecoveryAttempt++;
    emitDebug("cue-recovery-attempt", {
      attempt: captionSession.cueRecoveryAttempt,
      captionButton: captionButtonDebugState()
    });
    // Reuse the current nonce: a lost bridge message is safely replayed, while
    // an already-running slow cue fetch is not invalidated by the watchdog.
    sendConfig("recovery", true);
    // Alternate between ensuring CC is enabled and forcing a fresh timedtext
    // request so a single tick never toggles YouTube's CC button twice.
    if (captionSession.cueRecoveryAttempt % 2 === 0) {
      forceCaptionReload("scheduled-recovery");
    } else {
      ensureCaptionsOn(6, "scheduled-recovery");
    }
    scheduleCueRecovery();
  }, delay);
}
