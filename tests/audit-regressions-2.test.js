"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { loadShared, readSourceFiles } = require("./helpers");

const root = path.resolve(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
const plain = (value) => JSON.parse(JSON.stringify(value));
const shared = loadShared();

// ---- 1. shared/ regressions -------------------------------------------------

test("normalizeAiBaseUrl returns empty string for blank/invalid URLs and aiCredentialScope never falls back to deepseek", () => {
  assert.equal(shared.normalizeAiBaseUrl(""), "");
  assert.equal(shared.normalizeAiBaseUrl("   "), "");
  assert.equal(shared.normalizeAiBaseUrl("http://evil.com/v1"), "");
  assert.equal(shared.aiCredentialScope(""), "");
  assert.equal(shared.aiCredentialScope("http://evil.com/v1"), "");
  assert.equal(shared.aiCredentialScope("not-a-url"), "");
  assert.equal(shared.aiCredentialScope("https://user:pass@evil.com/v1"), "");
  assert.equal(shared.aiCredentialScope("https://api.deepseek.com"), "deepseek");
  assert.equal(shared.aiCredentialScope("https://gateway.example/v1"), "custom:https://gateway.example/v1");
});

test("cueReferenceAtoms preserves JSON3 word offsets on punctuated multi-word cues", () => {
  const atoms = shared.cueReferenceAtoms([
    {
      start: 0,
      end: 2000,
      dur: 2000,
      text: "hello, world.",
      parts: [
        { text: "hello,", offsetMs: 0 },
        { text: " world.", offsetMs: 1200 }
      ]
    }
  ]);
  assert.equal(atoms.length, 2);
  assert.equal(atoms[0].text, "hello,");
  assert.equal(atoms[0].timed, true);
  assert.equal(atoms[0].start, 0);
  assert.equal(atoms[1].text, "world.");
  assert.equal(atoms[1].timed, true);
  assert.equal(atoms[1].start, 1200);
});

test("alignedTranslationsFromJsonText accepts segments that each contain 3 chunks", () => {
  const items = Array.from({ length: 6 }, (_, i) => ({
    id: String(i), text: `word${i}`, startMs: i * 300, endMs: (i + 1) * 300, pauseAfterMs: 0
  }));
  const diag = {};
  const result = shared.alignedTranslationsFromJsonText(
    JSON.stringify({ segments: [[[0, 1, "甲"], [2, 3, "乙"], [4, 5, "丙"]]] }),
    items, "zh-CN", diag, "en"
  );
  assert.ok(Array.isArray(result), `expected valid array, got reason: ${diag.reason}`);
  assert.equal(result.length, 6);
  assert.equal(result[0].unitId, "semantic-0-5");
});

test("segmentedTranslationsFromJsonText partial result allows redefining deferredIds and streamPartial", () => {
  const items = [
    { id: "0", text: "Hello", startMs: 0, endMs: 500 },
    { id: "1", text: "world", startMs: 500, endMs: 1000 }
  ];
  const partial = shared.segmentedTranslationsFromJsonText(
    JSON.stringify({ segments: [{ start: "0", end: "0", translation: "你好" }] }),
    items, "zh-CN", {}, "en", { allowPartial: true }
  );
  assert.ok(Array.isArray(partial));
  assert.deepEqual(plain(partial.deferredIds), ["1"]);
  assert.equal(partial.streamPartial, true);
  assert.doesNotThrow(() => {
    Object.defineProperties(partial, {
      deferredIds: { value: ["1", "2"], configurable: true },
      streamPartial: { value: true, configurable: true }
    });
  });
  assert.deepEqual(plain(partial.deferredIds), ["1", "2"]);
});

test("isLikelyUntranslated exempts single-word CamelCase brands and 6+ letter ALL-CAPS acronyms", () => {
  for (const token of ["YouTube", "DeepSeek", "OpenAI", "ChatGPT", "NVIDIA", "NASDAQ"]) {
    const items = [{ id: "0", text: token, startMs: 0, endMs: 500 }];
    const res = shared.segmentedTranslationsFromJsonText(
      JSON.stringify({ segments: [{ start: "0", end: "0", translation: token }] }),
      items, "zh-CN", {}, "en"
    );
    assert.ok(Array.isArray(res), `expected brand/acronym ${token} to be accepted`);
  }
  const rejected = shared.segmentedTranslationsFromJsonText(
    JSON.stringify({ segments: [{ start: "0", end: "0", translation: "tomorrow" }] }),
    [{ id: "0", text: "tomorrow", startMs: 0, endMs: 500 }],
    "zh-CN", {}, "en"
  );
  assert.equal(rejected, null);
});

test("aiJsonlLeadingRecordPrefix stops before a chunk crossing hardAfter", () => {
  const items = Array.from({ length: 6 }, (_, i) => ({
    id: String(i), text: `word${i}`, startMs: i * 300, endMs: (i + 1) * 300,
    pauseAfterMs: i === 2 ? 5000 : 0, hardAfter: i === 2
  }));
  const state = shared.createAiJsonlTranslationState(items, "zh-CN", "en");
  const prefix = shared.aiJsonlLeadingRecordPrefix(state, {
    type: "unit",
    chunks: [[0, 2, "第一句。"], [3, 5, "第二句。"]]
  });
  assert.ok(prefix);
  assert.deepEqual(plain(prefix.chunks), [[0, 2, "第一句。"]]);
});

test("extractLeadingTupleArrays recovers nested coordinate tuples [[s, e], text]", () => {
  const decoded = shared.aiJsonlRecordFromLine('[[[0, 2], "你好"], [3, 5, "世界"');
  assert.equal(decoded.error, "");
  assert.equal(decoded.record.type, "unit");
  assert.deepEqual(plain(decoded.record.chunks), [[0, 2, "你好"]]);
});

test("display pagination does not merge short sentences or double-count punctuation-space breaks", () => {
  const pages = shared.splitTextForDisplay("A b c, d", 4);
  assert.equal(pages.length, 4);
  assert.deepEqual(plain(pages.map((p) => p.text)), ["A", "b", "c,", "d"]);

  const aligned = shared.splitAlignedSentencesForDisplay("Yes. No. Maybe.", "是。不。也许。", 3, "en", "zh-CN");
  assert.ok(aligned);
  assert.equal(aligned.sourcePages.length, 3);
});

test("commitStateSkipCommitted keeps limitEnd >= commitFloor - 1 and boundary helpers guard null/blank/booleans", () => {
  const state = shared.commitStateCreate({ start: 0, end: 100 }, 64);
  shared.commitStateReseed(state, 10, 10, 15, 64);
  shared.commitStateSkipCommitted(state, 20);
  assert.deepEqual(plain(shared.commitStateViolations(state, { start: 0, end: 100 })), []);

  assert.equal(shared.cuePauseMs(null, { start: 5000 }), 0);
  assert.equal(shared.cuePauseMs({ start: 1000, end: 1500 }, null), 0);

  const plan = shared.semanticCommitWindowPlan({
    urgent: false, requestStart: 0, limitEnd: 500,
    guardItems: 16, minRunwayItems: 32, maxRequestItems: 320, targetTailItems: 0,
    urgentWindowItems: 64, urgentRequestItems: 64, acceleratedPrefetchItems: 0,
    state: { windowItems: 64, recoveryWindowItems: false, urgentTarget: null, targetThrough: -1 }
  });
  assert.equal(plan.requestUrgent, false);

  const usage = shared.normalizeAiTokenUsage({
    prompt_tokens: "", input_tokens: 120, completion_tokens: 30, prompt_cache_miss_tokens: ""
  });
  assert.equal(usage.promptTokens, 120);
  assert.equal(usage.cacheMissTokens, 120);
});

test("sanitizeDiagnosticValue preserves redacted Errors, URL fragments, and all JSON secret keys", () => {
  const err = new Error("Authorization: Bearer sk-secret12345678");
  const safeErr = shared.sanitizeDiagnosticValue(err);
  assert.equal(safeErr.name, "Error");
  assert.ok(safeErr.message.includes("[REDACTED]"));
  assert.equal(safeErr.message.includes("sk-secret12345678"), false);

  const frag = shared.sanitizeDiagnosticValue("https://example.com/cb#access_token=mysecretvalue&ok=1");
  assert.equal(frag.includes("mysecretvalue"), false);

  const jsonStr = shared.sanitizeDiagnosticValue('{"token":"tok_secret_123","refresh_token":"ref_secret_456","cookie":"sid=abc"}');
  assert.equal(jsonStr.includes("tok_secret_123"), false);
  assert.equal(jsonStr.includes("ref_secret_456"), false);
  assert.equal(jsonStr.includes("sid=abc"), false);
});

test("aiErrorDescriptor normalizes uppercase NET::ERR_*, dedupeRollingContext keeps short tokens, youtube-url rejects ports", () => {
  assert.equal(shared.aiErrorDescriptor({ netError: "NET::ERR_FAILED" }).code, "net::ERR_FAILED");
  const prepared = shared.preparePromptContexts(
    [{ id: "p0", text: "I think so" }, { id: "p1", text: "I" }],
    [], 5, 0, [{ id: "0", text: "completely different" }], 28000
  );
  assert.equal(prepared.past.length, 2);
  assert.equal(shared.isYoutubePageUrl("https://www.youtube.com:8443/watch?v=abcdef12345"), false);
  assert.equal(shared.isAllowedTimedtextUrl("https://www.youtube.com:8443/api/timedtext?v=abcdef12345"), false);
});

// ---- 2. background/ regressions ---------------------------------------------

test("background aiRawCompletion awaits async recordAiTokenUsage and readSseResponse cancels reader on invalid JSON", async () => {
  const debug = [];
  let cancelledReason = "";
  let stoppedReason = "";
  const encoder = new TextEncoder();
  const context = {
    AbortController, TextDecoder, TextEncoder, Uint8Array, Map, Set, WeakMap, URL, Date, Math, JSON, Promise,
    setTimeout, clearTimeout,
    AI_TIMEOUT_FAST_MS: 30000,
    AI_TIMEOUT_THINKING_MS: 90000,
    AI_MAX_ATTEMPTS: 2,
    AI_MAX_RETRIES: 1,
    AI_RETRY_BASE_MS: 10,
    AI_RETRY_MAX_MS: 50,
    AI_CONNECT_TIMEOUT_MS: 5000,
    AI_STREAM_COMPLETION_GRACE_MS: 50,
    AI_NETWORK_TRACE_HEADER: "X-CaptionAI-Trace",
    YTDS_SHARED: shared,
    appendDebug: (_scope, event, data) => debug.push({ event, data }),
    markAiNetworkTraceStopped: (_id, reason) => { stoppedReason = reason; },
    aiNetworkAttemptTraceId: (id, n) => `${id}.${n}-1`,
    aiNetworkFailureForTrace: () => null,
    parseRetryAfterMs: () => 0,
    recordAiTokenUsage: async (raw) => {
      await new Promise((r) => setTimeout(r, 5));
      return shared.normalizeAiTokenUsage(raw);
    },
    fetch: async () => ({
      ok: true,
      status: 200,
      headers: { get: () => "application/json" },
      text: async () => JSON.stringify({
        choices: [{ message: { content: "[]" } }],
        usage: { prompt_tokens: 50, completion_tokens: 10 }
      })
    }),
    chrome: {
      storage: { local: { get: async () => ({ aiApiKeys: {} }) } },
      permissions: { contains: async () => true }
    }
  };
  vm.createContext(context);
  vm.runInContext(read("background/rate-limit.js"), context, { filename: "background/rate-limit.js" });
  vm.runInContext(read("background/http.js"), context, { filename: "background/http.js" });

  const aiRawCompletion = vm.runInContext("aiRawCompletion", context);
  await aiRawCompletion({
    endpoint: "https://provider.example/v1/chat/completions",
    baseUrl: "https://provider.example/v1",
    endpointKind: "compatible",
    model: "test-model",
    extraBody: {}
  }, [{ role: "user", content: "hi" }], null, 256, 0, { debug: true, requestId: "r1" });

  const usageEvent = debug.find((e) => e.event === "ai-token-usage");
  assert.ok(usageEvent);
  assert.equal(usageEvent.data.reported, true);
  assert.equal(usageEvent.data.usage.promptTokens, 50);

  const readSseResponse = vm.runInContext("readSseResponse", context);
  let reads = 0;
  const badResponse = {
    body: {
      getReader: () => ({
        async read() {
          reads++;
          return reads === 1
            ? { done: false, value: encoder.encode("data: {bad json}\n\n") }
            : { done: true };
        },
        async cancel(reason) { cancelledReason = reason; },
        releaseLock() {}
      })
    }
  };
  await assert.rejects(
    () => readSseResponse(badResponse, 10, Date.now(), null, (reason) => { stoppedReason = reason; }),
    (err) => err && err.errorCode === "AI_SSE_INVALID_JSON"
  );
  assert.equal(stoppedReason, "AI_SSE_INVALID_JSON");
  assert.equal(cancelledReason, "sse-error");
});

test("background stream observer restores accepted units when mid-unit overlap rewind fails", () => {
  const context = {
    Map, Set, Date, Math, JSON, Symbol,
    YTDS_SHARED: shared,
    appendDebug: () => {}
  };
  vm.createContext(context);
  vm.runInContext(read("background/translation.js"), context, { filename: "background/translation.js" });
  const createObserver = vm.runInContext("createAiJsonlStreamObserver", context);
  const items = Array.from({ length: 6 }, (_, i) => ({
    id: String(i), text: `word${i}`, startMs: i * 300, endMs: (i + 1) * 300, pauseAfterMs: 0
  }));
  const observer = createObserver(items, "zh-CN", () => {}, { requestClass: "urgent" }, "en");
  observer.onTextDelta('[[0, 2, "第一句。"]]\n', false);
  // Mid-unit overlap starting at 1 fails retryAccepted; accepted 0..2 must not be erased.
  const status = observer.onTextDelta('[[1, 4, "重叠坏行。"]]\n', false);
  assert.equal(status.stop, true);
  const partial = observer.result(true);
  assert.ok(Array.isArray(partial));
  assert.equal(partial.length, 3);
  assert.equal(partial[0].translation, "第一句");
});

test("background network trace IDs are unique across repeated attempts and cleanBatchItems rejects null/blank/boolean ms", () => {
  const context = {
    Map, Set, WeakMap, Date, Math, JSON, Promise, setTimeout, clearTimeout,
    YTDS_SHARED: shared,
    chrome: {
      storage: { session: { get: async () => ({}), set: async () => {} }, local: { get: async () => ({}) }, onChanged: { addListener: () => {} } },
      permissions: { onAdded: { addListener: () => {} } },
      webRequest: { onBeforeSendHeaders: { addListener: () => {} }, onErrorOccurred: { addListener: () => {} }, onCompleted: { addListener: () => {} } }
    }
  };
  vm.createContext(context);
  vm.runInContext(read("background/state.js"), context, { filename: "background/state.js" });
  vm.runInContext(read("background/network.js"), context, { filename: "background/network.js" });

  const traceId = vm.runInContext("aiNetworkAttemptTraceId", context);
  assert.notEqual(traceId("commit:0:1:0-95", 1), traceId("commit:0:1:0-95", 1));
  assert.ok(vm.runInContext("AI_NETWORK_DIAGNOSTIC_TTL_MS", context) >= 180000);

  const cleanBatchItems = vm.runInContext("cleanBatchItems", context);
  assert.equal(cleanBatchItems([{ id: "0", cueId: "0", text: "hi", startMs: null, endMs: 100 }]), null);
  assert.equal(cleanBatchItems([{ id: "0", cueId: "0", text: "hi", startMs: "", endMs: 100 }]), null);
  assert.equal(cleanBatchItems([{ id: "0", cueId: "0", text: "hi", startMs: false, endMs: true }]), null);
  assert.ok(cleanBatchItems([{ id: "0", cueId: "0", text: "hi", startMs: 0, endMs: 100 }]));
});

// ---- 3. inject/ regressions -------------------------------------------------

test("inject preferredRawTrackIndex does not coerce null index to 0 and preserves uppercase vssId", () => {
  const win = {
    location: { href: "https://www.youtube.com/watch?v=testVideo12" },
    ytInitialPlayerResponse: {
      videoDetails: { videoId: "testVideo12", defaultAudioLanguage: "en" },
      captions: {
        playerCaptionsTracklistRenderer: {
          audioTracks: [{ audioTrackId: "en.4", captionsInitialState: "CAPTIONS_INITIAL_STATE_OFF_RECOMMENDED" }],
          captionTracks: [
            { baseUrl: "https://www.youtube.com/api/timedtext?v=testVideo12&lang=ar", languageCode: "ar", vssId: ".ar", name: { simpleText: "Arabic" } },
            { baseUrl: "https://www.youtube.com/api/timedtext?v=testVideo12&lang=en-US", languageCode: "en-US", vssId: ".en-US", name: { simpleText: "English" } }
          ]
        }
      }
    }
  };
  const context = {
    window: win,
    location: win.location,
    document: { querySelector: () => null },
    URL, Map, Set, Array, Object, Number, String, Math,
    YTDS_SHARED: shared
  };
  vm.createContext(context);
  vm.runInContext(read("inject/caption-tracks.js"), context, { filename: "inject/caption-tracks.js" });
  const catalog = win.__ytdsCaptionTrackCatalog.scan("testVideo12");
  assert.equal(catalog.tracks.length, 2);
  const preferred = catalog.tracks.find((t) => t.id === catalog.preferredTrackId);
  assert.equal(preferred.languageCode, "en-US");
  assert.equal(catalog.playerOptions[preferred.id].vssId, ".en-US");
});

test("inject track-transport handles empty json XHR, null-prototype entities, and rejects negative VTT timestamps", async () => {
  const win = { fetch: async () => ({}) };
  const context = {
    window: win,
    location: { href: "https://www.youtube.com/watch?v=testVideo12" },
    URL, AbortController, TextDecoder, Uint8Array, setTimeout, clearTimeout,
    YTDS_SHARED: shared
  };
  vm.createContext(context);
  vm.runInContext(read("inject/track-transport.js"), context, { filename: "inject/track-transport.js" });
  const transport = win.__ytdsCaptionTrackTransport;

  assert.equal(await transport.xhrResponseText({ responseType: "json", response: null }), "");
  const xml = transport.parseCaptionResponse('<transcript><text start="1" dur="2">&constructor; &amp; ok</text></transcript>');
  assert.equal(xml.length, 1);
  assert.equal(xml[0].text, "&constructor; & ok");

  const vtt = transport.parseCaptionResponse("WEBVTT\n\n-01:00.000 --> 00:01.000\nbad\n\n00:01.000 --> 00:02.000\ngood\n");
  assert.equal(vtt.length, 1);
  assert.equal(vtt[0].text, "good");
});

// ---- 4. content/ regressions ------------------------------------------------

test("content cueTrackFingerprint ignores targetLang, ledger merges on load timeout, and display neighborhood avoids stack overflow", async () => {
  const storage = {};
  const context = {
    Map, Set, WeakMap, Array, Object, Number, String, Math, JSON, Promise, Symbol, Date,
    setTimeout, clearTimeout, queueMicrotask,
    YTDS_SHARED: shared,
    settings: { ...shared.DEFAULTS, targetLang: "zh-CN", enabled: true },
    chrome: {
      runtime: { id: "ext" },
      storage: {
        local: {
          get: async (key) => {
            if (typeof key === "string") return key in storage ? { [key]: structuredClone(storage[key]) } : {};
            const out = { ...key };
            for (const k of Object.keys(key)) if (k in storage) out[k] = structuredClone(storage[k]);
            return out;
          },
          set: async (patch) => Object.assign(storage, structuredClone(patch)),
          remove: async (keys) => { for (const k of [].concat(keys)) delete storage[k]; }
        }
      }
    },
    SEMANTIC_MIN_DISPLAY_UNIT_MS: 900,
    SEMANTIC_MIN_COMMIT_RUNWAY_ITEMS: 32,
    SEMANTIC_COMMIT_GUARD_ITEMS: 16,
    extensionContextAlive: () => true,
    emitDebug: () => {},
    emitCaptionStateTransition: () => {},
    sendRuntimeMessage: () => {},
    groupKey: (id) => `vid1 g${id}`,
    aiRequestBatch: () => {},
    prefetchAiBatches: () => {},
    repaintActiveAiTranslation: () => {},
    videoIdFromLocation: () => "vid1",
    semanticDisplayWidth: () => 800,
    measureDisplayText: (t) => String(t).length * 8,
    t: (_k, fb) => fb
  };
  vm.createContext(context);
  vm.runInContext(read("content/session.js"), context, { filename: "content/session.js" });
  vm.runInContext(read("content/display.js"), context, { filename: "content/display.js" });
  vm.runInContext(read("content/semantic-policy.js"), context, { filename: "content/semantic-policy.js" });
  vm.runInContext(read("content/semantic-requests.js"), context, { filename: "content/semantic-requests.js" });
  vm.runInContext(read("content/semantic-lookahead.js"), context, { filename: "content/semantic-lookahead.js" });
  vm.runInContext(read("content/semantic.js"), context, { filename: "content/semantic.js" });
  vm.runInContext(read("content/translation-ledger.js"), context, { filename: "content/translation-ledger.js" });

  const cues = [{ start: 0, dur: 1000, text: "Hello world" }];
  const fpZh = vm.runInContext("cueTrackFingerprint", context)("vid1", "asr", "en", "auto", cues);
  context.settings.targetLang = "ja";
  const fpJa = vm.runInContext("cueTrackFingerprint", context)("vid1", "asr", "en", "auto", cues);
  assert.equal(fpZh, fpJa, "cueTrackFingerprint must not bake in targetLang");

  // Large ID array must not throw RangeError in cacheAiDisplayNeighborhood
  const session = vm.runInContext("captionSession", context);
  session.sentGroups = [{ start: 0, end: 1000, startIdx: 0, text: "a" }];
  const hugeIds = Array.from({ length: 150000 }, (_, i) => i);
  assert.doesNotThrow(() => vm.runInContext("cacheAiDisplayNeighborhood", context)(hugeIds, false));

  // aiUpdateDisplayError ignores urgent:false lookahead failures and null bounds
  const updateErr = vm.runInContext("aiUpdateDisplayError", context);
  const errorFor = vm.runInContext("aiDisplayErrorFor", context);
  session.semanticGroupToCommitRegion = [0, 0, 0];
  updateErr(0, { urgent: false, requestStart: 0, requestEnd: 2 }, null, { ok: false, errorCode: "AI_RATE_LIMITED", limitReason: "local-concurrency" });
  assert.equal(errorFor(0), null);
  updateErr(0, { urgent: true, requestStart: null, requestEnd: null }, null, { ok: false, errorCode: "HTTP_500" });
  assert.equal(errorFor(2).errorCode, "HTTP_500");

  // aiCommitHorizon includes urgentTarget
  const horizon = vm.runInContext("aiCommitHorizon", context);
  assert.equal(horizon({ targetThrough: 9, lookaheadThrough: 9, urgentTarget: 21 }), 21);

  // Ledger timeout merge preserves previously stored units
  session.cueVideoId = "vid1";
  session.cueTrackSignature = fpZh;
  session.sentGroups = [
    { start: 0, end: 500, startIdx: 0, text: "one" },
    { start: 500, end: 1000, startIdx: 1, text: "two" }
  ];
  const ledgerKey = vm.runInContext("aiLedgerStorageKey", context)();
  const existingRecord = [0, 0, vm.runInContext("aiLedgerHash", context)(["one"]), "一", null];
  storage[ledgerKey] = { v: 1, groups: 2, units: [existingRecord] };
  session.ledger = {
    key: ledgerKey, token: vm.runInContext("aiLedgerScopeToken", context)(),
    groups: 2, units: new Map(), loading: false, timedOut: true, timer: null, loadTimer: null
  };
  vm.runInContext("recordAiLedgerUnits", context)([{ members: [1], source: "two", translation: "二" }]);
  await vm.runInContext("flushAiLedger", context)(session.ledger);
  assert.equal(storage[ledgerKey].units.length, 2, "must merge existing units after load timeout");
});

test("content aiResponseWithBufferedProgress does not strip straddling unit members before monotonicSemanticCommitPlan", () => {
  const context = {
    Map, Set, Array, Object, Number, String, Math,
    YTDS_SHARED: shared,
    SEMANTIC_MIN_COMMIT_RUNWAY_ITEMS: 32,
    SEMANTIC_COMMIT_GUARD_ITEMS: 16,
    settings: { ...shared.DEFAULTS },
    captionSession: { sentGroups: Array.from({ length: 20 }, (_, i) => ({ text: `w${i}` })) },
    emitDebug: () => {},
    emitCaptionStateTransition: () => {},
    sendRuntimeMessage: () => {},
    groupKey: (id) => `v g${id}`
  };
  vm.createContext(context);
  vm.runInContext(read("content/semantic-policy.js"), context, { filename: "content/semantic-policy.js" });
  vm.runInContext(read("content/semantic-requests.js"), context, { filename: "content/semantic-requests.js" });
  vm.runInContext(read("content/semantic.js"), context, { filename: "content/semantic.js" });

  const fn = vm.runInContext("aiResponseWithBufferedProgress", context);
  // Unit spans 9..12 while cursor is 10: must NOT promote failed response to ok:true.
  const request = {
    requestStart: 0, requestEnd: 15, limitEnd: 15, effectiveGuardItems: 0,
    progressTranslations: [9, 10, 11, 12].map((id) => ({ id: String(id), unitId: "semantic-9-12", translation: "跨游标句" }))
  };
  const failed = { ok: false, errorCode: "AI_NETWORK_ERROR" };
  const result = fn(request, failed, { cursor: 10, commitFloor: 10 });
  assert.equal(result.ok, false);
});

test("content export supports manual translation tracks for bi and trans SRT", async () => {
  let downloaded = null;
  const context = {
    Map, Set, Array, Object, Number, String, Math, JSON, Promise,
    YTDS_SHARED: shared,
    settings: { ...shared.DEFAULTS, targetLang: "zh-CN" },
    captionSession: {
      cueList: [{ start: 0, end: 2000, dur: 2000, text: "Hello world" }],
      translationCueList: [{ start: 0, end: 2000, dur: 2000, text: "你好世界" }],
      selectedTranslationTrackId: "track:zh:manual:1",
      transCache: new Map(),
      sentGroups: null
    },
    document: { title: "Demo - YouTube", querySelector: () => null },
    chrome: { runtime: { onMessage: { addListener: () => {} } } },
    manualTranslationSelected: () => true,
    manualTranslationTextAt: (t) => (t >= 0 && t <= 2000 ? "你好世界" : ""),
    triggerBlobDownload: (text, _mime, filename) => { downloaded = { text, filename }; return true; },
    mergeCueTexts: (parts) => parts.map((p) => p.text).join(" ")
  };
  vm.createContext(context);
  vm.runInContext(read("content/export.js"), context, { filename: "content/export.js" });
  context.triggerDownload = (text, filename) => { downloaded = { text, filename }; return true; };
  const handleExport = vm.runInContext("handleExport", context);

  const bi = await handleExport("bi");
  assert.equal(bi.ok, true);
  assert.equal(bi.source, "manual");
  assert.ok(downloaded.text.includes("你好世界"));
  assert.ok(downloaded.text.includes("Hello world"));

  const trans = await handleExport("trans");
  assert.equal(trans.ok, true);
  assert.equal(trans.source, "manual");
  assert.ok(downloaded.text.includes("你好世界"));
  assert.equal(downloaded.text.includes("Hello world"), false);
});

// ---- 5. popup/ regressions --------------------------------------------------

test("popup profile normalization rejects whitespace-only model, config-transfer accepts center position and inherits RPM fallback", () => {
  const context = vm.createContext({
    YTDS_SHARED: shared,
    state: { ...shared.DEFAULTS },
    crypto: { randomUUID: () => "id-1" },
    t: (_k, fb) => fb,
    URL, Date, Math, Set, TextEncoder, structuredClone
  });
  vm.runInContext(read("popup/ai-profiles.js"), context, { filename: "popup/ai-profiles.js" });
  vm.runInContext(read("popup/config-transfer.js"), context, { filename: "popup/config-transfer.js" });

  const normProfile = vm.runInContext("normalizeAiConfigProfile", context);
  assert.equal(normProfile({ model: "   " }, 0).model, shared.AI_DEFAULT_MODEL);

  const normBackup = vm.runInContext("normalizeConfigBackup", context);
  const restored = normBackup({
    format: "captionai-duo-settings",
    version: 1,
    settings: { ...shared.DEFAULTS, position: "center", aiRateLimitRpm: 15 },
    local: {
      aiConfigProfileStoreV1: {
        activeId: "p1",
        profiles: [{ id: "p1", name: "Test", baseUrl: "https://api.deepseek.com", model: "   " }]
      }
    }
  });
  assert.equal(restored.settings.position, "center");
  assert.equal(restored.settings.aiModel, shared.AI_DEFAULT_MODEL);
  assert.equal(restored.settings.aiRateLimitRpm, 15);
  assert.equal(restored.local.aiConfigProfileStoreV1.profiles[0].rateLimitRpm, 15);
});
