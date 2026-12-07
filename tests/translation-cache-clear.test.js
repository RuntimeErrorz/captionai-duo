"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { loadShared, contentConstants, POPUP_FILES, readSourceFiles } = require("./helpers");

const root = path.resolve(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
const shared = loadShared();

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(structuredClone(initial)));
  return {
    data,
    get: async (keys) => {
      if (keys == null) return structuredClone(Object.fromEntries(data));
      const out = {};
      if (typeof keys === "string") {
        if (data.has(keys)) out[keys] = structuredClone(data.get(keys));
        return out;
      }
      if (Array.isArray(keys)) {
        for (const key of keys) {
          if (data.has(key)) out[key] = structuredClone(data.get(key));
        }
        return out;
      }
      for (const [key, fallback] of Object.entries(keys)) {
        out[key] = data.has(key) ? structuredClone(data.get(key)) : fallback;
      }
      return out;
    },
    set: async (values) => {
      for (const [key, value] of Object.entries(values || {})) {
        data.set(key, structuredClone(value));
      }
    },
    remove: async (keys) => {
      for (const key of [].concat(keys)) data.delete(key);
    }
  };
}

function loadBackgroundHarness(initialLocal = {}, initialSession = {}) {
  const local = memoryStorage(initialLocal);
  const session = memoryStorage(initialSession);
  let messageListener = null;
  const context = {
    AbortController,
    Array,
    Date,
    Error,
    JSON,
    Map,
    Math,
    Number,
    Object,
    Promise,
    Set,
    String,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    YTDS_SHARED: shared,
    chrome: {
      runtime: {
        getManifest: () => ({ version: "1.6.0" }),
        onMessage: { addListener: (fn) => { messageListener = fn; } },
        onInstalled: { addListener: () => {} }
      },
      permissions: { onAdded: { addListener: () => {} } },
      tabs: { onRemoved: { addListener: () => {} } },
      storage: {
        local,
        session,
        sync: memoryStorage(),
        onChanged: { addListener: () => {} }
      }
    }
  };
  vm.createContext(context);
  for (const file of ["background/state.js", "background/rate-limit.js", "background/messages.js"]) {
    vm.runInContext(read(file), context, { filename: file });
  }
  return {
    context,
    local,
    session,
    sendPopupMessage: (msg) => new Promise((resolve, reject) => {
      let replied = false;
      const ret = messageListener(msg, { id: "ext-id" }, (resp) => {
        replied = true;
        resolve(resp);
      });
      if (!replied && ret !== true) reject(new Error(`unhandled message: ${msg && msg.type}`));
    })
  };
}

test("clearTranslationCache clears all ledgers, response cache, status, and controllers while preserving secrets", async () => {
  const harness = loadBackgroundHarness({
    aiApiKeys: { deepseek: "sk-keep-me" },
    aiExtraBodyProfiles: { '["https://api.deepseek.com","deepseek-v4-flash"]': '{"a":1}' },
    aiConfigProfileStoreV1: { activeId: "p1", profiles: [{ id: "p1", name: "Default" }] },
    aiLedgerIndexV1: {
      "aiLedgerV1:videoA12345:abc": { chars: 100, at: 1 },
      "aiLedgerV1:videoB67890:def": { chars: 120, at: 2 }
    },
    "aiLedgerV1:videoA12345:abc": { v: 1, groups: 2, units: [[0, 1, "h", "译文A", null]] },
    "aiLedgerV1:videoB67890:def": { v: 1, groups: 2, units: [[0, 1, "h", "译文B", null]] }
  }, {
    ytdsAiResponseCacheV1: [
      { key: "k1", value: { translations: [{ id: "0", translation: "旧译文", unitId: "semantic-0-0" }], deferredIds: [] } }
    ],
    ytdsAiStatus: { kind: "error", message: "", errorCode: "AI_SEMANTIC_INVALID", ts: Date.now() }
  });

  const controllerA = new AbortController();
  const controllerB = new AbortController();
  harness.context.registerAiController({ tab: { id: 1 } }, "videoA12345", controllerA, 0, "r1", true);
  harness.context.registerAiController({ tab: { id: 2 } }, "videoB67890", controllerB, 0, "r2", false);

  const preClearGen = harness.context.currentAiResponseCacheGeneration();
  const resp = await harness.sendPopupMessage({ type: "clearTranslationCache", scope: "all" });
  assert.equal(resp.ok, true);
  assert.equal(resp.clearedVideos, 2);
  assert.equal(resp.clearedResponses, 1);

  assert.equal(controllerA.signal.aborted, true);
  assert.equal(controllerB.signal.aborted, true);
  assert.equal(await harness.context.readAiResponseCache("k1"), null);
  assert.deepEqual(harness.session.data.get("ytdsAiResponseCacheV1"), []);
  assert.equal(harness.session.data.get("ytdsAiStatus"), null);
  assert.equal(harness.local.data.has("aiLedgerIndexV1"), false);
  assert.equal(harness.local.data.has("aiLedgerV1:videoA12345:abc"), false);
  assert.equal(harness.local.data.has("aiLedgerV1:videoB67890:def"), false);
  // Secrets and user profiles must remain intact.
  assert.deepEqual(harness.local.data.get("aiApiKeys"), { deepseek: "sk-keep-me" });
  assert.ok(harness.local.data.has("aiExtraBodyProfiles"));
  assert.ok(harness.local.data.has("aiConfigProfileStoreV1"));

  const rev = harness.local.data.get(shared.AI_CACHE_CLEAR_REVISION_KEY);
  assert.equal(rev.rev, 1);
  assert.equal(rev.videoId, "");

  // A pre-clear in-flight batch must not repopulate the response cache.
  await harness.context.writeAiResponseCache(
    "stale-key",
    [{ id: "0", translation: "陈旧译文", unitId: "semantic-0-0" }],
    preClearGen
  );
  assert.equal(await harness.context.readAiResponseCache("stale-key"), null);
});

