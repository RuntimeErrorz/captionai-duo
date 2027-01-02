"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadShared } = require("./helpers");

const shared = loadShared();

function makeTimeline(count, msPerAtom, gapAt = -1, gapMs = 0) {
  const groups = [];
  let t = 0;
  for (let i = 0; i < count; i++) {
    if (i === gapAt) t += gapMs;
    groups.push({ start: t, end: t + msPerAtom });
    t += msPerAtom;
  }
  return groups;
}

test("scheduleLookaheadHorizon adapts to speech density, playback speed, and provider latency", () => {
  const fastSpeech = makeTimeline(600, 250); // 4 atoms/sec
  const slowSpeech = makeTimeline(600, 1250); // 0.8 atoms/sec
  const fastProvider = { firstMs: 2500, itemsPerSecond: 60, measured: true };
  const slowProvider = { firstMs: 14000, itemsPerSecond: 8, measured: true };

  // Fast speech (4 words/s) at 1x needs 45s * 4 = 180 atoms; slow speech stays at floor 64.
  const fast1x = shared.scheduleLookaheadHorizon({
    groups: fastSpeech, groupIndex: 0, playbackRate: 1, estimate: fastProvider
  });
  const slow1x = shared.scheduleLookaheadHorizon({
    groups: slowSpeech, groupIndex: 0, playbackRate: 1, estimate: fastProvider
  });
  assert.equal(fast1x.wallLeadMs, 45000);
  assert.equal(fast1x.itemCount, 180);
  assert.equal(slow1x.itemCount, 64);
  assert.ok(fast1x.itemCount > slow1x.itemCount * 2);

  // At 2x, fast speech doubles its coordinate reach to keep 45s of wall-clock buffer.
  const fast2x = shared.scheduleLookaheadHorizon({
    groups: fastSpeech, groupIndex: 0, playbackRate: 2, estimate: fastProvider
  });
  assert.equal(fast2x.itemCount, 360);

  // At 3x, coordinate reach stays capped at maxItems (384).
  const fast3x = shared.scheduleLookaheadHorizon({
    groups: fastSpeech, groupIndex: 0, playbackRate: 3, estimate: fastProvider
  });
  assert.equal(fast3x.itemCount, 384);

  // A slow provider expands the wall-clock buffer (4 * 14s + 160/8s = 76s) and coordinate reach.
  const normalSpeech = makeTimeline(600, 400); // 2.5 atoms/sec
  const normalFast = shared.scheduleLookaheadHorizon({
    groups: normalSpeech, groupIndex: 0, playbackRate: 1, estimate: fastProvider
  });
  const normalSlow = shared.scheduleLookaheadHorizon({
    groups: normalSpeech, groupIndex: 0, playbackRate: 1, estimate: slowProvider
  });
  assert.equal(normalSlow.wallLeadMs, 76000);
  assert.ok(normalSlow.itemCount > normalFast.itemCount);

  // Degenerate/collapsed timestamps (e.g. broken cue timing) fall back safely
  // instead of exploding straight to the max cap.
  const collapsed = makeTimeline(600, 5);
  const collapsed1x = shared.scheduleLookaheadHorizon({
    groups: collapsed, groupIndex: 0, playbackRate: 1, estimate: fastProvider
  });
  assert.equal(collapsed1x.itemCount, 160);
});

test("randomized: scheduleLookaheadHorizon is monotonic in speed, latency, and density and always bounded", () => {
  let seed = 4219;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  for (let trial = 0; trial < 40; trial++) {
    const count = 80 + Math.floor(rand() * 450);
    const msPerAtom = 150 + Math.floor(rand() * 1400);
    const gapAt = Math.floor(rand() * count);
    const gapMs = Math.floor(rand() * 30000);
    const groups = makeTimeline(count, msPerAtom, gapAt, gapMs);
    const gIdx = Math.floor(rand() * (count - 1));
    const fastEst = { firstMs: 2000 + Math.floor(rand() * 3000), itemsPerSecond: 50, measured: true };
    const slowEst = { firstMs: fastEst.firstMs + 8000, itemsPerSecond: 10, measured: true };

    let prevRateCount = -1;
    for (const rate of [0.5, 1, 1.5, 2, 2.5, 3, 4]) {
      const a = shared.scheduleLookaheadHorizon({ groups, groupIndex: gIdx, playbackRate: rate, estimate: fastEst });
      const b = shared.scheduleLookaheadHorizon({ groups, groupIndex: gIdx, playbackRate: rate, estimate: slowEst });
      assert.ok(a.endIndex >= gIdx && a.endIndex < groups.length);
      assert.ok(a.itemCount <= 384);
      assert.ok(a.itemCount >= prevRateCount, `monotonic in speed trial=${trial} rate=${rate}`);
      assert.ok(b.itemCount >= a.itemCount, `monotonic in latency trial=${trial} rate=${rate}`);
      prevRateCount = a.itemCount;
    }
  }
});

