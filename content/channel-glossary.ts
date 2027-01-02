// Channel + cross-channel topic glossary loader and automatic per-video
// AI glossary distillation scheduler in the content runtime.
import {
  AI_CHANNEL_GLOSSARY_STORE_KEY,
  AI_TOPIC_GLOSSARY_STORE_KEY,
  buildEffectiveGlossary,
  channelGlossaryFingerprint,
  normalizeChannelGlossaryStore,
  normalizeChannelId,
  normalizeTopicGlossaryStore
} from "../shared/context-metadata.ts";
import { isSameLanguage } from "../shared/core.ts";
import { ensureDomFallbackVideoMetadata, manualTranslationSelected } from "./bridge.ts";
import { emitDebug } from "./diagnostics.ts";
import { mergeCueTexts } from "./display.ts";
import { groupKey } from "./semantic.ts";
import { captionSession } from "./session.ts";
import {
  extensionContextAlive,
  restartAiTranslationSession,
  sendRuntimeMessage,
  settings
} from "./state-ui.ts";

const AUTO_DISTILL_MIN_UNITS = 8;
const MANUAL_DISTILL_MIN_UNITS = 3;
const AUTO_DISTILL_IDLE_DELAY_MS = 6000;
const DISTILL_MAX_SAMPLES = 140;
const DISTILL_MAX_SAMPLE_CHARS = 14000;

export function clearActiveChannelGlossary(): void {
  captionSession.glossaryLoadSerial = (Number(captionSession.glossaryLoadSerial) || 0) + 1;
  if (captionSession.autoDistillTimer) {
    clearTimeout(captionSession.autoDistillTimer);
    captionSession.autoDistillTimer = null;
  }
  captionSession.autoDistilledKey = "";
  captionSession.channelGlossary = [];
  captionSession.channelGlossaryFingerprint = "";
}

export async function refreshActiveChannelGlossary(
  channelIdValue?: unknown,
  reason = "metadata",
  options?: { allowRestart?: boolean }
): Promise<boolean> {
  const allowRestart = !options || options.allowRestart !== false;
  const channelId = normalizeChannelId(
    channelIdValue != null
      ? channelIdValue
      : (captionSession.videoMetadata && captionSession.videoMetadata.channelId)
  );
  const serial = (Number(captionSession.glossaryLoadSerial) || 0) + 1;
  captionSession.glossaryLoadSerial = serial;
  const videoIdAtStart = String(captionSession.currentVideoId || "");
  if (!extensionContextAlive() || typeof chrome === "undefined" || !chrome.storage || !chrome.storage.local) {
    return false;
  }
  try {
    const got = await chrome.storage.local.get({
      [AI_CHANNEL_GLOSSARY_STORE_KEY]: {},
      [AI_TOPIC_GLOSSARY_STORE_KEY]: {}
    }) as Record<string, unknown>;
    if (serial !== captionSession.glossaryLoadSerial) return false;
    if (String(captionSession.currentVideoId || "") !== videoIdAtStart) return false;
    const activeChannelId = normalizeChannelId(
      captionSession.videoMetadata && captionSession.videoMetadata.channelId
    );
    if (channelId && activeChannelId && activeChannelId !== channelId) return false;

    const channelStore = normalizeChannelGlossaryStore(got && got[AI_CHANNEL_GLOSSARY_STORE_KEY]);
    const topicStore = normalizeTopicGlossaryStore(got && got[AI_TOPIC_GLOSSARY_STORE_KEY]);
    const channelEntries = channelId && channelStore[channelId] ? channelStore[channelId].entries : [];
    const effective = buildEffectiveGlossary(channelEntries, topicStore, captionSession.videoMetadata);
    const nextEntries = effective.entries;
    const nextFp = channelGlossaryFingerprint(nextEntries);
    const prevFp = String(captionSession.channelGlossaryFingerprint || "");
    captionSession.channelGlossary = nextEntries;
    captionSession.channelGlossaryFingerprint = nextFp;
    if (nextFp !== prevFp) {
      emitDebug("channel-glossary-loaded", {
        reason,
        channelId,
        entryCount: nextEntries.length,
        channelCount: channelEntries.length,
        matchedTopics: effective.matchedTopics,
        fingerprint: nextFp
      });
      const translationStarted =
        captionSession.transCache.size > 0 ||
        captionSession.semanticRequestMeta.size > 0 ||
        !!captionSession.ledger;
      if (allowRestart && settings.enabled && captionSession.cueList &&
          captionSession.cueList.length && translationStarted) {
        restartAiTranslationSession(`channel-glossary-${reason}`);
      }
      return true;
    }
    return false;
  } catch (_e) {
    return false;
  }
}