test("video-scoped clearTranslationCache removes only that video's ledgers and cancels only its requests", async () => {
  const harness = loadBackgroundHarness({
    aiLedgerIndexV1: {
      "aiLedgerV1:videoA12345:abc": { chars: 100, at: 1 },
      "aiLedgerV1:videoA12345:xyz": { chars: 110, at: 2 },
      "aiLedgerV1:videoB67890:def": { chars: 120, at: 3 }
    },
    "aiLedgerV1:videoA12345:abc": { v: 1, groups: 2, units: [] },
    "aiLedgerV1:videoA12345:xyz": { v: 1, groups: 2, units: [] },
    "aiLedgerV1:videoB67890:def": { v: 1, groups: 2, units: [] }
  });

  const controllerA = new AbortController();
  const controllerB = new AbortController();
  harness.context.registerAiController({ tab: { id: 1 } }, "videoA12345", controllerA, 0, "r1", true);
  harness.context.registerAiController({ tab: { id: 2 } }, "videoB67890", controllerB, 0, "r2", true);

  const invalid = await harness.sendPopupMessage({
    type: "clearTranslationCache", scope: "video", videoId: "../bad"
  });
  assert.equal(invalid.ok, false);
  assert.equal(harness.local.data.has("aiLedgerV1:videoA12345:abc"), true);

  const resp = await harness.sendPopupMessage({
    type: "clearTranslationCache", scope: "video", videoId: "videoA12345"
  });
  assert.equal(resp.ok, true);
  assert.equal(resp.clearedVideos, 2);
  assert.equal(resp.videoId, "videoA12345");
  assert.equal(controllerA.signal.aborted, true);
  assert.equal(controllerB.signal.aborted, false);
  assert.equal(harness.local.data.has("aiLedgerV1:videoA12345:abc"), false);
  assert.equal(harness.local.data.has("aiLedgerV1:videoA12345:xyz"), false);
  assert.equal(harness.local.data.has("aiLedgerV1:videoB67890:def"), true);
  assert.deepEqual(Object.keys(harness.local.data.get("aiLedgerIndexV1")), [
    "aiLedgerV1:videoB67890:def"
  ]);
  const rev = harness.local.data.get(shared.AI_CACHE_CLEAR_REVISION_KEY);
  assert.equal(rev.rev, 1);
  assert.equal(rev.videoId, "videoA12345");
});

