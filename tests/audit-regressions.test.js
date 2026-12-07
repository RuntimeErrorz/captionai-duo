"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { loadShared, contentConstants } = require("./helpers");

const root = path.resolve(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
const shared = loadShared();

// ---- shared/ regressions ----------------------------------------------------

test("preparePromptContexts with pastCount 0 returns no past entries", () => {
  const before = [
    { id: "0", text: "first previous line" },
    { id: "1", text: "second previous line" }
  ];
  const after = [{ id: "3", text: "next line" }];
  const current = [{ id: "2", text: "current line" }];
  const out = shared.preparePromptContexts(before, after, 0, 1, current, 4000);
  assert.deepEqual(Array.from(out.past), []);
  assert.equal(out.future.length, 1);
});

test("numeric normalizers and token usage reject null, blank string, and booleans", () => {
  for (const bad of [null, "", "   ", true, false, undefined]) {
    assert.equal(shared.normalizeAiContextCount(bad, 3), 3);
    assert.equal(shared.normalizeAiPrefetchBatches(bad), shared.DEFAULTS.aiPrefetchBatches);
    assert.equal(shared.normalizeAiRequestItems(bad, 128), 128);
    assert.equal(shared.normalizeAiRateLimitRpm(bad, 15), 15);
    assert.equal(shared.normalizeAiMaxConcurrency(bad, 4), 4);
  }
  const usage = shared.normalizeAiTokenUsage({
    prompt_tokens: "",
    completion_tokens: null,
    total_tokens: true
  });
  assert.equal(usage, null);
});

test("sanitizeDiagnosticValue redacts embedded URL credentials and secret query params", () => {
  const input = "failed calling https://alice:topsecret@api.example.com/v1?x-api-key=secret123&key=secret456&ok=1";
  const redacted = shared.sanitizeDiagnosticValue(input);
  assert.equal(redacted.includes("topsecret"), false);
  assert.equal(redacted.includes("secret123"), false);
  assert.equal(redacted.includes("secret456"), false);
  assert.match(redacted, /ok=1/);
});

test("JSONL helpers handle interior string quotes and nested object braces", () => {
  const open = shared.aiJsonlOpenUnitChunks('[[0,1,"He said "hi" to me"],[2,3,"done"');
  assert.equal(open.length, 1);
  assert.equal(open[0][2], 'He said "hi" to me');
  const objects = shared.aiJsonlObjects('{"a":{"b":1},"c":"}"}\n{"d":2}', true);
  assert.equal(objects.objects.length, 2);
  assert.deepEqual(JSON.parse(objects.objects[0]), { a: { b: 1 }, c: "}" });
});

test("JSONL overlapping unit rewind handles end-only chunks and clears pendingMarkerChunks", () => {
  const items = [
    { id: "0", text: "Hello world.", startMs: 0, endMs: 500, hardAfter: false },
    { id: "1", text: "How are", startMs: 500, endMs: 1000, hardAfter: false },
    { id: "2", text: "you today?", startMs: 1000, endMs: 1500, hardAfter: false },
    { id: "3", text: "Fine thanks.", startMs: 1500, endMs: 2000, hardAfter: true }
  ];
  const state = shared.createAiJsonlTranslationState(items, "zh-CN");
  shared.pushAiJsonlTranslationRecord(state, shared.aiJsonlRecordFromLine('[[0,0,"你好世界。"]]').record);
  shared.pushAiJsonlTranslationRecord(state, shared.aiJsonlRecordFromLine('[[2,"你好吗？"]]').record);
  state.pendingMarkerChunks = [{ ids: ["1"], translation: "" }];
  const nextRecord = shared.aiJsonlRecordFromLine('[[1,2,"今天过得怎么样？"]]').record;
  const rewound = shared.rewindAiJsonlOverlappingUnit(state, nextRecord);
  assert.ok(rewound);
  assert.equal(state.pendingMarkerChunks.length, 0);
  const pushed = shared.pushAiJsonlTranslationRecord(state, nextRecord);
  assert.equal(pushed.ok, true);
  assert.equal(state.translations.find((t) => t.id === "1").translation, "今天过得怎么样？");
});

test("alignedTranslationsFromJsonText defers trailing 1-word sentence overrun instead of rejecting", () => {
  const items = [
    { id: "0", text: "First", startMs: 0, endMs: 400, hardAfter: false },
    { id: "1", text: "sentence.", startMs: 400, endMs: 800, hardAfter: false },
    { id: "2", text: "Next", startMs: 800, endMs: 1200, hardAfter: false }
  ];
  const raw = JSON.stringify({
    segments: [{ chunks: [[0, 2, "第一句。"]] }]
  });
  const parsed = shared.alignedTranslationsFromJsonText(raw, items, "zh-CN");
  assert.ok(Array.isArray(parsed));
  assert.deepEqual(Array.from(parsed, (t) => t.id), ["0", "1"]);
  assert.deepEqual(Array.from(parsed.deferredIds), ["2"]);
});

test("isLikelyUntranslated detects accented Latin and CJK verbatim copies", () => {
  const french = [
    { id: "0", text: "Bonjour à tous les amis aujourd'hui.", hardAfter: true }
  ];
  const rawFr = JSON.stringify({
    segments: [{ chunks: [[0, 0, "Bonjour à tous les amis aujourd'hui."]] }]
  });
  assert.equal(shared.alignedTranslationsFromJsonText(rawFr, french, "zh-CN", {}, "fr"), null);

  const cjk = [
    { id: "0", text: "今日はとても良い天気ですね。", hardAfter: true }
  ];
  const rawJa = JSON.stringify({
    segments: [{ chunks: [[0, 0, "今日はとても良い天気ですね。"]] }]
  });
  assert.equal(shared.alignedTranslationsFromJsonText(rawJa, cjk, "en", {}, "ja"), null);
});

test("commitStateSkipCommitted clears recoveryWindowItems and noProgressRange on advance", () => {
  const region = { start: 0, end: 100 };
  const state = shared.commitStateCreate(region, 64);
  shared.commitStateNoProgress(state, "0:31", 128);
  assert.equal(state.recoveryWindowItems, true);
  assert.equal(state.noProgressRange, "0:31");
  assert.equal(shared.commitStateSkipCommitted(state, 40, 100), true);
  assert.equal(state.cursor, 40);
  assert.equal(state.recoveryWindowItems, false);
  assert.equal(state.noProgressRange, "");
});

test("semanticDisplayPlan matches repeated words monotonically on word boundaries", () => {
  const plan = shared.semanticDisplayPlan(
    "cat concatenate cat",
    "猫 连接 猫",
    ["cat", "concatenate", "cat"],
    2,
    (s) => s.length * 10,
    (s) => s.length * 10
  );
  assert.ok(plan && plan.ranges.length === 3);
  assert.deepEqual({ start: plan.ranges[0].start, end: plan.ranges[0].end }, { start: 0, end: 3 });
  assert.deepEqual({ start: plan.ranges[2].start, end: plan.ranges[2].end }, { start: 16, end: 19 });
});

test("semanticDisplayClusters clears cueIndex when merging across cues", () => {
  const groups = [
    { startIdx: 1, start: 0, end: 400, text: "Hi", hardAfter: false },
    { startIdx: 2, start: 400, end: 800, text: "there", hardAfter: false }
  ];
  const clusters = shared.semanticDisplayClusters([
    { unitId: "u1", members: [0] },
    { unitId: "u2", members: [1] }
  ], groups, 1500);
  assert.equal(clusters.length, 1);
  assert.equal(clusters[0].cueIndex, null);
});

// ---- background/ regressions ------------------------------------------------

test("connect timeout marks trace stopped so net::ERR_ABORTED does not shadow AI_CONNECT_TIMEOUT", async () => {
  const stoppedTraces = [];
  const context = {
    AbortController, Date, Error, Map, Math, Number, Object, Promise, Set, String,
    TextDecoder, Uint8Array, URL, setTimeout, clearTimeout,
    YTDS_SHARED: shared,
    fetch: (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => {
        const err = new Error("aborted");
        err.name = "AbortError";
        reject(err);
      }, { once: true });
    }),
    chrome: {
      storage: { local: { get: async () => ({ aiApiKeys: {} }) } },
      permissions: { contains: async () => true }
    },
    AI_NETWORK_TRACE_HEADER: "X-Test-Trace",
    AI_MAX_ATTEMPTS: 1,
    AI_TIMEOUT_FAST_MS: 5000,
    AI_TIMEOUT_THINKING_MS: 5000,
    AI_CONNECT_TIMEOUT_URGENT_MS: 60,
    AI_CONNECT_TIMEOUT_PREFETCH_MS: 60,
    retryDelayMs: () => 5,
    aiNetworkAttemptTraceId: (id, n) => `${id}.${n}`,
    markAiNetworkTraceStopped: (traceId, reason) => stoppedTraces.push({ traceId, reason }),
    aiNetworkFailureForTrace: () => ({ error: "net::ERR_ABORTED" }),
    recordAiTokenUsage: async () => null
  };
  vm.createContext(context);
  vm.runInContext(read("background/rate-limit.js"), context, { filename: "background/rate-limit.js" });
  vm.runInContext(read("background/http.js"), context, { filename: "background/http.js" });
  const config = {
    endpoint: "https://api.example.test/v1/chat/completions",
    baseUrl: "https://api.example.test/v1",
    model: "test-model",
    rateLimitRpm: 0
  };
  for (let i = 0; i < 4; i++) vm.runInContext("recordAiFirstByte", context)(config, 20);
  await assert.rejects(
    vm.runInContext("aiRawCompletion", context)(
      config, [{ role: "user", content: "hi" }], null, 128, 0, { requestId: "t1", requestClass: "urgent" }
    ),
    (err) => err.errorCode === "AI_CONNECT_TIMEOUT"
  );
  assert.equal(stoppedTraces.length, 1);
  assert.equal(stoppedTraces[0].reason, "connect-timeout");
});

