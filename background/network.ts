// Correlate Fetch failures with Chromium's underlying net::ERR_* diagnostics.

import { appendDebug } from "./state.ts";

export const AI_NETWORK_TRACE_HEADER = "X-CaptionAI-Trace";
// Exceeds AI_MAX_TOTAL_TIMEOUT_MS (180s) so long-running requests are never
// evicted from webRequest correlation maps while still in flight.
export const AI_NETWORK_DIAGNOSTIC_TTL_MS = 240000;

export interface AiNetworkFailure {
  traceId: string;
  error: string;
  timeStamp: number;
  fromCache: boolean;
  tabId: number;
  type: string;
}

const aiNetworkTraceByRequest = new Map<string, { traceId: string; timeStamp: number }>();
const aiNetworkFailureByTrace = new Map<string, AiNetworkFailure>();
const aiNetworkStoppedTraces = new Map<string, { reason: string; timeStamp: number }>();
const aiNetworkQuietTraces = new Map<string, number>();
let aiNetworkTraceSeq = 0;

export function cleanAiNetworkTraceId(value: unknown): string {
  return String(value || "").replace(/[^A-Za-z0-9:_.-]/g, "").slice(0, 160);
}

export function aiNetworkAttemptTraceId(requestId: unknown, attempt: unknown): string {
  const seq = ++aiNetworkTraceSeq;
  return cleanAiNetworkTraceId(`${requestId || "ai"}.${Math.max(1, Number(attempt) || 1)}-${seq}`);
}

function pruneAiNetworkDiagnostics(now: number): void {
  const cutoff = (Number(now) || Date.now()) - AI_NETWORK_DIAGNOSTIC_TTL_MS;
  for (const [key, value] of aiNetworkTraceByRequest) {
    if (!value || value.timeStamp < cutoff) aiNetworkTraceByRequest.delete(key);
  }
  for (const [key, value] of aiNetworkFailureByTrace) {
    if (!value || value.timeStamp < cutoff) aiNetworkFailureByTrace.delete(key);
  }
  for (const [key, value] of aiNetworkStoppedTraces) {
    if (!value || value.timeStamp < cutoff) aiNetworkStoppedTraces.delete(key);
  }
  for (const [key, ts] of aiNetworkQuietTraces) {
    if (!ts || ts < cutoff) aiNetworkQuietTraces.delete(key);
  }
}

export function markAiNetworkTraceQuiet(traceId: unknown): void {
  const id = cleanAiNetworkTraceId(traceId);
  if (id) aiNetworkQuietTraces.set(id, Date.now());
}

// The worker itself ended this request (an early stop or a cancellation).
// Chromium's following net::ERR_* is that close, not a provider failure.
export function markAiNetworkTraceStopped(traceId: unknown, reason: unknown): void {
  const id = cleanAiNetworkTraceId(traceId);
  if (id) {
    aiNetworkStoppedTraces.set(id, {
      reason: String(reason || "stopped").slice(0, 80),
      timeStamp: Date.now()
    });
  }
}

export function aiNetworkFailureForTrace(traceId: unknown): AiNetworkFailure | null {
  pruneAiNetworkDiagnostics(Date.now());
  return aiNetworkFailureByTrace.get(cleanAiNetworkTraceId(traceId)) || null;
}

export function registerAiNetworkDiagnostics(): void {
  if (!chrome.webRequest || !chrome.webRequest.onBeforeSendHeaders ||
      !chrome.webRequest.onErrorOccurred) return;
  // Only extension-initiated requests (tabId -1) can carry our trace header.
  // Filtering here keeps Chromium from waking the worker for page traffic;
  // host permissions further limit events to the granted AI origins.
  const filter: chrome.webRequest.RequestFilter = { urls: ["https://*/*", "http://*/*"], tabId: -1 };
  chrome.webRequest.onBeforeSendHeaders.addListener((details) => {
    const headers = Array.isArray(details.requestHeaders) ? details.requestHeaders : [];
    const traceHeader = headers.find(
      (header) => String((header && header.name) || "").toLowerCase() ===
        AI_NETWORK_TRACE_HEADER.toLowerCase()
    );
    const traceId = cleanAiNetworkTraceId(traceHeader && traceHeader.value);
    if (!traceId) return;
    pruneAiNetworkDiagnostics(details.timeStamp);
    aiNetworkTraceByRequest.set(details.requestId, {
      traceId,
      timeStamp: Number(details.timeStamp) || Date.now()
    });
  }, filter, ["requestHeaders"]);

  chrome.webRequest.onErrorOccurred.addListener((details) => {
    const trace = aiNetworkTraceByRequest.get(details.requestId);
    if (!trace) return;
    aiNetworkTraceByRequest.delete(details.requestId);
    const quiet = aiNetworkQuietTraces.has(trace.traceId);
    aiNetworkQuietTraces.delete(trace.traceId);
    const stopped = aiNetworkStoppedTraces.get(trace.traceId);
    if (stopped) {
      aiNetworkStoppedTraces.delete(trace.traceId);
      if (!quiet) {
        appendDebug("background", "ai-network-stopped", {
          traceId: trace.traceId, reason: stopped.reason, error: String(details.error || "")
        });
      }
      return;
    }
    const failure: AiNetworkFailure = {
      traceId: trace.traceId,
      error: String(details.error || "net::ERR_FAILED"),
      timeStamp: Number(details.timeStamp) || Date.now(),
      fromCache: !!details.fromCache,
      tabId: Number(details.tabId),
      type: String(details.type || "")
    };
    aiNetworkFailureByTrace.set(trace.traceId, failure);
    if (!quiet) appendDebug("background", "ai-network-error", failure);
  }, filter);

  const forget = (details: { requestId: string }) => {
    const trace = aiNetworkTraceByRequest.get(details.requestId);
    aiNetworkTraceByRequest.delete(details.requestId);
    if (trace) {
      aiNetworkStoppedTraces.delete(trace.traceId);
      aiNetworkQuietTraces.delete(trace.traceId);
    }
  };
  if (chrome.webRequest.onCompleted) {
    chrome.webRequest.onCompleted.addListener(forget, filter);
  }
}

registerAiNetworkDiagnostics();