test("discarding a ledger on cache clear cancels pending and in-flight writes instead of resurrecting deleted units", async () => {
  const storage = memoryStorage();
  const timers = [];
  const clearedTimers = new Set();
  const groups = Array.from({ length: 10 }, (_v, id) => ({
    startIdx: id, endIdx: id, text: `w${id}`, start: id * 400, end: id * 400 + 400,
    pauseAfterMs: id === 9 ? 5000 : 0, softAfter: false, hardAfter: id === 9
  }));
  const context = {
    Map, Set, Math, Number, String, Array, Object, Promise, JSON, Date,
    queueMicrotask, structuredClone,
    setTimeout: (fn, delay) => {
      const id = timers.length + 1;
      timers.push({ id, fn, delay });
      return id;
    },
    clearTimeout: (id) => clearedTimers.add(id),
    YTDS_SHARED: shared,
    chrome: { storage: { local: storage } },
    captionSession: {
      cueVideoId: "videoA12345", cueTrackSignature: "track", cueEpoch: 1, cueSourceLang: "en",
      cueList: groups.map((g) => ({ text: g.text, start: g.start, end: g.end })),
      sentGroups: groups, semanticBatchWindows: [{ start: 0, end: 9 }],
      semanticGroupToBatch: groups.map(() => 0),
      semanticRequestMeta: new Map(), transInflight: new Set(), semanticRetryCounts: new Map(),
      semanticExhaustedRegions: new Map(), semanticVisibleErrors: new Map(), transCache: new Map(),
      semanticUnitCache: new Map(), semanticSourceCache: new Map(),
      semanticAlignedChunksCache: new Map(), semanticDisplayCache: new Map(),
      semanticCommitStateByRegion: new Map(), semanticRequestSerial: 0,
      semanticFocusGeneration: 0, semanticFocusedBatchIndex: -1, semanticSeekSettling: false,
      activeGroupIdx: -1, activeCueIdx: -1, ledgerWriteChain: Promise.resolve()
    },
    settings: {
      enabled: true, targetLang: "zh-CN", aiBaseUrl: "https://api.deepseek.com",
      aiModel: "deepseek-v4-flash", aiExtraBodyRevision: 0, aiContextPast: 1, aiContextFuture: 1,
      aiPrefetchBatches: 1, aiRequestItems: 320, aiRateLimitRpm: 0
    },
    ...contentConstants(),
    getVideo: () => ({ currentTime: 0, playbackRate: 1 }),
    repaintActiveAiTranslation: () => {},
    semanticDisplayWidth: () => 1000,
    aiUpdateDisplayError: () => {},
    emitDebug: () => {},
    emitCaptionStateTransition: () => {},
    mergeCueTexts: (items) => items.map((item) => item.text).join(" "),
    cacheAiDisplayNeighborhood: () => {},
    extensionContextAlive: () => true,
    captureCaptionSession: () => "session",
    isCaptionSessionCurrent: (token) => token === "session",
    sendRuntimeMessage: () => true,
    prefetchAiBatches: () => {},
    clearPendingTimer: () => {},
    setTranslation: () => {},
    sourceForDisplayedCue: () => "",
    aiTranslationErrorText: () => "error"
  };
  vm.createContext(context);
  for (const file of [
    "content/semantic-policy.js", "content/semantic-requests.js", "content/semantic-results.js",
    "content/semantic-lookahead.js", "content/semantic.js", "content/translation-ledger.js"
  ]) {
    vm.runInContext(read(file), context, { filename: file });
  }
  vm.runInContext("buildSemanticCommitRegions()", context);

  // Case 1: pending debounced write is cancelled on discardPendingWrite.
  await context.loadAiTranslationLedger();
  const beforeTimers = timers.length;
  context.recordAiLedgerUnits([{
    members: [0, 1, 2], translation: "旧译文", source: "w0 w1 w2"
  }]);
  assert.equal(timers.length, beforeTimers + 1);
  const writeTimerId = timers[timers.length - 1].id;
  context.resetAiTranslationLedger({ discardPendingWrite: true });
  assert.equal(clearedTimers.has(writeTimerId), true);
  assert.equal(Array.from(storage.data.keys()).filter((k) => k.startsWith("aiLedgerV1:")).length, 0);

  // Case 2: an in-flight flush whose storage revision was bumped does not write back.
  await context.loadAiTranslationLedger();
  context.recordAiLedgerUnits([{
    members: [0, 1, 2], translation: "旧译文", source: "w0 w1 w2"
  }]);
  await storage.set({
    [shared.AI_CACHE_CLEAR_REVISION_KEY]: { rev: 1, videoId: "videoA12345", at: Date.now() }
  });
  await context.flushAiLedger();
  assert.equal(Array.from(storage.data.keys()).filter((k) => k.startsWith("aiLedgerV1:")).length, 0);
});