test("waitForAiRequestSlot rejects pre-aborted signals when unlimited and honors live promotion", async () => {
  const timers = new Map();
  let nextTimerId = 1;
  const context = {
    AbortController, Date, Error, Map, Math, Number, Object, Promise, Set, String,
    setTimeout: (fn, delay) => { const id = nextTimerId++; timers.set(id, { fn, delay }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    YTDS_SHARED: shared,
    aiControllers: new Map()
  };
  vm.createContext(context);
  vm.runInContext(read("background/rate-limit.js"), context, { filename: "background/rate-limit.js" });
  const waitSlot = vm.runInContext("waitForAiRequestSlot", context);

  const alreadyAborted = new AbortController();
  alreadyAborted.abort();
  await assert.rejects(
    waitSlot({ baseUrl: "https://api.example.test/v1", model: "m", rateLimitRpm: 0 }, alreadyAborted.signal, false),
    (err) => err.cancelled === true
  );

  // Live promotion in RPM queue prevents preemption by a subsequent urgent entry.
  const cfg = { baseUrl: "https://api.example.test/v1", model: "m", rateLimitRpm: 1 };
  await waitSlot(cfg, null, false);
  let promote = null;
  const abortFirst = new AbortController();
  const queued = waitSlot(cfg, abortFirst.signal, false, (fn) => { promote = fn; });
  assert.equal(typeof promote, "function");
  promote();
  const abortSecond = new AbortController();
  const second = waitSlot(cfg, abortSecond.signal, true);
  abortSecond.abort();
  await assert.rejects(second, (err) => err.cancelled === true);
  let settledEarly = false;
  queued.catch(() => { settledEarly = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settledEarly, false, "promoted request must not be preempted");
  abortFirst.abort();
  await assert.rejects(queued, (err) => err.cancelled === true);
});

test("cancelAiForSender with null/empty cutoff cancels all requests and tabs.onRemoved cleans up", () => {
  let removedListener = null;
  const context = {
    AbortController, Date, Error, Map, Math, Number, Object, Promise, Set, String,
    setTimeout, clearTimeout,
    YTDS_SHARED: shared,
    aiControllers: new Map(),
    chrome: { tabs: { onRemoved: { addListener: (fn) => { removedListener = fn; } } } }
  };
  vm.createContext(context);
  vm.runInContext(read("background/rate-limit.js"), context, { filename: "background/rate-limit.js" });
  const register = vm.runInContext("registerAiController", context);
  const cancel = vm.runInContext("cancelAiForSender", context);

  const c1 = new AbortController();
  register({ tab: { id: 5 } }, "vidA", c1, 2, "req-1", false);
  cancel({ tab: { id: 5 } }, "vidA", "");
  assert.equal(c1.signal.aborted, true, "empty string cutoff must cancel all focus generations");

  const c2 = new AbortController();
  register({ tab: { id: 9 } }, "vidB", c2, 1, "req-2", true);
  assert.equal(typeof removedListener, "function");
  removedListener(9);
  assert.equal(c2.signal.aborted, true, "closing tab must abort its in-flight requests");
});

test("AI_BATCH_INFLIGHT isolates per-subscriber cancellation and fans out progress", async () => {
  let finishRaw = null;
  let internalSignal = null;
  const context = {
    AbortController, Array, Date, Error, Map, Math, Number, Object, Promise, Set, String,
    YTDS_SHARED: shared,
    MAX_PROMPT_SOURCE_CHARS: 28000,
    AI_PROMPT_CACHE_VERSION: "v1",
    AI_BATCH_INFLIGHT: new Map(),
    getAiConfig: async () => ({
      endpoint: "https://api.example.test/v1/chat/completions",
      baseUrl: "https://api.example.test/v1",
      model: "m",
      endpointKind: "compatible",
      extraBody: {},
      extraBodyCanonical: "{}",
      contextPast: 0,
      contextFuture: 0,
      rateLimitRpm: 0
    }),
    aiResponseCacheId: () => "cache-key-1",
    readAiResponseCache: async () => null,
    writeAiResponseCache: async () => {},
    aiRequestCancelledError: () => Object.assign(new Error("cancelled"), { cancelled: true, errorCode: "AI_CANCELLED" }),
    aiRawCompletion: (_config, _messages, signal, _maxTokens, _temp, trace) => {
      internalSignal = signal;
      return new Promise((resolve) => {
        finishRaw = () => {
          trace.onTextDelta('[[0,0,"你好"]]\n[]\n', true);
          resolve({ raw: '[[0,0,"你好"]]\n[]\n', diagnostics: { attempts: [] } });
        };
      });
    }
  };
  vm.createContext(context);
  vm.runInContext(read("background/translation.js"), context, { filename: "background/translation.js" });
  const translate = vm.runInContext("aiTranslateBatch", context);
  const items = [{ id: "0", cueId: "0", text: "Hello", startMs: 0, endMs: 500, hardAfter: true }];

  const sub1 = new AbortController();
  const sub2 = new AbortController();
  const progress2 = [];
  const p1 = translate(items, "zh-CN", "en", [], [], false, "k1", sub1.signal, { requestId: "r1" });
  const p2 = translate(items, "zh-CN", "en", [], [], false, "k1", sub2.signal, {
    requestId: "r2",
    onProgress: (rows) => progress2.push(rows)
  });
  await new Promise((resolve) => setImmediate(resolve));

  sub1.abort();
  await assert.rejects(p1, (err) => err.cancelled === true);
  assert.equal(internalSignal.aborted, false, "aborting one subscriber must not abort shared fetch");

  finishRaw();
  const result2 = await p2;
  assert.equal(result2[0].translation, "你好");
  assert.ok(progress2.length >= 1, "second subscriber receives fanned-out progress");
});

test("marker-only leading JSONL stream falls back instead of returning empty success", async () => {
  let calls = 0;
  const context = {
    AbortController, Array, Date, Error, Map, Math, Number, Object, Promise, Set, String,
    YTDS_SHARED: shared,
    MAX_PROMPT_SOURCE_CHARS: 28000,
    AI_PROMPT_CACHE_VERSION: "v1",
    AI_BATCH_INFLIGHT: new Map(),
    getAiConfig: async () => ({
      endpoint: "https://api.example.test/v1/chat/completions",
      baseUrl: "https://api.example.test/v1",
      model: "m",
      endpointKind: "compatible",
      extraBody: {},
      extraBodyCanonical: "{}",
      contextPast: 0,
      contextFuture: 0,
      rateLimitRpm: 0
    }),
    aiResponseCacheId: () => "cache-key-marker",
    readAiResponseCache: async () => null,
    writeAiResponseCache: async () => {},
    aiRequestCancelledError: () => Object.assign(new Error("cancelled"), { cancelled: true, errorCode: "AI_CANCELLED" }),
    aiRawCompletion: async (_config, _messages, _signal, _maxTokens, _temp, trace) => {
      calls++;
      if (calls === 1) {
        trace.onTextDelta('[[0,0,""]]\nnot valid json\n', true);
        return { raw: '[[0,0,""]]\nnot valid json\n', diagnostics: { attempts: [] } };
      }
      return {
        raw: JSON.stringify({
          segments: [{ start: 0, end: 1, translation: "回退译文" }]
        }),
        diagnostics: { attempts: [] }
      };
    }
  };
  vm.createContext(context);
  vm.runInContext(read("background/translation.js"), context, { filename: "background/translation.js" });
  const translate = vm.runInContext("aiTranslateBatch", context);
  const items = [
    { id: "0", cueId: "0", text: "[Music]", startMs: 0, endMs: 300, hardAfter: false },
    { id: "1", cueId: "1", text: "Hello world", startMs: 300, endMs: 800, hardAfter: true }
  ];
  const result = await translate(items, "zh-CN", "en", [], [], false, "k-marker", null, {
    requestId: "r-marker", urgent: true
  });
  assert.equal(calls, 2, "marker-only prefix before malformed tail must trigger fallback");
  assert.equal(result.find((t) => t.id === "1").translation, "回退译文");
});

test("popup-only message handlers reject senders coming from content tabs", async () => {
  let messageListener = null;
  const context = {
    Array, Date, Error, Map, Math, Number, Object, Promise, Set, String,
    YTDS_SHARED: shared,
    chrome: {
      runtime: {
        onMessage: { addListener: (fn) => { messageListener = fn; } },
        onInstalled: { addListener: () => {} }
      },
      permissions: { onAdded: { addListener: () => {} } }
    },
    exportDebugLogs: async () => "logs",
    clearDebugLogs: async () => {},
    clearAiTranslationCache: async () => ({ clearedVideos: 0, clearedResponses: 0, videoId: "" }),
    currentAiTokenUsage: async () => ({}),
    resetAiTokenUsage: async () => ({})
  };
  vm.createContext(context);
  vm.runInContext(read("background/messages.js"), context, { filename: "background/messages.js" });

  for (const type of [
    "getDebugLogs", "clearDebugLogs", "clearTranslationCache",
    "getAiTokenUsage", "resetAiTokenUsage"
  ]) {
    const reply = await new Promise((resolve) => {
      messageListener({ type }, { tab: { id: 3 } }, resolve);
    });
    assert.equal(reply.ok, false, `${type} must reject content tab senders`);
  }
});

test("debug log storage retains rotated secrets in redaction set", async () => {
  let onChanged = null;
  let storedLocal = { aiApiKeys: { deepseek: "sk-oldsecret1234567890" } };
  const sessionData = {};
  const context = {
    Array, Date, Error, JSON, Map, Math, Number, Object, Promise, Set, String,
    setTimeout: () => 1, clearTimeout: () => {},
    YTDS_SHARED: shared,
    chrome: {
      runtime: { getManifest: () => ({ version: "1.6.0" }) },
      storage: {
        local: { get: async () => structuredClone(storedLocal) },
        session: {
          get: async () => structuredClone(sessionData),
          set: async (patch) => Object.assign(sessionData, structuredClone(patch)),
          remove: async (keys) => { for (const k of [].concat(keys)) delete sessionData[k]; }
        },
        onChanged: { addListener: (fn) => { onChanged = fn; } }
      }
    }
  };
  vm.createContext(context);
  vm.runInContext(read("background/state.js"), context, { filename: "background/state.js" });
  await vm.runInContext("debugHydrated", context);

  storedLocal = { aiApiKeys: { deepseek: "sk-newsecret0987654321" } };
  onChanged({ aiApiKeys: { newValue: storedLocal.aiApiKeys } }, "local");
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  vm.runInContext('appendDebug("bg", "evt", { a: "sk-oldsecret1234567890", b: "sk-newsecret0987654321" })', context);
  const exported = await vm.runInContext("exportDebugLogs()", context);
  assert.equal(exported.includes("sk-oldsecret1234567890"), false);
  assert.equal(exported.includes("sk-newsecret0987654321"), false);
});

// ---- content/ regressions ---------------------------------------------------

test("ledger hydration survives startCueLoop and seek token rotations and repaints", async () => {
  const localData = {};
  const repaints = [];
  const context = {
    Array, Date, Error, JSON, Map, Math, Number, Object, Promise, Set, String,
    setTimeout, clearTimeout, queueMicrotask,
    YTDS_SHARED: shared,
    ...contentConstants(),
    settings: {
      enabled: true, targetLang: "zh-CN", aiBaseUrl: "https://api.deepseek.com",
      aiModel: "deepseek-v4-flash", aiContextPast: 1, aiContextFuture: 1, aiExtraBodyRevision: 1
    },
    chrome: {
      storage: {
        local: {
          get: async (keys) => {
            const out = {};
            if (typeof keys === "string") {
              if (keys in localData) out[keys] = structuredClone(localData[keys]);
              return out;
            }
            if (Array.isArray(keys)) {
              for (const k of keys) if (k in localData) out[k] = structuredClone(localData[k]);
              return out;
            }
            for (const [k, def] of Object.entries(keys || {})) {
              out[k] = k in localData ? structuredClone(localData[k]) : structuredClone(def);
            }
            return out;
          },
          set: async (patch) => Object.assign(localData, structuredClone(patch)),
          remove: async (keys) => { for (const k of [].concat(keys)) delete localData[k]; }
        }
      }
    },
    videoIdFromLocation: () => "vid12345678",
    extensionContextAlive: () => true,
    sendRuntimeMessage: () => true,
    emitDebug: () => {},
    groupKey: (id) => `${context.captionSession.cueVideoId} g${id}`,
    mergeCueTexts: (items) => items.map((item) => item.text).join(" "),
    aiRequestBatch: () => {},
    repaintActiveAiTranslation: () => repaints.push("repaint"),
    cacheAiDisplayNeighborhood: () => {},
    clearAiSeekSettle: () => {},
    clearPendingTimer: () => {},
    resetSemanticCommitTimeline: () => {}
  };
  vm.createContext(context);
  vm.runInContext(read("content/session.js"), context, { filename: "content/session.js" });
  vm.runInContext(read("content/translation-ledger.js"), context, { filename: "content/translation-ledger.js" });
  context.captionSession = vm.runInContext("captionSession", context);

  const session = context.captionSession;
  session.cueVideoId = "vid12345678";
  session.cueTrackSignature = "sig-1";
  session.cueTrackKind = "asr";
  session.cueSourceLang = "en";
  session.selectedCaptionTrackId = "auto";
  session.sentGroups = [
    { startIdx: 0, endIdx: 0, text: "Hello", start: 0, end: 500 },
    { startIdx: 1, endIdx: 1, text: "world.", start: 500, end: 1000 }
  ];
  session.semanticGroupToCommitRegion = [0, 0];
  session.activeGroupIdx = 0;

  // Populate ledger and flush to local storage.
  await vm.runInContext("loadAiTranslationLedger()", context);
  vm.runInContext('recordAiLedgerUnits([{ unitId: "u0", members: [0, 1], source: "Hello world.", translation: "你好世界。" }])', context);
  await vm.runInContext("flushAiLedger()", context);

  // Clear caches, start loading ledger again, then rotate captionSession token
  // (as startCueLoop / seek does) BEFORE local storage resolves.
  session.transCache.clear();
  session.semanticUnitCache.clear();
  session.semanticSourceCache.clear();
  const loadPromise = vm.runInContext("loadAiTranslationLedger()", context);
  vm.runInContext('invalidateCaptionSession("cue-loop-start")', context);
  await loadPromise;

  assert.equal(session.transCache.get("vid12345678 g0"), "你好世界。");
  assert.ok(repaints.length >= 1, "hydrating the ledger must repaint the active cue");
});

test("aiSkipCommittedBlock clamps limitEnd before a later cached block even when cursor is uncached", () => {
  const context = {
    Array, Date, Map, Math, Number, Object, Set, String,
    YTDS_SHARED: shared,
    settings: { enabled: true },
    groupKey: (id) => `v g${id}`,
    emitDebug: () => {},
    captionSession: {
      cueVideoId: "v",
      sentGroups: Array.from({ length: 100 }, (_v, i) => ({ text: `w${i}` })),
      semanticCommitRegions: [{ start: 0, end: 99 }],
      semanticCommitStateByRegion: new Map(),
      transCache: new Map()
    }
  };
  for (let id = 40; id <= 59; id++) context.captionSession.transCache.set(`v g${id}`, "cached");
  const state = shared.commitStateCreate({ start: 0, end: 99 }, 64);
  context.captionSession.semanticCommitStateByRegion.set(0, state);
  vm.createContext(context);
  vm.runInContext(read("content/translation-ledger.js"), context, { filename: "content/translation-ledger.js" });
  vm.runInContext("aiSkipCommittedBlock(0, captionSession.semanticCommitStateByRegion.get(0))", context);

  assert.equal(state.cursor, 0);
  assert.equal(state.limitEnd, 39, "limitEnd must stop before cached block at 40");
});

test("aiResponseWithBufferedProgress never resurrects rewound units or masks transport errors", () => {
  const context = {
    Array, Date, Map, Math, Number, Object, Set, String,
    YTDS_SHARED: shared,
    ...contentConstants(),
    captionSession: {
      cueVideoId: "v",
      transCache: new Map()
    }
  };
  vm.createContext(context);
  vm.runInContext(read("content/semantic-policy.js"), context, { filename: "content/semantic-policy.js" });
  vm.runInContext(read("content/semantic-requests.js"), context, { filename: "content/semantic-requests.js" });
  vm.runInContext(read("content/semantic-results.js"), context, { filename: "content/semantic-results.js" });
  vm.runInContext(read("content/semantic-lookahead.js"), context, { filename: "content/semantic-lookahead.js" });
  vm.runInContext(read("content/semantic.js"), context, { filename: "content/semantic.js" });
  const merge = vm.runInContext("aiResponseWithBufferedProgress", context);

  const req = {
    requestStart: 0, requestEnd: 10, commitFloor: 0, limitEnd: 50, effectiveGuardItems: 2,
    progressTranslations: [
      { id: "0", unitId: "u0", translation: "a" },
      { id: "1", unitId: "u1-rewound", translation: "rewound" }
    ]
  };
  const authoritative = { ok: true, translations: [{ id: "0", unitId: "u0", translation: "a" }] };
  const mergedOk = merge(req, authoritative, { cursor: 0, commitFloor: 0 });
  assert.equal(mergedOk.translations.length, 1, "authoritative ok response must not resurrect rewound units");

  const emptyFailureReq = { ...req, progressTranslations: [{ id: "9", unitId: "u-guard", translation: "guarded" }] };
  const failed = { ok: false, errorCode: "AI_TIMEOUT", error: "timed out" };
  const mergedErr = merge(emptyFailureReq, failed, { cursor: 0, commitFloor: 0 });
  assert.equal(mergedErr.ok, false, "uncommittable buffered output must not turn an error into ok: true");
  assert.equal(mergedErr.errorCode, "AI_TIMEOUT");
});

test("fullyCachedAiCues builds multi-unit export rows from sentGroups", () => {
  const context = {
    Array, Date, Map, Math, Number, Object, Set, String,
    chrome: { runtime: { onMessage: { addListener: () => {} } } },
    groupKey: (id) => `v g${id}`,
    captionSession: {
      cueVideoId: "v",
      cueList: [{ start: 0, end: 2000, text: "Hello world. Bye now." }],
      sentGroups: [
        { start: 0, end: 500, text: "Hello" },
        { start: 500, end: 1000, text: "world." },
        { start: 1000, end: 1500, text: "Bye" },
        { start: 1500, end: 2000, text: "now." }
      ],
      transCache: new Map([
        ["v g0", "你好世界。"],
        ["v g1", "你好世界。"],
        ["v g2", "再见。"],
        ["v g3", "再见。"]
      ]),
      semanticUnitCache: new Map([
        ["v g0", "u0"], ["v g1", "u0"],
        ["v g2", "u1"], ["v g3", "u1"]
      ]),
      semanticSourceCache: new Map([
        ["v g0", "Hello world."], ["v g1", "Hello world."],
        ["v g2", "Bye now."], ["v g3", "Bye now."]
      ])
    }
  };
  vm.createContext(context);
  vm.runInContext(read("content/export.js"), context, { filename: "content/export.js" });
  const exported = vm.runInContext("fullyCachedAiCues()", context);
  assert.equal(exported.length, 2);
  assert.equal(exported[0].text, "Hello world.");
  assert.equal(exported[0].trans, "你好世界。");
  assert.equal(exported[1].text, "Bye now.");
  assert.equal(exported[1].trans, "再见。");

  context.captionSession.transCache.delete("v g3");
  assert.equal(vm.runInContext("fullyCachedAiCues()", context), null);
});

// ---- inject/ & popup/ regressions -------------------------------------------

test("inject caption-tracks guards missing audioTrack and rejects third-party origins", () => {
  const context = {
    URL,
    location: { href: "https://www.youtube.com/watch?v=abcdefghijk" },
    ytInitialPlayerResponse: {
      streamingData: { adaptiveFormats: [{ itag: 137 }, { audioTrack: { id: "en.4" } }] },
      captions: {
        playerCaptionsTracklistRenderer: {
          audioTracks: [null, { audioTrackId: "en.4" }],
          captionTracks: [
            { baseUrl: "https://evil.example/api/timedtext?v=abcdefghijk&lang=en", languageCode: "en" },
            { baseUrl: "https://www.youtube.com/api/timedtext?v=abcdefghijk&lang=en", languageCode: "en" }
          ]
        }
      }
    }
  };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(read("inject/caption-tracks.js"), context, { filename: "inject/caption-tracks.js" });
  const catalog = vm.runInContext("window.__ytdsCaptionTrackCatalog.scan('abcdefghijk')", context);
  assert.equal(catalog.tracks.length, 1, "third-party timedtext URL must be rejected");
  assert.equal(catalog.tracks[0].languageCode, "en");
});

test("inject track-transport decodes entities without DOMParser and ignores HTML <p> error pages", async () => {
  let fetched = false;
  const context = {
    URL, AbortController, setTimeout, clearTimeout,
    location: { href: "https://www.youtube.com/watch?v=abcdefghijk" },
    fetch: async () => { fetched = true; return { ok: true, status: 200, text: async () => "{}" }; }
  };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(read("inject/track-transport.js"), context, { filename: "inject/track-transport.js" });
  const transport = context.window.__ytdsCaptionTrackTransport;

  assert.deepEqual(
    Array.from(transport.parseCaptionResponse("<html><body><p>Access Denied</p></body></html>")),
    [],
    "HTML <p> without t= must not parse as cue at start 0"
  );
  const xml = transport.parseCaptionResponse(
    '<timedtext><p data-t="999" t="1500" d="1000">Caf&#233; &#x26; &quot;Tea&quot;</p></timedtext>'
  );
  assert.equal(xml.length, 1);
  assert.equal(xml[0].start, 1500, "attribute boundary must ignore data-t");
  assert.equal(xml[0].text, 'Café & "Tea"');

  await assert.rejects(
    transport.fetchCaptionCues("https://evil.example/api/timedtext?v=abcdefghijk&lang=en"),
    /not allowed/
  );
  assert.equal(fetched, false);
});

test("inject.js arms the 6s nocues watchdog when no timedtext URL was seen yet and rejects cross-video URLs", async () => {
  const listeners = new Map();
  const posts = [];
  const timers = [];
  const context = {
    URL, AbortController,
    location: { href: "https://www.youtube.com/watch?v=videoOne111", origin: "https://www.youtube.com" },
    YTDS_SHARED: shared,
    XMLHttpRequest: function XMLHttpRequest() {},
    performance: { getEntriesByType: () => [] },
    setTimeout: (fn, delay) => { timers.push({ fn, delay }); return timers.length; },
    clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].cancelled = true; },
    setInterval: () => 1,
    clearInterval: () => {}
  };
  context.XMLHttpRequest.prototype.open = function open() {};
  context.XMLHttpRequest.prototype.send = function send() {};
  context.window = context;
  context.addEventListener = (type, cb) => listeners.set(type, cb);
  context.postMessage = (msg) => posts.push(msg);
  context.fetch = async () => ({ ok: true, status: 200, headers: { get: () => "" }, text: async () => "", clone: () => ({ text: async () => "" }) });

  vm.createContext(context);
  for (const file of ["inject/caption-tracks.js", "inject/track-transport.js", "inject/translation-track.js", "inject/network-hooks.js", "inject.js"]) {
    vm.runInContext(read(file), context, { filename: file });
  }
  context.onMessage = listeners.get("message");
  vm.runInContext(`onMessage({
    source: window,
    origin: location.origin,
    data: { source: "ytds-content", type: "config", nonce: 1, captionTrackId: "auto" }
  })`, context);
  const watchdog = timers.find((t) => t.delay === 6000 && !t.cancelled);
  assert.ok(watchdog, "6s nocues watchdog must be armed when sourceUrl is empty");
  watchdog.fn();
  assert.equal(posts.some((p) => p.type === "nocues" && p.reason === "timedtext-not-seen"), true);

  // Cross-video timedtext URL must be ignored (no fetch/capture).
  await vm.runInContext('window.fetch("https://www.youtube.com/api/timedtext?v=otherVideo2&lang=en&pot=x")', context);
  assert.equal(posts.some((p) => p.type === "diagnostic" && p.event === "timedtext-captured"), false);
});

test("popup aiBaseUrl rejects invalid URLs without writing to sync or wiping profile credentials", async () => {
  const listeners = new Map();
  const statusEl = { textContent: "", hidden: true, classList: { add() {}, remove() {} } };
  const baseInput = { value: "http://evil.example/v1", addEventListener: (ev, fn) => listeners.set(`base:${ev}`, fn) };
  const modelInput = { value: "   ", addEventListener: (ev, fn) => listeners.set(`model:${ev}`, fn) };
  const dummyEl = () => ({ value: "", hidden: true, textContent: "", addEventListener() {}, classList: { add() {}, remove() {} } });
  const setKeys = [];
  const profileUpdates = [];
  const nodes = {
    aiBaseUrl: baseInput, aiModel: modelInput, aiStatus: statusEl,
    aiGrantPermission: dummyEl(), targetLang: dummyEl(), aiApiKey: dummyEl(),
    toggleApiKey: dummyEl(), clearApiKey: dummyEl(), aiExtraBody: dummyEl(),
    aiContextPast: dummyEl(), aiContextFuture: dummyEl(), aiPrefetchBatches: dummyEl(),
    aiRequestItems: dummyEl(), aiRateLimitRpm: dummyEl(), aiMaxConcurrency: dummyEl()
  };
  const context = {
    YTDS_SHARED: shared,
    state: { aiBaseUrl: "https://api.deepseek.com", aiModel: "deepseek-v4-flash" },
    $: (id) => nodes[id] || null,
    t: (_k, fallback) => fallback,
    setKey: (k, v) => setKeys.push([k, v]),
    flushAiExtraBodySave: async () => {},
    loadCurrentAiApiKey: async () => "secret-key",
    loadCurrentAiExtraBody: async () => "{}",
    updateActiveAiConfigProfile: async (patch) => profileUpdates.push(patch),
    chrome: { permissions: { contains: async () => true } }
  };
  vm.createContext(context);
  vm.runInContext(read("popup/ai-controls.js"), context, { filename: "popup/ai-controls.js" });
  vm.runInContext("wireAiConnectionControls()", context);

  await listeners.get("base:change")({ target: baseInput });
  await listeners.get("model:change")({ target: modelInput });

  assert.deepEqual(setKeys, [], "invalid baseUrl/model must never be persisted to sync");
  assert.deepEqual(profileUpdates, [], "invalid baseUrl/model must never overwrite active profile");
  assert.equal(statusEl.hidden, false);
});

test("popup config restore writes local storage before sync storage and rejects blank numbers", async () => {
  const order = [];
  const context = {
    YTDS_SHARED: shared,
    state: { ...shared.DEFAULTS },
    chrome: {
      storage: {
        local: { set: async () => order.push("local.set") },
        sync: {
          get: async () => ({ aiExtraBodyRevision: 1 }),
          set: async () => order.push("sync.set")
        }
      }
    },
    crypto: { randomUUID: () => "id-1" },
    t: (_k, fallback) => fallback,
    TextEncoder, URL, Date, Math, Set
  };
  vm.createContext(context);
  vm.runInContext(read("popup/ai-profiles.js"), context, { filename: "popup/ai-profiles.js" });
  vm.runInContext(read("popup/config-transfer.js"), context, { filename: "popup/config-transfer.js" });

  assert.equal(vm.runInContext('configFiniteNumber("", 24, 12, 48)', context), 24);
  assert.equal(vm.runInContext("configFiniteNumber(null, 24, 12, 48)", context), 24);
  assert.equal(vm.runInContext("configFiniteNumber(false, 24, 12, 48)", context), 24);

  const backup = {
    format: "captionai-duo-settings",
    version: 1,
    settings: { ...shared.DEFAULTS },
    local: {
      aiApiKeys: { deepseek: "k" },
      aiExtraBodyProfiles: {},
      aiConfigProfileStoreV1: {
        activeId: "p1",
        profiles: [{ id: "p1", name: "DeepSeek", baseUrl: "https://api.deepseek.com", model: "deepseek-v4-flash" }]
      }
    }
  };
  context.backup = backup;
  await vm.runInContext("restoreConfigBackup(backup)", context);
  assert.deepEqual(order, ["local.set", "sync.set"]);
});

test("initializeAiConfigProfiles names default profiles from state.aiBaseUrl", async () => {
  let savedStore = null;
  const context = {
    YTDS_SHARED: shared,
    state: {
      ...shared.DEFAULTS,
      aiBaseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      aiModel: "gemini-3.1-flash-lite-preview"
    },
    $: () => null,
    t: (_k, fallback) => fallback,
    chrome: {
      storage: {
        local: {
          get: async () => ({ aiApiKeys: {}, aiExtraBodyProfiles: {}, aiConfigProfileStoreV1: null }),
          set: async (patch) => { if (patch.aiConfigProfileStoreV1) savedStore = patch.aiConfigProfileStoreV1; }
        },
        sync: { set: async () => {} }
      }
    },
    crypto: { randomUUID: () => "id-1" },
    URL, Date, Math
  };
  vm.createContext(context);
  vm.runInContext(read("popup/ai-profiles.js"), context, { filename: "popup/ai-profiles.js" });
  await vm.runInContext("initializeAiConfigProfiles()", context);
  assert.equal(savedStore.profiles[0].name, "Gemini");
});
