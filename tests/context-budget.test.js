"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadShared } = require("./helpers");

const shared = loadShared();

test("prompt context deduplicates rolling cues and preserves temporal direction", () => {
  const prepared = shared.preparePromptContexts(
    [
      { id: "p0", text: "Earlier context", temporal: "past" },
      { id: "p1", text: "We are", temporal: "past" },
      { id: "p2", text: "We are ready", temporal: "past" }
    ],
    [
      { id: "f0", text: "The next", temporal: "future" },
      { id: "f1", text: "The next topic", temporal: "future" }
    ],
    3,
    2,
    [{ id: "0", text: "Current subtitle" }],
    28000
  );

  assert.equal(JSON.stringify(prepared.past.map((entry) => entry.text)), JSON.stringify([
    "Earlier context", "We are ready"
  ]));
  assert.equal(JSON.stringify(prepared.future.map((entry) => entry.text)),
    JSON.stringify(["The next topic"]));
  assert.ok(prepared.past.every((entry) => entry.temporal === "past"));
  assert.ok(prepared.future.every((entry) => entry.temporal === "future"));
});

test("prompt context obeys the aggregate source budget without trimming current items", () => {
  const prepared = shared.preparePromptContexts(
    [{ id: "p", text: "p".repeat(700), temporal: "past" }],
    [{ id: "f", text: "f".repeat(700), temporal: "future" }],
    1,
    1,
    [{ id: "0", text: "current".repeat(20) }],
    1024
  );

  assert.ok(prepared.usedChars <= prepared.maxSourceChars);
  assert.equal(prepared.currentChars, "current".repeat(20).length + 32);
  assert.equal(prepared.past.length + prepared.future.length, 1);
  assert.equal(prepared.droppedPast + prepared.droppedFuture, 1);
});

test("context already contained in the current window is omitted", () => {
  const prepared = shared.preparePromptContexts(
    [{ id: "p", text: "current subtitle", temporal: "past" }],
    [],
    1,
    0,
    [{ id: "0", text: "This is the current subtitle now" }],
    28000
  );
  assert.equal(prepared.past.length, 0);
});

test("prepareAdaptivePromptContexts deduplicates rolling ASR cues before budgeting", () => {
  // Even when the immediately preceding cue overlaps currentText, dedupe-first
  // still recovers the distinct prior context instead of returning empty past.
  const prepared = shared.prepareAdaptivePromptContexts(
    [
      { id: "c0", text: "Earlier speaker introduced KV cache.", temporal: "past" },
      { id: "c1", text: "That explains why memory grows.", temporal: "past" },
      { id: "c2", text: "Now let us benchmark", temporal: "past" }
    ],
    [
      { id: "c4", text: "Next we compare latency.", temporal: "future" }
    ],
    [{ id: "0", text: "Now let us benchmark the decoder throughput." }],
    { hasTrailingRunway: false }
  );
  assert.deepEqual(
    Array.from(prepared.past, (e) => e.text),
    ["Earlier speaker introduced KV cache.", "That explains why memory grows."]
  );
  assert.deepEqual(
    Array.from(prepared.future, (e) => e.text),
    ["Next we compare latency."]
  );
});

test("prepareAdaptivePromptContexts omits FUTURE_CONTEXT when trailing runway exists and expands budgets for short windows", () => {
  const longItems = Array.from({ length: 80 }, (_v, i) => ({ id: String(i), text: `word${i}` }));
  const shortItems = [{ id: "0", text: "It scales linearly." }];
  const manyBefore = Array.from({ length: 8 }, (_v, i) => ({
    id: `p${i}`, text: `Sentence number ${i} discussing distributed systems and throughput.`, temporal: "past"
  }));
  const manyAfter = Array.from({ length: 6 }, (_v, i) => ({
    id: `f${i}`, text: `Follow up sentence ${i} describing memory bandwidth limits.`, temporal: "future"
  }));

  const runwayBatch = shared.prepareAdaptivePromptContexts(manyBefore, manyAfter, longItems, {
    hasTrailingRunway: true
  });
  assert.equal(runwayBatch.futureBudgetChars, 0);
  assert.equal(runwayBatch.future.length, 0);
  assert.equal(runwayBatch.pastBudgetChars, 200);
  assert.ok(runwayBatch.past.length >= 2 && runwayBatch.past.length < manyBefore.length);
  assert.equal(runwayBatch.past[runwayBatch.past.length - 1].id, "p7", "keeps nearest prior cues");

  const retranslateBatch = shared.prepareAdaptivePromptContexts(manyBefore, manyAfter, shortItems, {
    hasTrailingRunway: false
  });
  assert.equal(retranslateBatch.shortWindow, true);
  assert.equal(retranslateBatch.pastBudgetChars, 320);
  assert.equal(retranslateBatch.futureBudgetChars, 240);
  assert.ok(retranslateBatch.past.length > runwayBatch.past.length);
  assert.ok(retranslateBatch.future.length >= 2);
});