test("setAiTranslateToEnd reaches video end, backfills earlier regions, and trims far lookahead when turned off", () => {
  const vm = require("node:vm");
  const { loadTsModulesInVm } = require("./helpers");

  const pumped = [];
  const cancelled = [];
  const groups = makeTimeline(500, 1000);
  const regions = [
    { start: 0, end: 99 },
    { start: 100, end: 199 },
    { start: 200, end: 299 },
    { start: 300, end: 399 },
    { start: 400, end: 499 }
  ];
  const groupToRegion = groups.map((_g, idx) => Math.floor(idx / 100));
  const states = new Map(regions.map((r, idx) => [idx, {
    cursor: r.start,
    commitFloor: r.start,
    limitEnd: r.end,
    targetThrough: -1,
    urgentTarget: -1,
    lookaheadThrough: -1,
    windowItems: 100,
    recoveryWindowItems: false,
    noProgressRange: ""
  }]));
  const context = {
    Map, Set, Array, Number, Math, String, Object,
    YTDS_SHARED: shared,
    settings: { enabled: true, targetLang: "zh-CN", aiMaxConcurrency: 4 },
    AI_MAX_PREFETCH_BATCHES: 12,
    SEMANTIC_COMMIT_GUARD_ITEMS: 16,
    SEMANTIC_MIN_COMMIT_RUNWAY_ITEMS: 32,
    getVideo: () => ({ playbackRate: 1 }),
    captionSession: {
      cueVideoId: "vid1",
      cueSourceLang: "en",
      liveStreamUnsupported: false,
      semanticSeekSettling: false,
      activeGroupIdx: 200,
      translateToEnd: false,
      sentGroups: groups,
      semanticCommitRegions: regions,
      semanticGroupToCommitRegion: groupToRegion,
      semanticCommitStateByRegion: states,
      semanticExhaustedRegions: new Map(),
      semanticRequestMeta: new Map(),
      transInflight: new Set(),
      transCache: new Map(),
      semanticRequestHolds: new Map()
    },
    aiLatencyEstimate: () => ({ firstMs: 3000, itemsPerSecond: 60, measured: true }),
    aiLedgerBlocksRequests: () => false,
    semanticCommitState: (idx) => states.get(idx) || null,
    pumpAiCommitRegion: (regionIndex, urgent) => {
      pumped.push({ regionIndex, urgent });
      const r = regions[regionIndex];
      const key = `dsb:${regionIndex}`;
      context.captionSession.transInflight.add(key);
      context.captionSession.semanticRequestMeta.set(key, {
        requestId: `req-${regionIndex}`,
        regionIndex,
        requestStart: r.start,
        requestEnd: r.end,
        urgent: !!urgent
      });
    },
    sendRuntimeMessage: (msg) => {
      if (msg && msg.type === "cancelAiTranslationRequest") cancelled.push(msg.requestId);
      return true;
    },
    emitCaptionStateTransition: () => {},
    releaseAiRequestOwner: (key) => {
      context.captionSession.semanticRequestMeta.delete(key);
      context.captionSession.transInflight.delete(key);
    },
    aiRequestHolds: () => context.captionSession.semanticRequestHolds,
    releaseAiRequestHold: () => {},
    groupKey: (id) => `vid1 g${id}`
  };
  vm.createContext(context);
  loadTsModulesInVm(context, ["content/semantic-policy.ts", "content/semantic-lookahead.ts"]);

  // Normal lookahead at 1x on slow 1 atom/s speech stops at floor 64 (region 2 only).
  assert.equal(vm.runInContext("aiLookaheadEndIndex(200)", context), 264);

  // Enabling translate-to-end reaches the final group and fills up to maxConcurrency - 1 = 3 lanes
  // starting from current region 2 forward (2, 3, 4).
  vm.runInContext("setAiTranslateToEnd(true)", context);
  assert.equal(vm.runInContext("aiLookaheadEndIndex(200)", context), 499);
  assert.deepEqual(pumped.map((p) => p.regionIndex), [2, 3, 4]);

  // Simulate region 2, 3, 4 completing so backfill kicks in for earlier regions 0 and 1.
  for (const idx of [2, 3, 4]) {
    states.get(idx).cursor = regions[idx].end + 1;
    context.captionSession.semanticRequestMeta.delete(`dsb:${idx}`);
    context.captionSession.transInflight.delete(`dsb:${idx}`);
  }
  vm.runInContext("advanceAiLookahead(200)", context);
  assert.deepEqual(pumped.map((p) => p.regionIndex), [2, 3, 4, 0, 1]);

  // Put a far-ahead speculative request on region 4 and turn translate-to-end OFF:
  // far-ahead request (> normalEnd 264) is cancelled, while nearby region 2 stays intact.
  context.captionSession.semanticRequestMeta.set("dsb:2", {
    requestId: "req-near", regionIndex: 2, requestStart: 210, requestEnd: 299, urgent: false
  });
  context.captionSession.transInflight.add("dsb:2");
  context.captionSession.semanticRequestMeta.set("dsb:4", {
    requestId: "req-far", regionIndex: 4, requestStart: 400, requestEnd: 499, urgent: false
  });
  context.captionSession.transInflight.add("dsb:4");

  vm.runInContext("setAiTranslateToEnd(false)", context);
  assert.equal(context.captionSession.translateToEnd, false);
  assert.deepEqual(cancelled, ["req-far"]);
  assert.equal(context.captionSession.semanticRequestMeta.has("dsb:2"), true);
  assert.equal(context.captionSession.semanticRequestMeta.has("dsb:4"), false);
});

