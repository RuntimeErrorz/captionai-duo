// MAIN-world timedtext transport shared by the source and manual-translation
// track loaders. Proof-bearing URLs never leave this execution world.
(() => {
  "use strict";
  if (window.__ytdsCaptionTrackTransport) return;

  const pageFetch = typeof window.fetch === "function" ? window.fetch.bind(window) : null;
  const SESSION_PARAMS = [
    "pot", "potc", "c", "cver", "cplayer", "cbr", "cbrver", "cos", "cosver", "cplatform"
  ];
  const NAMED_ENTITIES = Object.freeze(Object.assign(Object.create(null), {
    amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " "
  }));

  function isAllowedTimedtext(value) {
    if (typeof YTDS_SHARED !== "undefined" && YTDS_SHARED &&
        typeof YTDS_SHARED.isAllowedTimedtextUrl === "function") {
      return YTDS_SHARED.isAllowedTimedtextUrl(value);
    }
    try {
      const url = new URL(String(value || ""), location.href);
      const host = url.hostname.toLowerCase();
      return url.protocol === "https:" && !url.port &&
        (host === "www.youtube.com" || host === "youtube.com") &&
        url.pathname === "/api/timedtext";
    } catch (_e) { return false; }
  }

  function hasTlang(value) {
    try {
      return new URL(value, location.href).searchParams.has("tlang");
    } catch (_e) {
      return /[?&]tlang=/.test(String(value || ""));
    }
  }

  function trackKindOf(value) {
    try {
      return new URL(value, location.href).searchParams.get("kind") === "asr"
        ? "asr" : "manual";
    } catch (_e) {
      return "manual";
    }
  }

  function sourceLanguageOf(value) {
    try {
      const lang = new URL(value, location.href).searchParams.get("lang") || "";
      return /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8}){0,2}$/.test(lang)
        ? lang.slice(0, 24) : "";
    } catch (_e) {
      return "";
    }
  }

  function vidOfUrl(value, fallback) {
    try {
      return new URL(value, location.href).searchParams.get("v") || String(fallback || "");
    } catch (_e) {
      return String(fallback || "");
    }
  }

  function buildUrl(base) {
    const url = new URL(base, location.href);
    url.searchParams.delete("tlang");
    url.searchParams.set("fmt", "json3");
    return url.toString();
  }

  function hasSessionParams(value) {
    try {
      const params = new URL(value, location.href).searchParams;
      return SESSION_PARAMS.some((name) => params.has(name));
    } catch (_e) { return false; }
  }

  // The player response's baseUrl is signed but may not contain the current
  // session proof. Reuse only missing session parameters from a URL the
  // player actually requested; never replace the target track's signature or
  // language/track selectors.
  function graftSessionParams(base, donor) {
    const target = new URL(base, location.href);
    const source = new URL(donor, location.href);
    for (const name of SESSION_PARAMS) {
      const value = source.searchParams.get(name);
      if (value !== null && !target.searchParams.has(name)) target.searchParams.set(name, value);
    }
    return target.toString();
  }

  function parseJson3(json) {
    const cues = [];
    if (!json || !Array.isArray(json.events)) return cues;
    const finiteNumber = (value) => {
      if (value == null || typeof value === "boolean") return NaN;
      if (typeof value === "string" && value.trim() === "") return NaN;
      const number = Number(value);
      return Number.isFinite(number) ? number : NaN;
    };
    for (const event of json.events) {
      if (!event || !Array.isArray(event.segs)) continue;
      let text = "";
      let offset = 0;
      let lastPartEnd = 0;
      let hasPartEnd = false;
      let contentPartCount = 0;
      const parts = [];
      for (const segment of event.segs) {
        if (!segment || typeof segment.utf8 !== "string") continue;
        text += segment.utf8;
        if (!segment.utf8.trim()) continue;
        const part = { text: segment.utf8 };
        const segmentOffset = finiteNumber(segment.tOffsetMs);
        if (Number.isFinite(segmentOffset) && segmentOffset >= 0) {
          offset = segmentOffset;
          part.offsetMs = segmentOffset;
        } else if (contentPartCount === 0) {
          // JSON3 omits tOffsetMs on the first ASR segment. It starts at the
          // event's tStartMs; leaving it un-timed would discard every later
          // onset in cueReferenceAtoms when it validates the token sequence.
          part.offsetMs = 0;
        }
        const segmentDuration = finiteNumber(segment.tDurationMs);
        if (Number.isFinite(segmentDuration) && segmentDuration >= 0) {
          part.durationMs = segmentDuration;
          lastPartEnd = Math.max(lastPartEnd, offset + segmentDuration);
          hasPartEnd = true;
        }
        parts.push(part);
        contentPartCount++;
      }
      text = text.replace(/\s+/g, " ").trim();
      if (!text) continue;
      const startValue = finiteNumber(event.tStartMs);
      const durationValue = finiteNumber(event.dDurationMs);
      const start = Number.isFinite(startValue) ? Math.max(0, startValue) : 0;
      const dur = Number.isFinite(durationValue) ? Math.max(0, durationValue) : 0;
      cues.push({ start, dur, text,
        lastOff: start + (hasPartEnd ? lastPartEnd : offset), parts });
    }
    return cues;
  }

  function decodeEntities(value) {
    const text = String(value || "").replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, "");
    return text.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (all, dec, hex, named) => {
      if (dec !== undefined) {
        const code = parseInt(dec, 10);
        return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
      }
      if (hex !== undefined) {
        const code = parseInt(hex, 16);
        return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
      }
      const mapped = NAMED_ENTITIES[String(named).toLowerCase()];
      return mapped !== undefined ? mapped : all;
    }).replace(/\s+/g, " ").trim();
  }

  function timestampMs(value) {
    const rawParts = String(value || "").trim().replace(",", ".").split(":");
    if ((rawParts.length !== 2 && rawParts.length !== 3) ||
        rawParts.some((part) => !part.trim() || /^-/.test(part.trim()))) {
      return NaN;
    }
    const parts = rawParts.map(Number);
    if (parts.some((part) => !Number.isFinite(part) || part < 0)) {
      return NaN;
    }
    return Math.round((parts.length === 3
      ? parts[0] * 3600 + parts[1] * 60 + parts[2]
      : parts[0] * 60 + parts[1]) * 1000);
  }

  function attributeValue(attributes, name) {
    const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*["']([^"']*)["']`, "i").exec(attributes || "");
    return match ? match[1] : "";
  }

  function parseVtt(text) {
    const cues = [];
    const lines = String(text || "").replace(/^\uFEFF/, "").split(/\r?\n/);
    for (let index = 0; index < lines.length; index++) {
      const timing = /^(\S+)\s+-->\s+(\S+)/.exec(lines[index].trim());
      if (!timing) continue;
      const start = timestampMs(timing[1]);
      const end = timestampMs(timing[2]);
      if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
      const parts = [];
      for (index++; index < lines.length && lines[index].trim(); index++) parts.push(lines[index]);
      const value = decodeEntities(parts.join(" "));
      if (value) cues.push({ start, dur: end - start, text: value, lastOff: start });
    }
    return cues;
  }

  function parseXml(text) {
    const cues = [];
    const source = String(text || "");
    const add = (attributes, value, seconds) => {
      const startValue = attributeValue(attributes, seconds ? "start" : "t").trim();
      if (!startValue) return;
      const durationValue = attributeValue(attributes, seconds ? "dur" : "d").trim();
      const scale = seconds ? 1000 : 1;
      const start = Number(startValue) * scale;
      const duration = durationValue ? Number(durationValue) * scale : 0;
      const cueText = decodeEntities(value);
      if (cueText && Number.isFinite(start) && start >= 0) {
        cues.push({
          start: Math.round(start),
          dur: Number.isFinite(duration) ? Math.max(0, Math.round(duration)) : 0,
          text: cueText,
          lastOff: Math.round(start)
        });
      }
    };
    let match;
    const textPattern = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;
    while ((match = textPattern.exec(source))) add(match[1], match[2], true);
    if (cues.length) return cues;
    const paragraphPattern = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
    while ((match = paragraphPattern.exec(source))) add(match[1], match[2], false);
    return cues;
  }

  function parseCaptionResponse(value) {
    if (value && typeof value === "object") return parseJson3(value);
    const text = String(value || "").trim();
    if (!text) return [];
    try {
      const cues = parseJson3(JSON.parse(text));
      if (cues.length) return cues;
    } catch (_e) { /* XML/VTT response */ }
    if (/^WEBVTT(?:\s|$)/i.test(text)) return parseVtt(text);
    if (/^\s*</.test(text)) return parseXml(text);
    return parseVtt(text);
  }

  async function xhrResponseText(xhr) {
    const type = String(xhr && xhr.responseType || "");
    if (!type || type === "text") return xhr.responseText || "";
    if (type === "json") return xhr.response == null ? "" : JSON.stringify(xhr.response);
    if (type === "blob" && xhr.response && typeof xhr.response.text === "function") {
      return xhr.response.text();
    }
    if (type === "arraybuffer" && xhr.response && typeof TextDecoder === "function") {
      return new TextDecoder().decode(new Uint8Array(xhr.response));
    }
    if (type === "document" && xhr.responseXML && typeof XMLSerializer === "function") {
      return new XMLSerializer().serializeToString(xhr.responseXML);
    }
    return "";
  }

  async function fetchJson3(url, markInternal) {
    if (!pageFetch) throw new Error("fetch unavailable");
    if (!isAllowedTimedtext(url)) throw new Error("timedtext url not allowed");
    if (typeof markInternal === "function") markInternal(url);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const response = await pageFetch(url, {
        method: "GET", credentials: "include", signal: controller.signal
      });
      if (!response.ok) throw new Error("timedtext http " + response.status);
      const text = await response.text();
      if (!text) throw new Error("timedtext empty body");
      try { return JSON.parse(text); } catch (_e) { return text; }
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchCaptionCues(base, donor, markInternal) {
    const url = donor
      ? buildUrl(graftSessionParams(base, donor)) : buildUrl(base);
    const response = await fetchJson3(url, markInternal);
    const cues = parseCaptionResponse(response);
    if (!cues.length) throw new Error("timedtext contained no cues");
    return { cues, usedSession: !!donor };
  }

  Object.defineProperty(window, "__ytdsCaptionTrackTransport", {
    value: Object.freeze({
      graftSessionParams, hasSessionParams, parseJson3, parseCaptionResponse,
      fetchCaptionCues, xhrResponseText,
      hasTlang, trackKindOf, sourceLanguageOf, vidOfUrl
    }),
    writable: false, enumerable: false, configurable: false
  });
})();
