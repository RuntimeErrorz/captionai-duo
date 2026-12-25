// content/cue-indicator.js — Content script.
// Owns loading indicator rendering and cue ingestion dispatch.
"use strict";

function clearPendingTimer() {
  captionSession.pendingIndicatorKey = "";
}

function pendingTranslationScopeKey(gIdx) {
  return YTDS_SHARED.pendingTranslationScopeKey(gIdx, captionSession.semanticGroupToBatch);
}

// Paint "…" synchronously whenever the active AI-translated group has no
// cached translation or visible error yet, keeping the two-line layout stable
// without a 1-line-to-2-line jump or stale previous translation.
function armPendingTranslationIndicator(gIdx) {
  const scopeKey = pendingTranslationScopeKey(gIdx);
  if (!scopeKey) return;
  captionSession.pendingIndicatorKey = scopeKey;
  if (captionSession.activeGroupIdx < 0 || captionSession.activeCueIdx < 0 || !captionSession.cueList ||
      pendingTranslationScopeKey(captionSession.activeGroupIdx) !== scopeKey) {
    captionSession.pendingIndicatorKey = "";
    return;
  }
  if (captionSession.transCache.has(groupKey(captionSession.activeGroupIdx))) {
    captionSession.pendingIndicatorKey = "";
    return;
  }
  const source = sourceForDisplayedCue(
    captionSession.activeCueIdx, captionSession.cueList[captionSession.activeCueIdx]
  );
  setTranslation("…", source, "pending");
}

function onCues(data) {
  if (!captionSession.currentVideoId || data.videoId !== captionSession.currentVideoId) return;
  if (!Number.isInteger(data.nonce) || data.nonce !== captionSession.configNonce) return;
  stopCueRecovery();
  // Sort the original json3 cue timeline before assigning lexical coordinates.
  const nextCueList = sanitizeCueList(data.cues);
  if (!nextCueList) { onNoCues(data); return; }
  nextCueList.sort((a, b) => a.start - b.start);
  computeCueEnds(nextCueList);
  const nextVideoId = data.videoId || captionSession.currentVideoId;
  const nextTrackKind = data.trackKind === "asr" ? "asr"
                      : data.trackKind ? "manual" : "";
  const nextSourceLang = typeof data.sourceLang === "string" &&
    /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8}){0,2}$/.test(data.sourceLang)
    ? data.sourceLang.slice(0, 24) : "";
  const nextTrackId = typeof data.captionTrackId === "string" &&
    /^[A-Za-z0-9._:-]{1,160}$/.test(data.captionTrackId)
    ? data.captionTrackId : "auto";
  if (!nextCueList.length) { onNoCues(data); return; }
  if (typeof rememberCaptionTrackFromCue === "function") {
    rememberCaptionTrackFromCue({
      captionTrackId: nextTrackId,
      sourceLang: nextSourceLang,
      trackKind: nextTrackKind
    });
  }
  const nextSignature = cueTrackFingerprint(
    nextVideoId, nextTrackKind, nextSourceLang, nextTrackId, nextCueList
  );
  if (captionSession.cueTimer && captionSession.cueVideoId === nextVideoId && captionSession.cueTrackSignature === nextSignature) {
    captionSession.duplicateCueEvents++;
    if (captionSession.duplicateCueEvents === 1 || captionSession.duplicateCueEvents % 25 === 0) {
      emitDebug("cues-duplicate-ignored", {
        cueCount: nextCueList.length,
        duplicateCount: captionSession.duplicateCueEvents
      });
    }
    return;
  }
  captionSession.duplicateCueEvents = 0;
  captionSession.cueTrackSignature = nextSignature;
  captionSession.cueList = nextCueList;
  captionSession.cueVideoId = nextVideoId;
  captionSession.cueTrackKind = nextTrackKind;
  captionSession.cueSourceLang = nextSourceLang;
  captionSession.lastDebugCueIdx = -1;
  buildHybridCueGroups(captionSession.cueList);
  if (typeof loadAiTranslationLedger === "function" &&
      !(typeof manualTranslationSelected === "function" && manualTranslationSelected()) &&
      !YTDS_SHARED.isSameLanguage(captionSession.cueSourceLang, settings.targetLang)) {
    loadAiTranslationLedger({ startupGrace: true });
  }
  emitDebug("cues-loaded", {
    cueCount: captionSession.cueList.length,
    trackKind: captionSession.cueTrackKind,
    sourceLang: captionSession.cueSourceLang,
    groupCount: captionSession.sentGroups ? captionSession.sentGroups.length : 0,
    batchCount: captionSession.semanticBatchWindows.length,
    regionCount: captionSession.semanticCommitRegions.length,
    firstCueStartMs: captionSession.cueList.length ? captionSession.cueList[0].start : 0,
    lastCueEndMs: captionSession.cueList.length ? captionSession.cueList[captionSession.cueList.length - 1].end : 0,
    sourceChars: captionSession.cueList.reduce((sum, cue) => sum + String(cue.text || "").length, 0)
  });
  startCueLoop();
}
