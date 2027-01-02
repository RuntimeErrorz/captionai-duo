// inject/network-hooks.ts — MAIN world.
// Hooks XMLHttpRequest, fetch, and Resource Timing to observe the YouTube player's
// /api/timedtext requests without disturbing the page.

import { xhrResponseText } from "./track-transport.ts";

let installed = false;

export interface NetworkHookResponseMeta {
  transport: string;
  method: string;
  status: number;
  contentType: string;
  elapsedMs: number;
}

export interface NetworkHookHandlers {
  isTimedtext?: (url: string) => boolean;
  isInternalTimedtext?: (url: string) => boolean;
  noteTimedtext?: (url: string, playerTransport: boolean, meta: { transport: string; method: string }) => boolean;
  getSourceRevision?: () => number;
  consumePlayerTimedtext?: (url: string, text: string, revision: number, meta: NetworkHookResponseMeta) => void;
  playerResponseUnavailable?: (url: string, revision: number, transientAbort?: boolean) => void;
}

function normalizeUrlInput(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const obj = value as { url?: unknown; href?: unknown; toString?: () => string };
    if (typeof obj.url === "string") return obj.url;
    if (typeof obj.href === "string") return obj.href;
    if (typeof obj.toString === "function" && obj.toString !== Object.prototype.toString) {
      try {
        const text = String(obj.toString());
        if (text && text !== "[object Object]") return text;
      } catch (_e) { /* ignore */ }
    }
  }
  return "";
}

