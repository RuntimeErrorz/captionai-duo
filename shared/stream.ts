// Small runtime helpers for causal cue groups and SSE framing.

import type { CueGroup, CueItem } from "./types.ts";

export function causalCueGroups(cues: unknown): CueGroup[] {
  return (Array.isArray(cues) ? cues : []).filter(Boolean).map((raw, index) => {
    const cue = raw as CueItem;
    const idx = Number.isInteger(cue.sourceCueIndex) ? (cue.sourceCueIndex as number) : index;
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

function extractSseData(block: string): string {
  return block.split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).replace(/^ /, ""))
    .join("\n");
}

export function aiSseEvents(value: unknown, flush?: boolean): { events: string[]; rest: string } {
  const input = String(value || "").replace(/^\uFEFF/, "");
  const events: string[] = [];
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
