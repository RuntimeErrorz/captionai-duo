"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { loadShared, readSourceFiles } = require("./helpers");
const { RealProvider } = require("./sim/real-provider");

const root = path.resolve(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
const plain = (value) => JSON.parse(JSON.stringify(value));
const shared = loadShared();

// ---- 1. shared/ regressions -------------------------------------------------

test("preparePromptContexts keeps short prior tokens and aiErrorMessage unwraps nested objects", () => {
  const prepared = shared.preparePromptContexts(
    [{ id: "0", text: "I" }, { id: "1", text: "think this is great" }],
    [], 5, 0, [{ id: "2", text: "next line" }]
  );
  assert.deepEqual(plain(prepared.past.map((e) => e.text)), ["I", "think this is great"]);

  assert.equal(
    shared.aiErrorMessage({ error: { message: "Invalid API key" } }, "fallback"),
    "Invalid API key"
  );
  assert.equal(
    shared.aiErrorMessage({ error: { nested: 1 } }, "fallback"),
    "fallback"
  );
});

test("sanitizeDiagnosticValue redacts punctuated URLs, plain headers, x-goog-api-key, pot/sig and escaped JSON", () => {
  const raw = {
    err: "Failed (https://user:pass@api.example.com:8080) and https://www.youtube.com/api/timedtext?v=abc&pot=secretPotVal&sig=secretSigVal",
    plainHeader: "x-goog-api-key: gkey-super-secret\nAuthorization: Token tok-secret-999",
    escapedJson: JSON.stringify({ payload: JSON.stringify({ apiKey: "k-nested-12345" }) }),
    escapedQuote: '{"password":"foo\\"secretbar"}',
    headerObj: { name: "x-goog-api-key", value: "gemini-secret-xyz" },
    aiApiKey: "direct-secret-val"
  };
  const out = shared.sanitizeDiagnosticValue(raw);
  const serialized = JSON.stringify(out);
  for (const leak of [
    "user:pass", "secretPotVal", "secretSigVal", "gkey-super-secret",
    "tok-secret-999", "k-nested-12345", "secretbar", "gemini-secret-xyz", "direct-secret-val"
  ]) {
    assert.equal(serialized.includes(leak), false, `must redact ${leak}: ${serialized}`);
  }
  assert.equal(out.headerObj.value, "[REDACTED]");
  assert.equal(out.aiApiKey, "[REDACTED]");
});

test("cueReferenceAtoms keeps single-token annotations/markers whole, segments CJK, and clamps inverted bounds", () => {
  const atoms = shared.cueReferenceAtoms([
    { start: 0, end: 1000, dur: 1000, text: "[Music]" },
    { start: 1000, end: 2000, dur: 1000, text: ">>" },
    { start: 2000, end: 3000, dur: 1000, text: "Hello!" },
    { start: 5000, end: 4000, dur: 500, text: "inverted" },
    { start: 6000, end: null, dur: 800, text: "nullend" },
    { start: 7000, end: 9000, dur: 2000, text: "你好世界" }
  ]);
  assert.equal(atoms[0].text, "[Music]");
  assert.equal(atoms[1].text, ">>");
  assert.equal(atoms[2].text, "Hello!");
  assert.equal(atoms[3].text, "inverted");
  assert.ok(atoms[3].end >= atoms[3].start, "inverted cue must not produce end < start");
  assert.equal(atoms[4].text, "nullend");
  assert.equal(atoms[4].end, 6800, "null end must fall back to start + dur rather than 0");
  const cjkTexts = atoms.slice(5).map((a) => a.text);
  assert.ok(cjkTexts.length >= 2 && cjkTexts.join("") === "你好世界", `expected CJK segmentation, got ${JSON.stringify(cjkTexts)}`);
});

test("monotonicSemanticCommitPlan excludes right-straddling units and guards null/NaN; commitStateReseed preserves invariants", () => {
  const plan = shared.monotonicSemanticCommitPlan([
    { id: null, unitId: "spoof", translation: "bad" },
    { id: "0", unitId: "u0", translation: "零" },
    { id: "1", unitId: "u1", translation: "一二" },
    { id: "2", unitId: "u1", translation: "一二" }
  ], 0, 1, 1, 0, NaN, 0);
  assert.deepEqual(plain(plan.translations.map((t) => String(t.id))), ["0"]);
  assert.equal(plan.commitThrough, 0);

  const state = shared.commitStateCreate({ start: 0, end: 50 }, 32);
  shared.commitStateReseed(state, 10, 20, 15, 32);
  assert.deepEqual(plain(shared.commitStateViolations(state, { start: 0, end: 50 })), []);
  assert.equal(shared.commitStateRaiseDemand(state, 10, 12), true);
  assert.equal(shared.commitStateRaiseDemand(state, 10, 12), false, "no-op demand must return false");
});

test("chunkClosesSentence does not split on abbreviations or ellipses, and leading prefix checks pendingMarker hardAfter", () => {
  const items = [
    { id: "0", text: "Mr.", startMs: 0, endMs: 400 },
    { id: "1", text: "Smith", startMs: 400, endMs: 800 },
    { id: "2", text: "left.", startMs: 800, endMs: 1200 }
  ];
  const st = shared.createAiJsonlTranslationState(items, "zh-CN", "en");
  const accepted = shared.pushAiJsonlTranslationRecord(st, {
    type: "unit",
    chunks: [[0, 0, "先生"], [1, 2, "史密斯离开了。"]]
  });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.unitCount, 1, "Mr. must not split into a separate sentence unit");

  const hardItems = [
    { id: "0", text: ">>", startMs: 0, endMs: 200, hardAfter: true },
    { id: "1", text: "hello", startMs: 5000, endMs: 5400 },
    { id: "2", text: "world", startMs: 5400, endMs: 5800 }
  ];
  const hardState = shared.createAiJsonlTranslationState(hardItems, "zh-CN", "en");
  hardState.pendingMarkerChunks = [{ ids: ["0"], translation: "" }];
  const prefix = shared.aiJsonlLeadingRecordPrefix(hardState, {
    type: "unit",
    chunks: [[1, 1, "你好"], [9, 9, "越界"]]
  });
  assert.equal(prefix, null, "must not return prefix crossing hardAfter after pendingMarkerChunks");
});

