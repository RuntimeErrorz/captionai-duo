// Correlate Fetch failures with Chromium's underlying net::ERR_* diagnostics.
"use strict";

const AI_NETWORK_TRACE_HEADER = "X-CaptionAI-Trace";
// Exceeds AI_MAX_TOTAL_TIMEOUT_MS (180s) so long-running requests are never
// evicted from webRequest correlation maps while still in flight.
const AI_NETWORK_DIAGNOSTIC_TTL_MS = 240000;
const aiNetworkTraceByRequest = new Map();
const aiNetworkFailureByTrace = new Map();
const aiNetworkStoppedTraces = new Map();
let aiNetworkTraceSeq = 0;

function cleanAiNetworkTraceId(value) {
  return String(value || "").replace(/[^A-Za-z0-9:_.-]/g, "").slice(0, 160);
}

function aiNetworkAttemptTraceId(requestId, attempt) {
  const seq = ++aiNetworkTraceSeq;
  return cleanAiNetworkTraceId(`${requestId || "ai"}.${Math.max(1, Number(attempt) || 1)}-${seq}`);
}

function pruneAiNetworkDiagnostics(now) {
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
}

// The worker itself ended this request (an early stop or a cancellation).
// Chromium's following net::ERR_* is that close, not a provider failure.
function markAiNetworkTraceStopped(traceId, reason) {
  const id = cleanAiNetworkTraceId(traceId);
  if (id) aiNetworkStoppedTraces.set(id, { reason: String(reason || "stopped").slice(0, 80), timeStamp: Date.now() });
}

function aiNetworkFailureForTrace(traceId) {
  pruneAiNetworkDiagnostics(Date.now());
  return aiNetworkFailureByTrace.get(cleanAiNetworkTraceId(traceId)) || null;
}

function registerAiNetworkDiagnostics() {
  if (!chrome.webRequest || !chrome.webRequest.onBeforeSendHeaders ||
      !chrome.webRequest.onErrorOccurred) return;
  // Only extension-initiated requests (tabId -1) can carry our trace header.
  // Filtering here keeps Chromium from waking the worker for page traffic;
  // host permissions further limit events to the granted AI origins.
  const filter = { urls: ["https://*/*", "http://*/*"], tabId: -1 };
  chrome.webRequest.onBeforeSendHeaders.addListener((details) => {
    const headers = Array.isArray(details.requestHeaders) ? details.requestHeaders : [];
    const traceHeader = headers.find(
      (header) => String(header && header.name || "").toLowerCase() ===
        AI_NETWORK_TRACE_HEADER.toLowerCase()
    );
    const traceId = cleanAiNetworkTraceId(traceHeader && traceHeader.value);
    if (!traceId) return;
    pruneAiNetworkDiagnostics(details.timeStamp);
    aiNetworkTraceByRequest.set(details.requestId, {
      traceId,
      timeStamp: Number(details.timeStamp) || Date.now(),
      url: String(details.url || "")
    });
  }, filter, ["requestHeaders"]);

  chrome.webRequest.onErrorOccurred.addListener((details) => {
    const trace = aiNetworkTraceByRequest.get(details.requestId);
    if (!trace) return;
    aiNetworkTraceByRequest.delete(details.requestId);
    const stopped = aiNetworkStoppedTraces.get(trace.traceId);
    if (stopped) {
      aiNetworkStoppedTraces.delete(trace.traceId);
      appendDebug("background", "ai-network-stopped", {
        traceId: trace.traceId, reason: stopped.reason, error: String(details.error || "")
      });
      return;
    }
    const failure = {
      traceId: trace.traceId,
      error: String(details.error || "net::ERR_FAILED"),
      timeStamp: Number(details.timeStamp) || Date.now(),
      fromCache: !!details.fromCache,
      tabId: Number(details.tabId),
      type: String(details.type || "")
    };
    aiNetworkFailureByTrace.set(trace.traceId, failure);
    appendDebug("background", "ai-network-error", failure);
  }, filter);

  const forget = (details) => {
    const trace = aiNetworkTraceByRequest.get(details.requestId);
    aiNetworkTraceByRequest.delete(details.requestId);
    if (trace) aiNetworkStoppedTraces.delete(trace.traceId);
  };
  if (chrome.webRequest.onCompleted) {
    chrome.webRequest.onCompleted.addListener(forget, filter);
  }
}

registerAiNetworkDiagnostics();
