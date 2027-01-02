// content/cue-indicator.ts — Content script.
// Owns loading indicator rendering and cue ingestion dispatch.
import { pendingTranslationScopeKey as sharedPendingTranslationScopeKey } from "../shared/commit-state.ts";
import { isSameLanguage } from "../shared/core.ts";
import { computeCueEnds } from "./display.ts";
import { manualTranslationSelected, onNoCues, rememberCaptionTrackFromCue } from "./bridge.ts";
import { sourceForDisplayedCue, startCueLoop } from "./cue-playback.ts";
import { stopCueRecovery } from "./cue-recovery.ts";
import { emitDebug } from "./diagnostics.ts";
import { buildHybridCueGroups, cueTrackFingerprint, groupKey } from "./semantic.ts";
import { captionSession } from "./session.ts";
import { sanitizeCueList, setTranslation, settings } from "./state-ui.ts";
import { loadAiTranslationLedger } from "./translation-ledger.ts";
import { notifyTranscriptDataChanged } from "./transcript-sidebar.ts";

export function pendingTranslationScopeKey(gIdx: number): string {
  return sharedPendingTranslationScopeKey(gIdx, captionSession.semanticGroupToBatch);
}

// Paint "…" synchronously whenever the active AI-translated group has no
// cached translation or visible error yet, keeping the two-line layout stable
// without a 1-line-to-2-line jump or stale previous translation.
export function armPendingTranslationIndicator(gIdx: number): void {
  const scopeKey = pendingTranslationScopeKey(gIdx);
  if (!scopeKey) return;
  if (captionSession.activeGroupIdx < 0 || captionSession.activeCueIdx < 0 || !captionSession.cueList ||
      pendingTranslationScopeKey(captionSession.activeGroupIdx) !== scopeKey) {
    return;
  }
  if (captionSession.transCache.has(groupKey(captionSession.activeGroupIdx))) return;
  const source = sourceForDisplayedCue(
    captionSession.activeCueIdx, captionSession.cueList[captionSession.activeCueIdx]
  );
  setTranslation("…", source, "pending");
}

export interface IncomingCuesMessage {
  videoId?: unknown;
  nonce?: unknown;
  cues?: unknown;
  trackKind?: unknown;
  sourceLang?: unknown;
  captionTrackId?: unknown;
  reason?: unknown;
  detail?: unknown;
  requestFreshSource?: unknown;
}

export function onCues(data: IncomingCuesMessage): void {
  if (!captionSession.currentVideoId || data.videoId !== captionSession.currentVideoId) return;
  if (typeof data.nonce !== "number" || !Number.isInteger(data.nonce) ||
      data.nonce !== captionSession.configNonce) return;
  stopCueRecovery();
  captionSession.liveStreamUnsupported = false;
  // Sort the original json3 cue timeline before assigning lexical coordinates.
  const nextCueList = sanitizeCueList(data.cues);
  if (!nextCueList) { onNoCues(data); return; }
  nextCueList.sort((a, b) => a.start - b.start);
  computeCueEnds(nextCueList);
  const nextVideoId = String(data.videoId || captionSession.currentVideoId);
  const nextTrackKind = data.trackKind === "asr" ? "asr"
                      : data.trackKind ? "manual" : "";
  const nextSourceLang = typeof data.sourceLang === "string" &&
    /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8}){0,2}$/.test(data.sourceLang)
    ? data.sourceLang.slice(0, 24) : "";
  const nextTrackId = typeof data.captionTrackId === "string" &&
    /^[A-Za-z0-9._:-]{1,160}$/.test(data.captionTrackId)
    ? data.captionTrackId : "auto";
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
  if (captionSession.cueTimer && captionSession.cueVideoId === nextVideoId &&
      captionSession.cueTrackSignature === nextSignature) {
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
  if (typeof notifyTranscriptDataChanged === "function") notifyTranscriptDataChanged(true);
  if (typeof loadAiTranslationLedger === "function" &&
      !(typeof manualTranslationSelected === "function" && manualTranslationSelected()) &&
      !isSameLanguage(captionSession.cueSourceLang, settings.targetLang)) {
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