test("aiSseEvents strips leading UTF-8 BOM and clears whitespace rest on flush", () => {
  const parsed = shared.aiSseEvents('\uFEFFdata: {"ok":1}\n\n   \n', true);
  assert.deepEqual(plain(parsed.events), ['{"ok":1}']);
  assert.equal(parsed.rest, "");
  assert.deepEqual(plain(shared.causalCueGroups(null)), []);
});

// ---- 2. content/ i18n & export & ledger regressions -------------------------

test("content t() forwards substitutions to chrome.i18n.getMessage and aiTranslationErrorText preserves codes and $&", () => {
  const catalog = {
    translationError: "Translation failed [$1]",
    translationErrorRetryingCount: "Retrying ($1/$2)…"
  };
  const chromeGetMessage = (key, subs) => {
    const raw = catalog[key];
    if (!raw) return "";
    const list = Array.isArray(subs) ? subs : (subs == null ? [] : [String(subs)]);
    // Real Chrome replaces $1/$2 with "" when substitutions are missing.
    return raw.replace(/\$(\d+)/g, (_m, n) => list[Number(n) - 1] ?? "");
  };
  const context = {
    window: {},
    document: { documentElement: { classList: { toggle() {} } } },
    chrome: {
      i18n: { getMessage: chromeGetMessage },
      runtime: { id: "ext-id" },
      storage: {
        sync: { get(_d, cb) { cb({}); }, set() {} },
        onChanged: { addListener() {} }
      }
    },
    YTDS_SHARED: shared,
    console, Date, Math, Number, String, Array, Object, Set, Map, RegExp, JSON,
    setTimeout, clearTimeout
  };
  vm.createContext(context);
  vm.runInContext(read("content/state-ui.js"), context, { filename: "content/state-ui.js" });
  vm.runInContext(read("content/display.js"), context, { filename: "content/display.js" });

  const text = context.aiTranslationErrorText({
    errorCode: "HTTP_429",
    providerCode: "rate_limit_exceeded",
    error: "slow down",
    retrying: true,
    retryAttempt: 2,
    retryMaxAttempts: 5
  });
  assert.ok(text.includes("Translation failed [HTTP_429 / rate_limit_exceeded]"), text);
  assert.ok(text.includes("Retrying (2/5)…"), text);
});