test("cancelAiRequestsBeforeRegion keeps non-urgent backfill lanes when translateToEnd is enabled", () => {
  const vm = require("node:vm");
  const { loadTsModulesInVm } = require("./helpers");

  const cancelled = [];
  const context = {
    Map, Set, Array, Number, Math, String, Object,
    YTDS_SHARED: shared,
    settings: { enabled: true, targetLang: "zh-CN", aiMaxConcurrency: 16, aiRateLimitRpm: 15 },
    getVideo: () => ({ playbackRate: 1 }),
    captionSession: {
      cueVideoId: "vid1",
      translateToEnd: true,
      semanticRequestMeta: new Map([
        ["dsb:0", { requestId: "backfill-0", regionIndex: 0, urgent: false }],
        ["dsb:1", { requestId: "old-urgent-1", regionIndex: 1, urgent: true }],
        ["dsb:5", { requestId: "ahead-5", regionIndex: 5, urgent: false }]
      ]),
      transInflight: new Set(["dsb:0", "dsb:1", "dsb:5"]),
      semanticRequestHolds: new Map()
    },
    sendRuntimeMessage: (msg) => {
      if (msg && msg.type === "cancelAiTranslationRequest") cancelled.push(msg.requestId);
      return true;
    },
    emitCaptionStateTransition: () => {}
  };
  vm.createContext(context);
  loadTsModulesInVm(context, ["content/semantic-policy.ts", "content/semantic-requests.ts"]);

  // Under 15 RPM, translateToEnd caps speculative lanes to 3 (not 15).
  assert.equal(vm.runInContext("aiMaxSpeculativeRequests()", context), 3);

  // Playback at region 5 cancels obsolete urgent region 1, but preserves non-urgent backfill region 0.
  vm.runInContext("cancelAiRequestsBeforeRegion(5)", context);
  assert.deepEqual(cancelled, ["old-urgent-1"]);
  assert.equal(context.captionSession.semanticRequestMeta.has("dsb:0"), true);
  assert.equal(context.captionSession.semanticRequestMeta.has("dsb:1"), false);
  assert.equal(context.captionSession.semanticRequestMeta.has("dsb:5"), true);
});