test("content storage listener resets caches and re-translates only for matching cache clears", () => {
  let onStorageChanged = null;
  const resetCalls = [];
  let builtRegions = 0;
  let ledgerLoads = 0;
  let clearedTranslations = 0;
  let cueTicks = 0;
  const context = {
    window: {},
    document: {
      documentElement: { classList: { toggle: () => {}, remove: () => {} } },
      querySelector: () => null
    },
    location: { href: "https://www.youtube.com/watch?v=videoA12345" },
    Map, Set, Math, Number, String, Array, Object, Promise, JSON, Date,
    setTimeout, clearTimeout,
    YTDS_SHARED: shared,
    chrome: {
      runtime: { id: "ext-id", sendMessage: () => {} },
      storage: {
        sync: { get: (_k, cb) => cb && cb({}) },
        onChanged: { addListener: (fn) => { onStorageChanged = fn; } }
      }
    },
    captionSession: {
      cueVideoId: "videoA12345",
      currentVideoId: "videoA12345",
      sentGroups: [{ text: "hello" }],
      cueList: [{ start: 0, end: 1000, text: "hello" }],
      cueTimer: 1,
      activeGroupIdx: 0
    },
    resetCaptionSessionState: (reason, options) => resetCalls.push({ reason, options }),
    buildSemanticCommitRegions: () => { builtRegions++; },
    loadAiTranslationLedger: () => { ledgerLoads++; },
    setTranslation: (text) => { if (text === "") clearedTranslations++; },
    cueTick: () => { cueTicks++; },
    emitDebug: () => {},
    syncPlayerToggle: () => {},
    syncCaptions: () => {},
    applyStateToDom: () => {},
    scheduleAiDisplayReflow: () => {},
    cancelAiPrefetchRequests: () => {},
    aiRequestBatch: () => {},
    prefetchAiBatches: () => {},
    sendConfig: () => {},
    scheduleCueRecovery: () => {},
    stopCueLoop: () => {},
    stopPlayerToggle: () => {}
  };
  vm.createContext(context);
  vm.runInContext(read("content/state-ui.js"), context, { filename: "content/state-ui.js" });
  context.setTranslation = (text) => { if (text === "") clearedTranslations++; };

  // Unrelated video clear leaves this video untouched.
  onStorageChanged({
    [shared.AI_CACHE_CLEAR_REVISION_KEY]: {
      oldValue: { rev: 0, videoId: "" },
      newValue: { rev: 1, videoId: "otherVideo99" }
    }
  }, "local");
  assert.equal(resetCalls.length, 0);

  // Matching video clear resets session with discardLedger and re-translates.
  onStorageChanged({
    [shared.AI_CACHE_CLEAR_REVISION_KEY]: {
      oldValue: { rev: 1, videoId: "otherVideo99" },
      newValue: { rev: 2, videoId: "videoA12345" }
    }
  }, "local");
  assert.equal(resetCalls.length, 1);
  assert.equal(resetCalls[0].reason, "cache-cleared");
  assert.equal(resetCalls[0].options && resetCalls[0].options.discardLedger, true);
  assert.equal(builtRegions, 1);
  assert.equal(ledgerLoads, 1);
  assert.equal(clearedTranslations, 1);
  assert.equal(cueTicks, 1);

  // Global clear also resets this video.
  onStorageChanged({
    [shared.AI_CACHE_CLEAR_REVISION_KEY]: {
      oldValue: { rev: 2, videoId: "videoA12345" },
      newValue: { rev: 3, videoId: "" }
    }
  }, "local");
  assert.equal(resetCalls.length, 2);
});

test("popup wires translation cache clear controls in the tools workspace", () => {
  const popupHtml = read("popup.html");
  const popupSource = readSourceFiles(POPUP_FILES);
  assert.match(popupHtml, /id="panel-cache"[^>]*data-workspace-panel="tools"/s);
  assert.match(popupHtml, /id="clearVideoCache"/);
  assert.match(popupHtml, /id="clearAllCache"/);
  assert.match(popupHtml, /id="cacheMsg"/);
  assert.match(popupSource, /clearTranslationCache/);
});