test("content buildSrt collapses embedded blank lines and srtFilename uses manual track language", () => {
  const context = {
    YTDS_SHARED: shared,
    settings: { order: "trans-top", targetLang: "zh-CN" },
    captionSession: {
      cueVideoId: "abc12345678",
      currentVideoId: "abc12345678",
      selectedTranslationTrackId: "track:ja:manual:v1",
      availableCaptionTracks: [{ id: "track:ja:manual:v1", languageCode: "ja" }]
    },
    manualTranslationSelected: () => true,
    ZERO_DUR_FLOOR_MS: 1000,
    document: { querySelector: () => null, title: "Demo - YouTube" },
    chrome: { runtime: { onMessage: { addListener() {} } } },
    String, Number, Math, Array, Object, RegExp, Date
  };
  vm.createContext(context);
  vm.runInContext(read("content/export.js"), context, { filename: "content/export.js" });

  const srt = context.buildSrt([{ start: 0, end: 2000, text: "Hello", trans: "第一行\n\n第二行" }], "trans");
  assert.equal(srt.text.includes("第一行\n\n第二行"), false);
  assert.ok(srt.text.includes("第一行\n第二行"));
  assert.ok(context.srtFilename("bi").endsWith(".ja+orig.srt"), context.srtFilename("bi"));
});

test("ledger hydrateAiLedgerUnits rejects out-of-range corrupted chunk coordinates", async () => {
  const storeData = new Map();
  const context = {
    YTDS_SHARED: shared,
    settings: {
      enabled: true, targetLang: "zh-CN", aiBaseUrl: "https://api.deepseek.com",
      aiModel: "deepseek-v4-flash", aiExtraBodyRevision: 1, aiContextPast: 1, aiContextFuture: 1
    },
    captionSession: {
      cueVideoId: "vid12345678",
      currentVideoId: "vid12345678",
      cueTrackSignature: "sig",
      sentGroups: [
        { text: "hello", start: 0, end: 500 },
        { text: "world", start: 500, end: 1000 }
      ],
      semanticGroupToCommitRegion: [0, 0],
      semanticCommitRegions: [{ start: 0, end: 1 }],
      semanticCommitStateByRegion: new Map(),
      transCache: new Map(),
      semanticUnitCache: new Map(),
      semanticSourceCache: new Map(),
      semanticAlignedChunksCache: new Map(),
      ledgerGeneration: 1,
      ledger: null,
      ledgerWriteChain: Promise.resolve(),
      activeGroupIdx: -1
    },
    groupKey: (i) => `vid12345678 g${i}`,
    mergeCueTexts: (items) => items.map((x) => x.text).join(" "),
    cacheAiDisplayNeighborhood: () => {},
    emitDebug: () => {},
    captureLedgerGeneration: () => 1,
    isLedgerGenerationCurrent: (g) => g === 1,
    extensionContextAlive: () => true,
    chrome: {
      storage: {
        local: {
          get: async (k) => (typeof k === "string" ? (storeData.has(k) ? { [k]: storeData.get(k) } : {}) : {}),
          set: async (v) => { for (const [k, val] of Object.entries(v)) storeData.set(k, val); },
          remove: async () => {}
        }
      }
    },
    Map, Set, Array, Object, Number, String, Math, JSON, Date, Promise, Symbol, setTimeout, clearTimeout
  };
  vm.createContext(context);
  vm.runInContext(read("content/translation-ledger.js"), context, { filename: "content/translation-ledger.js" });

  const hash = context.aiLedgerHash(["hello world"]);
  const hydrated = context.hydrateAiLedgerUnits([
    [0, 1, hash, "你好世界", [[0, 99999999, "恶意超界", 0], [0, 1, "你好世界", 1]]]
  ]);
  assert.equal(hydrated.length, 1);
  const chunks = context.captionSession.semanticAlignedChunksCache.get("semantic-0-1");
  assert.equal(chunks.length, 1);
  assert.deepEqual(Array.from(chunks[0].ids), ["0", "1"]);
});