test("aiContextsForRange stops at hard-pause boundaries and captures intra-cue neighbors", () => {
  const vm = require("node:vm");
  const { loadTsModulesInVm } = require("./helpers");

  const ctx = {
    Math, Number, String, Array, Object,
    AI_CONTEXT_GROUPS: 20,
    captionSession: {
      cueList: [
        { text: "Old scene before silence." },
        { text: "New scene sentence one. New scene sentence two." },
        { text: "Continuous next sentence." },
        { text: "Final sentence before break." },
        { text: "Next chapter after break." }
      ],
      sentGroups: [
        { startIdx: 0, endIdx: 0, text: "Old scene before silence.", hardAfter: true },
        { startIdx: 1, endIdx: 1, text: "New scene sentence one.", hardAfter: false },
        { startIdx: 1, endIdx: 1, text: "New scene sentence two.", hardAfter: false },
        { startIdx: 2, endIdx: 2, text: "Continuous next sentence.", hardAfter: false },
        { startIdx: 3, endIdx: 3, text: "Final sentence before break.", hardAfter: true },
        { startIdx: 4, endIdx: 4, text: "Next chapter after break.", hardAfter: true }
      ],
      cueToGroups: [[0], [1, 2], [3], [4], [5]]
    }
  };
  loadTsModulesInVm(ctx, ["content/semantic.ts"]);

  // Starting right after a hard pause (group 1) must not pull group 0's old scene.
  const atSceneStart = vm.runInContext("aiContextsForRange(1, 2)", ctx);
  assert.deepEqual(Array.from(atSceneStart.contextBefore, (e) => e.text), []);
  assert.deepEqual(Array.from(atSceneStart.contextAfter, (e) => e.text), [
    "Continuous next sentence.",
    "Final sentence before break."
  ]);

  // Starting mid-cue at group 2 keeps intra-cue sentence 1 and stops before hard-paused cue 0.
  const midCue = vm.runInContext("aiContextsForRange(2, 2)", ctx);
  assert.deepEqual(Array.from(midCue.contextBefore, (e) => e.text), ["New scene sentence one."]);
  assert.deepEqual(Array.from(midCue.contextAfter, (e) => e.text), [
    "Continuous next sentence.",
    "Final sentence before break."
  ]);

  // Ending on a hard pause (group 4) must not pull group 5's next chapter.
  const atSceneEnd = vm.runInContext("aiContextsForRange(3, 4)", ctx);
  assert.deepEqual(Array.from(atSceneEnd.contextAfter, (e) => e.text), []);
});

test("aiContextsForRange never exceeds AI_CONTEXT_GROUPS (20) even when starting and ending mid-cue", () => {
  const vm = require("node:vm");
  const { loadTsModulesInVm } = require("./helpers");

  const cueList = [];
  const sentGroups = [];
  const cueToGroups = [];
  for (let c = 0; c < 60; c++) {
    cueList.push({ text: `Cue ${c} part A. Cue ${c} part B.` });
    const gA = sentGroups.length;
    sentGroups.push({ startIdx: c, endIdx: c, text: `Cue ${c} part A.`, hardAfter: false });
    const gB = sentGroups.length;
    sentGroups.push({ startIdx: c, endIdx: c, text: `Cue ${c} part B.`, hardAfter: false });
    cueToGroups.push([gA, gB]);
  }
  const ctx = {
    Math, Number, String, Array, Object,
    AI_CONTEXT_GROUPS: 20,
    captionSession: { cueList, sentGroups, cueToGroups }
  };
  loadTsModulesInVm(ctx, ["content/semantic.ts"]);

  // Request starts mid-cue 25 (group 51) and ends mid-cue 30 (group 60).
  const out = vm.runInContext("aiContextsForRange(51, 60)", ctx);
  assert.equal(out.contextBefore.length, 20, "contextBefore must never exceed 20");
  assert.equal(out.contextAfter.length, 20, "contextAfter must never exceed 20");
  assert.equal(out.contextBefore[out.contextBefore.length - 1].id, "c25p", "keeps nearest intra-cue past fragment");
  assert.equal(out.contextAfter[0].id, "c30n", "keeps nearest intra-cue future fragment");

  // Verify background cleanContext(..., 20) accepts both arrays without triggering AI_INVALID_BATCH.
  const bgCtx = {
    Map, Set, Array, Number, String, Object, Math, JSON, Date,
    YTDS_SHARED: shared,
    chrome: { storage: { session: null, local: null } }
  };
  loadTsModulesInVm(bgCtx, ["background/state.ts"]);
  const cleanedBefore = bgCtx.cleanContext(out.contextBefore, 20);
  const cleanedAfter = bgCtx.cleanContext(out.contextAfter, 20);
  assert.ok(Array.isArray(cleanedBefore) && cleanedBefore.length === 20);
  assert.ok(Array.isArray(cleanedAfter) && cleanedAfter.length === 20);
});
