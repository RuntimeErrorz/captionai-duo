// Semantic request sizing and playback policy, from the profile's settings.
"use strict";

function aiMaxConcurrency() {
  const value = typeof settings === "object" && settings ? settings.aiMaxConcurrency : 4;
  return YTDS_SHARED.normalizeAiMaxConcurrency(value, 4);
}

// The profile's "request items" setting (DEFAULTS when absent): the one
// window size of every lane (visible, lookahead, recovery). Simulated across
// RPM 0-60, fast/slow/flaky providers and 1-3x playback, one size beat short
// cold-start and visible windows everywhere; the 320 cap was swept 128-640:
// smaller windows cost requests, larger ones stall (first byte grows).
function aiConfiguredRequestItems() {
  const custom = typeof settings === "object" && settings ? settings.aiRequestItems : undefined;
  return YTDS_SHARED.normalizeAiRequestItems(custom);
}

function aiPlaybackLookaheadFloor() {
  const video = typeof getVideo === "function" ? getVideo() : null;
  const rate = Number(video && video.playbackRate);
  return Math.round((Number.isFinite(rate) && rate > 0 ? rate : 1) + 1);
}

function aiMaxSpeculativeRequests() {
  // Speculative lanes follow playback speed, round(rate + 1); capped to keep
  // at least one slot free for urgent playback when concurrency > 1 (urgent
  // requests still bypass local concurrency at concurrency === 1).
  return Math.max(1, Math.min(aiPlaybackLookaheadFloor(), aiMaxConcurrency() - 1));
}

function aiMaxRequestItems() {
  return AI_MAX_REQUEST_ITEMS;
}