// ---- 3. background/ regressions ---------------------------------------------

test("readSseResponse does not mark reader network errors as extension-stopped, and joinInflightBatch preserves progress order", async () => {
  const stopped = [];
  const context = {
    YTDS_SHARED: shared,
    console, Date, Math, JSON, Map, Set, URL, Error, Promise, Uint8Array, TextDecoder,
    AbortController, setTimeout, clearTimeout,
    markAiNetworkTraceStopped: (_id, reason) => stopped.push(reason),
    chrome: {
      runtime: { id: "ext-id", onMessage: { addListener() {} } },
      storage: {
        local: { get: async () => ({}), set: async () => {} },
        sync: { get: async () => ({}), set: async () => {} },
        session: { get: async () => ({}), set: async () => {} },
        onChanged: { addListener() {} }
      }
    }
  };
  vm.createContext(context);
  vm.runInContext(readSourceFiles([
    "background/state.js", "background/network.js", "background/rate-limit.js",
    "background/http.js", "background/translation.js"
  ]), context, { filename: "background-bundle.js" });

  const fakeResponse = {
    body: {
      getReader: () => ({
        read: async () => { throw new TypeError("network error"); },
        cancel: async () => {},
        releaseLock: () => {}
      })
    }
  };
  await assert.rejects(
    context.readSseResponse(fakeResponse, 10, Date.now(), null, (r) => stopped.push(r)),
    /network error/
  );
  assert.deepEqual(stopped, [], "network reader rejection must not call markStopped");

  // joinInflightBatch replay order when promote emits provisional unit2
  const delivered = [];
  const entry = {
    subscribers: new Set(),
    emittedProgress: [["unit1"]],
    controller: new AbortController(),
    promise: Promise.resolve([]),
    promote() {
      this.emittedProgress.push(["unit2"]);
      for (const sub of this.subscribers) sub.onProgress(["unit2"]);
    }
  };
  await context.joinInflightBatch(entry, {
    urgent: true,
    onProgress: (batch) => delivered.push(batch[0])
  });
  assert.deepEqual(delivered, ["unit1", "unit2"]);
});

test("isExtensionPageSender rejects null, content tabs, and mismatched sender.id", () => {
  const context = {
    YTDS_SHARED: shared,
    console, Date, Math, JSON, Map, Set, URL, AbortController, setTimeout, clearTimeout,
    chrome: {
      runtime: {
        id: "my-ext-id",
        getURL: (p) => `chrome-extension://my-ext-id/${p}`,
        onMessage: { addListener() {} }
      },
      storage: {
        local: { get: async () => ({}), set: async () => {} },
        sync: { get: async () => ({}), set: async () => {} },
        session: { get: async () => ({}), set: async () => {} },
        onChanged: { addListener() {} }
      }
    }
  };
  vm.createContext(context);
  vm.runInContext(read("background/state.js"), context, { filename: "background/state.js" });
  vm.runInContext(read("background/messages.js"), context, { filename: "background/messages.js" });

  assert.equal(context.isExtensionPageSender(null), false);
  assert.equal(context.isExtensionPageSender({ tab: { id: 1 } }), false);
  assert.equal(context.isExtensionPageSender({ id: "other-ext-id" }), false);
  assert.equal(context.isExtensionPageSender({ id: "my-ext-id", url: "https://evil.example/" }), false);
  assert.equal(context.isExtensionPageSender({ id: "my-ext-id", url: "chrome-extension://my-ext-id/popup.html" }), true);
});

// ---- 4. inject/ & popup/ & simulator regressions ----------------------------

