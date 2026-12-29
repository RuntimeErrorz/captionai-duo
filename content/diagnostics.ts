// Versioned content-runtime diagnostic envelope and session correlation.
import { sanitizeDiagnosticValue } from "../shared/diagnostics.ts";
import { contentHooks } from "./dom-hooks.ts";
import { captionSession } from "./session.ts";
import { getVideo, sendRuntimeMessage, settings } from "./state-ui.ts";
import type { ContentDiagnosticContext } from "./types.ts";

let contentDebugSequence = 0;
let contentDebugContextProvider: (() => ContentDiagnosticContext | null) | null = null;

export function setContentDebugContextProvider(
  provider: (() => ContentDiagnosticContext | null) | null
): void {
  contentDebugContextProvider = typeof provider === "function" ? provider : null;
}

function emitDebugCore(event: string, data?: Record<string, unknown>): void {
  if (!settings.debugEnabled) return;
  try {
    const session = contentDebugContextProvider ? contentDebugContextProvider() : null;
    const rawVal = data && typeof data === "object" ? data.videoTimeMs : null;
    const rawTime = rawVal != null && typeof rawVal !== "boolean" &&
      !(typeof rawVal === "string" && rawVal.trim() === "")
      ? Number(rawVal) : NaN;
    const video = getVideo();
    const payload = Object.assign({}, data || {}, {
      protocolVersion: 1,
      sequence: ++contentDebugSequence,
      session,
      videoId: captionSession.cueVideoId || captionSession.currentVideoId || "",
      videoTimeMs: Number.isFinite(rawTime)
        ? Math.round(rawTime)
        : Math.round(((video && video.currentTime) || 0) * 1000)
    });
    sendRuntimeMessage({
      type: "debugLog",
      scope: "content",
      event,
      data: sanitizeDiagnosticValue(payload)
    });
  } catch (_e) { /* diagnostics must never affect playback */ }
}

export function emitDebug(event: string, data?: Record<string, unknown>): void {
  if (contentHooks.emitDebug) {
    contentHooks.emitDebug(emitDebugCore, event, data);
    return;
  }
  emitDebugCore(event, data);
}
