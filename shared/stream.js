// Small runtime helpers for causal cue groups and SSE framing.
(() => {
  "use strict";
  if (globalThis.YTDS_SHARED) return;
  const internal = globalThis["__captionAiDuoSharedModulesV1__"];
  if (!internal) throw new Error("CaptionAI shared modules loaded out of order");

  function causalCueGroups(cues) {
    return (Array.isArray(cues) ? cues : []).filter(Boolean).map((cue, index) => {
      const idx = Number.isInteger(cue.sourceCueIndex) ? cue.sourceCueIndex : index;
      return {
        startIdx: idx,
        endIdx: idx,
        text: cue.text,
        start: cue.start,
        end: cue.end,
        lastOff: cue.lastOff,
        dur: cue.dur,
        pauseAfterMs: cue.pauseAfterMs,
        softAfter: cue.softAfter,
        hardAfter: cue.hardAfter
      };
    });
  }

  function extractSseData(block) {
    return block.split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""))
      .join("\n");
  }

  function aiSseEvents(value, flush) {
    const input = String(value || "").replace(/^\uFEFF/, "");
    const events = [];
    const boundaryPattern = /\r?\n\r?\n/g;
    let cursor = 0;
    while (true) {
      boundaryPattern.lastIndex = cursor;
      const boundary = boundaryPattern.exec(input);
      if (!boundary) break;
      const block = input.slice(cursor, boundary.index);
      cursor = boundary.index + boundary[0].length;
      const data = extractSseData(block);
      if (data) events.push(data);
    }
    let rest = input.slice(cursor);
    if (flush) {
      if (rest.trim()) {
        const data = extractSseData(rest);
        if (data) events.push(data);
      }
      rest = "";
    }
    return { events, rest };
  }

  Object.assign(internal, {
    causalCueGroups,
    aiSseEvents
  });
})();