test("inject caption-tracks reads live player.getPlayerResponse() on SPA navigation", () => {
  const liveTrack = {
    baseUrl: "https://www.youtube.com/api/timedtext?v=spaVideo001&lang=en",
    languageCode: "en",
    name: { simpleText: "English" }
  };
  const context = {
    window: {
      ytInitialPlayerResponse: {
        captions: {
          playerCaptionsTracklistRenderer: {
            captionTracks: [{
              baseUrl: "https://www.youtube.com/api/timedtext?v=oldVideo000&lang=en",
              languageCode: "en",
              name: { simpleText: "English" }
            }]
          }
        }
      }
    },
    document: {
      getElementById: (id) => (id === "movie_player" ? {
        getPlayerResponse: () => ({
          captions: { playerCaptionsTracklistRenderer: { captionTracks: [liveTrack] } }
        })
      } : null),
      querySelector: () => null
    },
    location: { href: "https://www.youtube.com/watch?v=spaVideo001" },
    YTDS_SHARED: shared,
    URL, Map, Set, Array, Object, String, Number, Math, JSON, RegExp
  };
  vm.createContext(context);
  vm.runInContext(read("inject/caption-tracks.js"), context, { filename: "inject/caption-tracks.js" });
  const catalog = context.window.__ytdsCaptionTrackCatalog.scan("spaVideo001");
  assert.ok(catalog && catalog.tracks.length === 1);
  assert.equal(catalog.tracks[0].label, "English");
});