export function install(handlers: NetworkHookHandlers): void {
  if (installed) return;
  installed = true;
  const isTimedtext = handlers && handlers.isTimedtext;
  const isInternalTimedtext = handlers && handlers.isInternalTimedtext;
  const noteTimedtext = handlers && handlers.noteTimedtext;
  const getSourceRevision = handlers && handlers.getSourceRevision;
  const consumePlayerTimedtext = handlers && handlers.consumePlayerTimedtext;
  const playerResponseUnavailable = handlers && handlers.playerResponseUnavailable;
  const xhrMeta = new WeakMap<XMLHttpRequest, { url: string; method: string }>();

  // ---- hook XMLHttpRequest --------------------------------------------------
  try {
    const XHR = XMLHttpRequest.prototype;
    const origOpen = XHR.open;
    const origSend = XHR.send;

    XHR.open = function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
      try {
        xhrMeta.set(this, {
          url: normalizeUrlInput(url),
          method: String(method || "GET").toUpperCase()
        });
      } catch (_e) { /* ignore */ }
      return (origOpen as (...args: unknown[]) => void).apply(this, [method, url, ...rest]);
    } as typeof XHR.open;

    XHR.send = function (this: XMLHttpRequest, ...args: unknown[]) {
      let url = "";
      let watchesPlayerResponse = false;
      let revision = 0;
      try {
        const meta = xhrMeta.get(this);
        url = meta ? meta.url : "";
        const method = (meta && meta.method) || "GET";
        if (url && method !== "HEAD" && method !== "OPTIONS" &&
            isTimedtext && isTimedtext(url) && (!isInternalTimedtext || !isInternalTimedtext(url))) {
          const startedAt = Date.now();
          watchesPlayerResponse = noteTimedtext ? noteTimedtext(url, true, { transport: "xhr", method }) : false;
          revision = getSourceRevision ? getSourceRevision() : 0;
          if (watchesPlayerResponse && typeof this.addEventListener === "function") {
            const onLoadEnd = () => {
              try {
                const responseMeta: NetworkHookResponseMeta = {
                  transport: "xhr",
                  method,
                  status: Number(this.status) || 0,
                  contentType: typeof this.getResponseHeader === "function"
                    ? this.getResponseHeader("content-type") || "" : "",
                  elapsedMs: Date.now() - startedAt
                };
                const responsePromise = Promise.resolve(xhrResponseText(this));
                responsePromise.then(
                  (text) => {
                    try {
                      if (consumePlayerTimedtext) consumePlayerTimedtext(String(url), text, revision, responseMeta);
                    } catch (_e) { /* never throw */ }
                  },
                  () => {
                    try {
                      if (playerResponseUnavailable) playerResponseUnavailable(String(url), revision);
                    } catch (_e) { /* never throw */ }
                  }
                );
              } catch (_e) {
                try {
                  if (playerResponseUnavailable) playerResponseUnavailable(String(url), revision);
                } catch (_err) { /* never throw */ }
              }
            };
            this.addEventListener("loadend", onLoadEnd, { once: true });
            try {
              return (origSend as (...sendArgs: unknown[]) => void).apply(this, args);
            } catch (err) {
              if (typeof this.removeEventListener === "function") {
                try { this.removeEventListener("loadend", onLoadEnd); } catch (_e) { /* ignore */ }
              }
              if (playerResponseUnavailable) {
                try { playerResponseUnavailable(String(url), revision, false); } catch (_e) { /* ignore */ }
              }
              throw err;
            }
          } else if (watchesPlayerResponse) {
            if (playerResponseUnavailable) playerResponseUnavailable(String(url), revision);
          }
        }
      } catch (_e) { /* ignore */ }
      try {
        return (origSend as (...sendArgs: unknown[]) => void).apply(this, args);
      } catch (err) {
        if (watchesPlayerResponse && playerResponseUnavailable) {
          try { playerResponseUnavailable(String(url), revision, false); } catch (_e) { /* ignore */ }
        }
        throw err;
      }
    };
  } catch (_e) { /* never throw */ }

  // ---- hook fetch -----------------------------------------------------------
  try {
    const origFetch = window.fetch;
    if (typeof origFetch === "function") {
      window.fetch = function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
        let url = "";
        let watchesPlayerResponse = false;
        let revision = 0;
        let method = "GET";
        let startedAt = 0;
        const signal = (init && init.signal) ||
          (input && typeof input === "object" && "signal" in input ? (input as Request).signal : null);
        const isTransientAbort = (err: unknown): boolean =>
          !!(signal && signal.aborted) ||
          !!(err && typeof err === "object" && (err as { name?: string }).name === "AbortError");
        try {
          url = normalizeUrlInput(input);
          if (url && isTimedtext && isTimedtext(url) &&
              (!isInternalTimedtext || !isInternalTimedtext(url))) {
            if (input && typeof input === "object" && "method" in input && typeof input.method === "string" && input.method) {
              method = String(input.method).toUpperCase();
            }
            if (init && init.method) method = String(init.method).toUpperCase();
            if (method !== "HEAD" && method !== "OPTIONS") {
              startedAt = Date.now();
              watchesPlayerResponse = noteTimedtext ? noteTimedtext(url, true, { transport: "fetch", method }) : false;
              revision = getSourceRevision ? getSourceRevision() : 0;
            }
          }
        } catch (_e) { /* ignore */ }
        let result: Promise<Response>;
        try {
          result = origFetch.call(this, input, init);
        } catch (err) {
          if (watchesPlayerResponse && playerResponseUnavailable) {
            try { playerResponseUnavailable(String(url), revision, false); } catch (_e) { /* ignore */ }
          }
          throw err;
        }
        if (watchesPlayerResponse) {
          const thenable = result && typeof result.then === "function"
            ? result : Promise.resolve(result);
          thenable.then((response) => {
            try {
              if (!response || typeof response.clone !== "function") {
                if (playerResponseUnavailable) playerResponseUnavailable(String(url), revision);
                return;
              }
              response.clone().text().then(
                (text) => {
                  try {
                    if (consumePlayerTimedtext) {
                      consumePlayerTimedtext(String(url), text, revision, {
                        transport: "fetch",
                        method,
                        status: Number(response.status) || 0,
                        contentType: response.headers && typeof response.headers.get === "function"
                          ? response.headers.get("content-type") || "" : "",
                        elapsedMs: Date.now() - startedAt
                      });
                    }
                  } catch (_e) { /* never throw */ }
                },
                (err: unknown) => {
                  try {
                    if (playerResponseUnavailable) {
                      playerResponseUnavailable(String(url), revision, isTransientAbort(err));
                    }
                  } catch (_e) { /* never throw */ }
                }
              );
            } catch (_e) {
              try {
                if (playerResponseUnavailable) playerResponseUnavailable(String(url), revision, false);
              } catch (_err) { /* never throw */ }
            }
          }, (err: unknown) => {
            try {
              if (playerResponseUnavailable) {
                playerResponseUnavailable(String(url), revision, isTransientAbort(err));
              }
            } catch (_e) { /* never throw */ }
          });
        }
        return result;
      };
    }
  } catch (_e) { /* never throw */ }

  // ---- robust capture via Resource Timing ----------------------------------
  try {
    const scan = (entries: PerformanceEntryList) => {
      for (const e of entries) {
        if (e && typeof e.name === "string" && isTimedtext && isTimedtext(e.name)) {
          if (noteTimedtext) noteTimedtext(e.name, false, { transport: "resource", method: "GET" });
        }
      }
    };
    let observed = false;
    if (typeof PerformanceObserver === "function") {
      try {
        const po = new PerformanceObserver((list) => {
          try { scan(list.getEntries()); } catch (_e) { /* ignore */ }
        });
        po.observe({ type: "resource", buffered: true });
        observed = true;
      } catch (_e) { /* fall back to getEntriesByType */ }
    }
    if (!observed) {
      try { scan(performance.getEntriesByType("resource")); } catch (_e) { /* ignore */ }
    }
  } catch (_e) { /* never throw */ }
}