export function collectGlossarySamples(
  maxSamples = DISTILL_MAX_SAMPLES,
  maxChars = DISTILL_MAX_SAMPLE_CHARS
): Array<{
  source: string;
  translation: string;
}> {
  const groups = captionSession.sentGroups;
  if (!Array.isArray(groups) || !groups.length) return [];
  const units: Array<{ source: string; translation: string }> = [];
  let g = 0;
  while (g < groups.length) {
    const key = groupKey(g);
    const translation = captionSession.transCache.get(key) || "";
    const unitId = captionSession.semanticUnitCache.get(key) || "";
    if (!translation || !unitId) { g++; continue; }
    const cachedSource = (captionSession.semanticSourceCache &&
      captionSession.semanticSourceCache.get(key)) || "";
    const parts = [groups[g]];
    g++;
    while (g < groups.length && captionSession.semanticUnitCache.get(groupKey(g)) === unitId) {
      parts.push(groups[g]);
      g++;
    }
    const source = cachedSource || (typeof mergeCueTexts === "function"
      ? mergeCueTexts(parts) : parts.map((p) => p.text).join(" "));
    if (source && translation) units.push({ source, translation });
  }
  if (!units.length) return [];

  const pickEven = (count: number) => {
    if (units.length <= count) return units.slice();
    if (count <= 1) return [units[0]];
    const picked: Array<{ source: string; translation: string }> = [];
    const step = (units.length - 1) / (count - 1);
    for (let i = 0; i < count; i++) {
      picked.push(units[Math.min(units.length - 1, Math.round(i * step))]);
    }
    return picked;
  };

  let sampled = pickEven(maxSamples);
  const sampleCost = (s: { source: string; translation: string }) =>
    Math.min(240, s.source.length) + Math.min(240, s.translation.length) + 8;
  const totalChars = sampled.reduce((sum, s) => sum + sampleCost(s), 0);
  if (maxChars > 0 && totalChars > maxChars && sampled.length > 1) {
    const estCount = Math.max(1, Math.floor(sampled.length * (maxChars / totalChars)));
    sampled = pickEven(estCount);
  }
  return sampled;
}

export function triggerGlossaryDistillation(force = false): Promise<Record<string, unknown>> {
  if (typeof ensureDomFallbackVideoMetadata === "function") {
    ensureDomFallbackVideoMetadata();
  }
  const videoId = String(captionSession.cueVideoId || captionSession.currentVideoId || "");
  const meta = captionSession.videoMetadata;
  const channelId = normalizeChannelId(meta && meta.channelId);
  if (!videoId || !channelId) {
    return Promise.resolve({ ok: false, reason: "nochannel" });
  }
  if (isSameLanguage(captionSession.cueSourceLang, settings.targetLang)) {
    return Promise.resolve({ ok: false, reason: "samelang" });
  }
  const minUnits = force ? MANUAL_DISTILL_MIN_UNITS : AUTO_DISTILL_MIN_UNITS;
  const samples = collectGlossarySamples(DISTILL_MAX_SAMPLES);
  if (samples.length < minUnits) {
    return Promise.resolve({ ok: false, reason: "notenough", count: samples.length, min: minUnits });
  }
  const distillKey = `${videoId}:${settings.targetLang}`;
  if (!force && captionSession.autoDistilledKey === distillKey) {
    return Promise.resolve({ ok: true, skipped: "already-scheduled" });
  }
  captionSession.autoDistilledKey = distillKey;

  return new Promise((resolve) => {
    const sent = sendRuntimeMessage({
      type: "distillGlossary",
      videoId,
      channelId,
      channelName: String((meta && meta.channelName) || channelId),
      targetLang: settings.targetLang,
      sourceLang: captionSession.cueSourceLang,
      videoMetadata: meta,
      samples,
      force,
      debug: !!settings.debugEnabled
    }, (resp, runtimeError) => {
      if (runtimeError || !resp || typeof resp !== "object") {
        resolve({ ok: false, reason: "failed" });
        return;
      }
      resolve(resp as Record<string, unknown>);
    });
    if (!sent) resolve({ ok: false, reason: "failed" });
  });
}

// True only when every semantic atom in the current video has been committed.
// Ensures QA distillation inspects the full video (start/middle/end) and never
// spends an extra RPD on videos abandoned midway.
export function isFullVideoTranslated(): boolean {
  const groups = captionSession.sentGroups;
  if (!Array.isArray(groups) || !groups.length) return false;
  if (captionSession.transCache.size < groups.length ||
      captionSession.semanticUnitCache.size < groups.length) {
    return false;
  }
  for (let g = 0; g < groups.length; g++) {
    const key = groupKey(g);
    if (!captionSession.transCache.get(key) || !captionSession.semanticUnitCache.get(key)) {
      return false;
    }
  }
  return true;
}

export function maybeScheduleAutoGlossaryDistill(): void {
  if (!settings.enabled || settings.autoGlossaryEnabled !== true) return;
  if (typeof manualTranslationSelected === "function" && manualTranslationSelected()) return;
  if (isSameLanguage(captionSession.cueSourceLang, settings.targetLang)) return;
  const videoId = String(captionSession.cueVideoId || captionSession.currentVideoId || "");
  if (!videoId) return;
  const distillKey = `${videoId}:${settings.targetLang}`;
  if (captionSession.autoDistilledKey === distillKey || captionSession.autoDistillTimer) return;
  if (!isFullVideoTranslated()) return;
  if (collectGlossarySamples(AUTO_DISTILL_MIN_UNITS).length < AUTO_DISTILL_MIN_UNITS) return;
  captionSession.autoDistillTimer = setTimeout(() => {
    captionSession.autoDistillTimer = null;
    if (!settings.enabled || settings.autoGlossaryEnabled !== true) return;
    if (String(captionSession.cueVideoId || captionSession.currentVideoId || "") !== videoId) return;
    if (!isFullVideoTranslated()) return;
    void triggerGlossaryDistillation(false);
  }, AUTO_DISTILL_IDLE_DELAY_MS);
}