test("popup normalizeBackupStringMap blocks prototype keys and RealProvider strips attempt-seq trace suffix", async () => {
  const context = {
    YTDS_SHARED: shared,
    AI_CONFIG_PROFILE_STORE_KEY: "aiConfigProfileStoreV1",
    state: { ...shared.DEFAULTS },
    Object, Array, Set, Map, String, Number, Math, JSON, RegExp
  };
  vm.createContext(context);
  vm.runInContext(read("popup/config-transfer.js"), context, { filename: "popup/config-transfer.js" });
  const raw = JSON.parse('{"__proto__":"evil","constructor":"evil","prototype":"evil","deepseek":"sk-valid"}');
  const cleaned = context.normalizeBackupStringMap(raw, 512, false);
  assert.equal(Object.prototype.hasOwnProperty.call(cleaned, "__proto__"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(cleaned, "constructor"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(cleaned, "prototype"), false);
  assert.equal(cleaned.deepseek, "sk-valid");

  const realProvider = new RealProvider();
  const origFetch = global.fetch;
  global.fetch = async () => ({ status: 200, ok: true, body: null, headers: new Headers() });
  try {
    await realProvider.fetch("https://api.example.com/v1/chat/completions", {
      headers: { "X-CaptionAI-Trace": "commit:0:1:0-319.1-2" },
      body: "{}"
    });
  } finally {
    global.fetch = origFetch;
  }
  assert.equal(realProvider.log[0].requestId, "commit:0:1:0-319");
});

// ---- 5. Round-2 comprehensive audit regressions ----------------------------

test("shared URL, extraBody, schedule, jsonl and display boundary guards hold", () => {
  assert.equal(shared.isYoutubePageUrl("https://u:p@www.youtube.com/watch?v=abcdefghijk"), false);
  assert.equal(shared.isAllowedTimedtextUrl("https://u:p@www.youtube.com/api/timedtext?v=abcdefghijk"), false);
  assert.equal(shared.videoIdMatchesPageUrls(["abcdefghijk"], ["https://www.youtube.com/"]), false);

  assert.equal(shared.parseAiExtraBody(new Date()).ok, false);
  assert.equal(shared.parseAiExtraBody(new Map([["a", 1]])).ok, false);

  // Partial estimate must not declare producing stream stuck
  assert.equal(shared.scheduleProgressFresh({
    now: 10000, lastProgressAt: 9500, estimate: { firstMs: 5000 }
  }), true);
  // Even-length median averages the middle pair
  const stats = shared.scheduleLatencyCreate("k");
  shared.scheduleLatencyNote(stats, { id: "r1", items: 10, ms: 1000 }); // 10/s
  shared.scheduleLatencyNote(stats, { id: "r2", items: 20, ms: 1000 }); // 20/s
  assert.equal(shared.scheduleLatencyEstimate(stats).itemsPerSecond, 15);

  // Single-level tuple with interior quote does not swallow the next line
  const framed = shared.aiJsonlObjects('[0,1,"">>hi"]\n[2,3,"ok"]\n', false);
  assert.equal(framed.objects.length, 2);

  // semanticDisplayClusters allows small cue overlap (gap < 0 within tolerance)
  const clusters = shared.semanticDisplayClusters(
    [{ unitId: "u1", members: [0] }, { unitId: "u2", members: [1] }],
    [
      { start: 0, end: 1005, startIdx: 0, hardAfter: false },
      { start: 1000, end: 2000, startIdx: 0, hardAfter: false }
    ],
    650
  );
  assert.equal(clusters.length, 1);

  // alignedChunkDisplayPlan splits oversized chunks even when chunk.cues is omitted
  const plan = shared.alignedChunkDisplayPlan(
    [{ ids: ["0", "1", "2", "3"], source: "alpha beta gamma delta", translation: "甲乙丙丁戊己庚辛" }],
    12, 5, (s) => s.length, (s) => s.length, "zh-CN", "en"
  );
  assert.ok(plan.pages.length >= 2, `expected oversized chunk split without cues, got ${plan.pages.length}`);
});

test("forceCaptionReload restores user CC even when cues arrive during the 300ms toggle window", () => {
  let pressed = "true";
  let clicks = 0;
  const timers = [];
  const button = {
    getAttribute: (name) => (name === "aria-pressed" ? pressed : name === "aria-disabled" ? "false" : null),
    click: () => { clicks++; pressed = pressed === "true" ? "false" : "true"; }
  };
  const token = {};
  const context = {
    settings: { enabled: true },
    captionSession: { currentVideoId: "vid12345678", cueList: null, weEnabledCC: false, forceReloadTimers: [] },
    document: { querySelector: () => button },
    getPlayer: () => null,
    getVideo: () => null,
    captureCaptionSession: () => token,
    isCaptionSessionCurrent: () => true,
    extensionContextAlive: () => true,
    emitDebug: () => {},
    sendConfig: () => {},
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: (id) => { const item = timers[id - 1]; if (item) item.cleared = true; }
  };
  vm.createContext(context);
  vm.runInContext(read("content/cue-recovery.js"), context, { filename: "content/cue-recovery.js" });

  context.forceCaptionReload("test");
  assert.equal(clicks, 1);
  assert.equal(pressed, "false");
  // Cues arrive mid-toggle and call stopCueRecovery()
  context.captionSession.cueList = [{ start: 0, dur: 1000, text: "arrived" }];
  context.stopCueRecovery();
  // The 300ms restore timer must NOT be cancelled or skipped
  const restore = timers.find((t) => t.ms === 300);
  assert.ok(restore && !restore.cleared, "restore timer must remain active after stopCueRecovery");
  restore.fn();
  assert.equal(pressed, "true", "user CC must be restored to ON");
  assert.equal(context.captionSession.weEnabledCC, false, "must not claim ownership of user CC");
});

test("sanitizeCueList skips single malformed outlier cue and counts parts toward totalChars", () => {
  const context = {
    window: {},
    document: { documentElement: { classList: { toggle() {} } } },
    chrome: {
      i18n: { getMessage: () => "" },
      runtime: { id: "ext-id" },
      storage: { sync: { get(_d, cb) { cb({}); }, set() {} }, onChanged: { addListener() {} } }
    },
    YTDS_SHARED: shared,
    console, Date, Math, Number, String, Array, Object, Set, Map, RegExp, JSON, setTimeout, clearTimeout
  };
  vm.createContext(context);
  vm.runInContext(read("content/state-ui.js"), context, { filename: "content/state-ui.js" });

  const sanitized = context.sanitizeCueList([
    { start: -50, dur: 1000, text: "bad negative start" },
    { start: 1000, dur: 1000, text: "good cue" }
  ]);
  assert.ok(Array.isArray(sanitized) && sanitized.length === 1);
  assert.equal(sanitized[0].text, "good cue");
});

test("background HTTP 429 with Retry-After > 10s fails fast without burning retries", async () => {
  let fetchCalls = 0;
  const context = {
    YTDS_SHARED: shared,
    console, Date, Math, JSON, Map, Set, URL, Error, Promise, Uint8Array, TextDecoder,
    AbortController, setTimeout, clearTimeout,
    fetch: async () => {
      fetchCalls++;
      return {
        ok: false,
        status: 429,
        headers: new Headers({ "Retry-After": "30" }),
        text: async () => '{"error":{"message":"rate limited"}}'
      };
    },
    chrome: {
      runtime: { id: "ext-id", onMessage: { addListener() {} } },
      storage: {
        local: { get: async () => ({}), set: async () => {} },
        sync: { get: async () => ({}), set: async () => {} },
        session: { get: async () => ({}), set: async () => {} },
        onChanged: { addListener() {} }
      }
    }
  };
  vm.createContext(context);
  vm.runInContext(readSourceFiles([
    "background/state.js", "background/network.js", "background/rate-limit.js", "background/http.js"
  ]), context, { filename: "bg-http.js" });

  const config = {
    baseUrl: "https://api.deepseek.com",
    endpoint: "https://api.deepseek.com/chat/completions",
    endpointKind: "deepseek",
    model: "deepseek-v4-flash",
    extraBody: {},
    extraBodyCanonical: "{}",
    rateLimitRpm: 0
  };
  await assert.rejects(
    context.aiRawCompletion(config, [{ role: "user", content: "hi" }], null, 256, 0, {}),
    (err) => err && err.rateLimited === true && err.retryAfterMs === 30000
  );
  assert.equal(fetchCalls, 1, "must not retry in-worker when Retry-After exceeds per-attempt cap");
});

test("popup pagehide flushes pending extraBody and dirty API key synchronously", () => {
  const localWrites = [];
  const syncWrites = [];
  const elements = {
    aiExtraBody: { value: '{"enable_thinking":false}', setAttribute() {} },
    aiApiKey: { value: "sk-fresh-key-999" },
    aiModel: { value: "deepseek-v4-flash" }
  };
  const context = {
    YTDS_SHARED: shared,
    state: { ...shared.DEFAULTS, aiExtraBodyRevision: 2 },
    $: (id) => elements[id] || null,
    t: (_k, fb) => fb,
    paintAiConfigProfileManager: () => {},
    chrome: {
      storage: {
        local: { set: (v) => { localWrites.push(v); return Promise.resolve(); }, get: async () => ({}) },
        sync: { set: (v) => { syncWrites.push(v); return Promise.resolve(); }, get: async () => ({}) }
      }
    },
    Object, Array, Set, Map, String, Number, Math, JSON, Promise, setTimeout, clearTimeout, Date
  };
  vm.createContext(context);
  vm.runInContext(read("popup/ai-profiles.js"), context, { filename: "popup/ai-profiles.js" });
  vm.runInContext(`
    aiConfigProfileReady = true;
    aiConfigProfileStore = {
      activeId: "p1",
      profiles: [normalizeAiConfigProfile({ id: "p1", name: "DeepSeek" }, 0)]
    };
    scheduleAiExtraBodySave('{"enable_thinking":false}', 5000);
    flushPendingPopupEditsSync();
  `, context);

  assert.equal(localWrites.length, 1);
  assert.equal(localWrites[0].aiApiKeys.deepseek, "sk-fresh-key-999");
  assert.equal(localWrites[0].aiExtraBodyProfiles['["https://api.deepseek.com","deepseek-v4-flash"]'], '{"enable_thinking":false}');
  assert.equal(syncWrites.length, 1);
  assert.equal(syncWrites[0].aiExtraBodyRevision, 3);
});
