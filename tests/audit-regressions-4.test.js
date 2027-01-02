"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { loadShared, loadTsModulesInVm } = require("./helpers");

const root = path.resolve(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
const plain = (value) => JSON.parse(JSON.stringify(value));
const shared = loadShared();

// ---- 1. shared/ regressions -------------------------------------------------

test("shared display segmenter handles underscore and malformed locales without throwing", () => {
  for (const locale of ["zh_CN", "en_US", "a.en", "___invalid___", ""]) {
    const plan = shared.semanticDisplayPlan(
      "Hello world. Second sentence here.",
      "你好世界。这里是第二句话。",
      ["Hello world.", "Second sentence here."],
      2,
      null,
      null,
      locale,
      "zh_CN"
    );
    assert.ok(plan && Array.isArray(plan.sourcePages) && plan.sourcePages.length >= 1,
      `locale ${locale} must produce a valid display plan`);
  }
});

test("isLikelyUntranslated allows zh-TW->zh-CN and pure-Han ja->zh-CN while catching kana echoes", () => {
  const twItems = [{ id: "0", text: "我不知道", startMs: 0, endMs: 1000 }];
  const twState = shared.createAiJsonlTranslationState(twItems, "zh-CN", "zh-TW");
  const twRes = shared.pushAiJsonlTranslationRecord(twState, {
    type: "unit", chunks: [[0, 0, "我不知道"]]
  });
  assert.equal(twRes.ok, true, "script-invariant zh-TW clause must be accepted for zh-CN");

  const jaHanItems = [{ id: "0", text: "人工智能", startMs: 0, endMs: 1000 }];
  const jaHanState = shared.createAiJsonlTranslationState(jaHanItems, "zh-CN", "ja");
  const jaHanRes = shared.pushAiJsonlTranslationRecord(jaHanState, {
    type: "unit", chunks: [[0, 0, "人工智能"]]
  });
  assert.equal(jaHanRes.ok, true, "pure-Han ja->zh-CN compound must not be flagged as untranslated");

  const jaKanaItems = [{ id: "0", text: "わかりません", startMs: 0, endMs: 1000 }];
  const jaKanaState = shared.createAiJsonlTranslationState(jaKanaItems, "zh-CN", "ja");
  const jaKanaRes = shared.pushAiJsonlTranslationRecord(jaKanaState, {
    type: "unit", chunks: [[0, 0, "わかりません"]]
  });
  assert.equal(jaKanaRes.ok, false, "kana Japanese echo into zh-CN must still be rejected");
});

test("sanitizeDiagnosticValue redacts symbols, functions, string secrets, colon tokens, and preserves escaped JSON fields", () => {
  const symOut = shared.sanitizeDiagnosticValue(Symbol("sk-secret1234567890"));
  assert.equal(symOut.includes("sk-secret1234567890"), false);

  const fnOut = shared.sanitizeDiagnosticValue(function leak() { return "sk-fnsecret123456"; });
  assert.equal(fnOut.includes("sk-fnsecret123456"), false);

  const strSecretOut = shared.sanitizeDiagnosticValue("token is myCustomSecret99", {
    secrets: "myCustomSecret99"
  });
  assert.equal(strSecretOut.includes("myCustomSecret99"), false);

  const colonBearer = shared.sanitizeDiagnosticValue("Auth failed: Bearer myorg:supersecret12345");
  assert.equal(colonBearer.includes("supersecret12345"), false);

  const nested = JSON.stringify({
    body: JSON.stringify({ authorization: "Bearer secret123", error: "rate_limit" })
  });
  const nestedOut = shared.sanitizeDiagnosticValue(nested);
  assert.equal(nestedOut.includes("secret123"), false);
  assert.equal(nestedOut.includes("rate_limit"), true,
    `escaped JSON redaction must preserve subsequent fields: ${nestedOut}`);
});

test("core language script precedence, error descriptors, and strict segment/cue boundary guards", () => {
  assert.equal(shared.isSameLanguage("zh-Hant-CN", "zh-CN"), false);
  assert.equal(shared.isSameLanguage("zh-Hant-CN", "zh-TW"), true);

  assert.equal(shared.aiErrorDescriptor({ httpStatus: "", status: 429 }).code, "HTTP_429");
  assert.equal(shared.aiErrorDescriptor({ message: "HTTP 999 strange" }).code, "AI_REQUEST_FAILED");
  assert.equal(shared.aiErrorMessage("   \t\n  ", "fallback msg"), "fallback msg");

  const segDiag = {};
  const badSeg = shared.segmentedTranslationsFromJsonText(
    JSON.stringify({ segments: [{ start: 0, end: 0, translation: { bad: 1 } }] }),
    [{ id: "0", text: "Hello", startMs: 0, endMs: 500 }],
    segDiag, "zh-CN", "en"
  );
  assert.equal(badSeg, null, "non-string segment translation must be rejected");

  // cueReferenceAtoms must ignore timed durationMs when timed offsets were rejected
  const atoms = shared.cueReferenceAtoms([{
    text: "alpha beta gamma",
    start: 0,
    end: 3000,
    parts: [
      { text: "MISMATCH", offsetMs: 0, durationMs: 50 },
      { text: "beta", offsetMs: 1000, durationMs: 50 }
    ]
  }]);
  assert.equal(atoms.length, 3);
  assert.equal(atoms[0].timed, false);
  assert.ok(atoms[0].dur > 500, `expected interpolated duration, got ${atoms[0].dur}`);

  // semanticCommitRequestPlan must not coerce null urgentTarget to 0
  const reqPlan = shared.semanticCommitRequestPlan(
    { windowItems: 2, urgentTarget: null }, 0, 2, 10, true
  );
  assert.equal(reqPlan.targetThrough, -1);
  assert.equal(reqPlan.itemCount, 2);

  // Duplicate end-only chunk merge preserves CJK sentence stop and aligned path passes targetLang
  const dupItems = [
    { id: "0", text: "Hello", startMs: 0, endMs: 300 },
    { id: "1", text: "world.", startMs: 300, endMs: 600 },
    { id: "2", text: "Again.", startMs: 600, endMs: 900 }
  ];
  const dupState = shared.createAiJsonlTranslationState(dupItems, "zh-CN", "en");
  const dupRes = shared.pushAiJsonlTranslationRecord(dupState, {
    type: "unit",
    chunks: [[null, 1, "你好"], [null, 1, "世界。"], [null, 2, "再来"]]
  });
  assert.equal(dupRes.ok, true);
  assert.equal(dupRes.unitCount, 2, "merged end-only chunk must keep its sentence split");

  const aligned = shared.alignedTranslationsFromJsonText(
    JSON.stringify({ chunks: [[null, 1, "你好"], [null, 1, "世界"]] }),
    dupItems.slice(0, 2), "zh-CN", {}, "en"
  );
  assert.ok(aligned && aligned[0].translation === "你好世界",
    `expected compact Chinese join, got ${aligned && aligned[0].translation}`);
});

// ---- 2. background/ regressions ---------------------------------------------

test("background readSseResponse accepts zero-content completion with finish_reason/usage and cleans up grace race", async () => {
  const ctx = {
    YTDS_SHARED: shared,
    AI_STREAM_COMPLETION_GRACE_MS: 15,
    TextDecoder,
    AbortController,
    Date,
    setTimeout,
    clearTimeout,
    Promise,
    chrome: { storage: { local: { get: async () => ({}) }, session: { get: async () => ({}), set: async () => {} } } },
    appendDebug: () => {},
    markAiNetworkTraceStopped: () => {}
  };
  loadTsModulesInVm(ctx, ["background/http.ts"]);

  // Stream sends finish_reason + usage with empty delta.content and closes without [DONE]
  const payload = 'data: {"choices":[{"delta":{"content":""},"finish_reason":"length"}],"usage":{"prompt_tokens":10,"completion_tokens":20}}\n\n';
  const encoded = new TextEncoder().encode(payload);
  let sent = false;
  const fakeResponse = {
    body: {
      getReader() {
        return {
          async read() {
            if (!sent) { sent = true; return { value: encoded, done: false }; }
            return { value: undefined, done: true };
          },
          async cancel() {},
          releaseLock() {}
        };
      }
    }
  };
  const out = await ctx.readSseResponse(fakeResponse, 10, Date.now(), null, () => {});
  assert.equal(out.finishReason, "length");
  assert.equal(out.usage.completion_tokens, 20);
  assert.equal(out.text, "");

  // Grace timeout winning Promise.race while reader.read() rejects must not leak unhandledrejection
  let unhandled = null;
  const onUnhandled = (reason) => { unhandled = reason; };
  process.on("unhandledRejection", onUnhandled);
  try {
    let readCall = 0;
    let rejectStuckRead = null;
    const chunk1 = new TextEncoder().encode('data: {"choices":[{"delta":{"content":"[[0,0,\\"ok\\"]]\\n"}}]}\n\n');
    const graceResponse = {
      body: {
        getReader() {
          return {
            read() {
              readCall++;
              if (readCall === 1) return Promise.resolve({ value: chunk1, done: false });
              return new Promise((_res, rej) => { rejectStuckRead = rej; });
            },
            async cancel() {
              if (rejectStuckRead) rejectStuckRead(new Error("aborted"));
            },
            releaseLock() {}
          };
        }
      }
    };
    const res = await ctx.readSseResponse(
      graceResponse, 5, Date.now(),
      () => ({ coverageComplete: true }),
      () => {}
    );
    assert.equal(res.earlyStopped, true);
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(unhandled, null, "losing reader.read() rejection must be caught");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("background state/messages guard strict numbers, cacheHit status, slot release idempotency, and sender order", async () => {
  const statusWrites = [];
  const ctx = {
    YTDS_SHARED: shared,
    URL,
    Date,
    setTimeout,
    clearTimeout,
    Promise,
    chrome: {
      runtime: { id: "ext-id", getURL: (p) => `chrome-extension://ext-id/${p}`, onMessage: { addListener() {} } },
      tabs: { onRemoved: { addListener() {} } },
      storage: {
        local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
        session: {
          get: async () => ({ ytdsDebugLogs: [{ protocolVersion: 1, sequence: 42, ts: new Date().toISOString(), scope: "background", event: "old", data: null }] }),
          set: async (obj) => { if (obj && "ytdsAiStatus" in obj) statusWrites.push(obj.ytdsAiStatus); }
        },
        onChanged: { addListener() {} }
      }
    },
    cancelAiTranslationsForVideo: () => {},
    cancelAiForSender: () => {},
    cancelAiRequestForSender: () => false,
    promoteAiRequestForSender: () => false,
    classifyAiRateLimit: () => ({ userVisible: false }),
    aiTranslateBatch: async () => []
  };
  loadTsModulesInVm(ctx, ["background/state.ts", "background/messages.ts"]);

  assert.equal(Number.isNaN(ctx.parseStrictFiniteNumber([])), true);
  assert.equal(Number.isNaN(ctx.parseStrictFiniteNumber(new Date(0))), true);
  assert.equal(ctx.parseStrictFiniteNumber("12"), 12);

  await vm.runInContext("debugHydrated", ctx);
  assert.equal(vm.runInContext("debugLogs[0].sequence", ctx), 42,
    "hydration must preserve stored sequence numbers");

  // acquireAiSlot release() must be idempotent
  const rel1 = ctx.acquireAiSlot({ tab: { id: 7 } }, false, 4);
  const rel2 = ctx.acquireAiSlot({ tab: { id: 7 } }, false, 4);
  rel1();
  rel1();
  assert.equal(vm.runInContext("aiActiveByTab.get('tab:7').active", ctx), 1,
    "double release must not decrement sibling slot");
  rel2();
  assert.equal(vm.runInContext("aiActiveByTab.has('tab:7')", ctx), false);

  // batchSuccessResponse must not clear live ytdsAiStatus on offline cacheHit
  const cachedTranslations = [{ id: "0", translation: "你好", unitId: "u0" }];
  cachedTranslations.httpDiagnostics = { attempts: [], cacheHit: true };
  statusWrites.length = 0;
  ctx.batchSuccessResponse(cachedTranslations, { debug: false, urgent: true }, Date.now());
  assert.equal(statusWrites.length, 0, "cacheHit must not wipe existing ytdsAiStatus");

  // handleDebugLog rejects untrusted sender BEFORE JSON.stringify on throwing getter
  let serializedCalled = false;
  const evilPayload = { get x() { serializedCalled = true; return 1; } };
  let debugResp = null;
  ctx.handleDebugLog(
    { event: "test", data: evilPayload },
    { id: "other-ext", url: "https://evil.example/" },
    (r) => { debugResp = r; }
  );
  assert.equal(debugResp.ok, false);
  assert.equal(serializedCalled, false, "untrusted sender must be rejected before JSON.stringify");
});

// ---- 3. inject/ regressions -------------------------------------------------

test("inject track-transport handles self-closing XML tags and mixed JSON3 timing", () => {
  const win = { location: { href: "https://www.youtube.com/watch?v=testVideo12" } };
  const ctx = { window: win, location: win.location, URL, URLSearchParams, YTDS_SHARED: shared };
  const transport = loadTsModulesInVm(ctx, ["inject/track-transport.ts"]);

  const xml = '<timedtext><body><p t="1200" d="100" w="1"/><p t="1500" d="3000"><s>Hello</s><s> world</s></p></body></timedtext>';
  const cues = transport.parseCaptionResponse(xml);
  assert.equal(cues.length, 1);
  assert.equal(cues[0].start, 1500);
  assert.equal(cues[0].dur, 3000);
  assert.equal(cues[0].text, "Hello world");

  const xmlEmpty = '<timedtext><body><p w="1"/><p t="2000" d="1000"><s>Kept</s></p></body></timedtext>';
  assert.equal(transport.parseCaptionResponse(xmlEmpty).length, 1);

  const json3Cues = transport.parseJson3({
    events: [
      { segs: [{ utf8: "NoStartHeader" }] },
      {
        tStartMs: 1000,
        dDurationMs: 4000,
        segs: [
          { utf8: "first", tOffsetMs: 0, tDurationMs: 200 },
          { utf8: " second", tOffsetMs: 1500 },
          { utf8: " third", tOffsetMs: 2500 }
        ]
      }
    ]
  });
  assert.equal(json3Cues.length, 1, "event without finite tStartMs must be skipped");
  assert.equal(json3Cues[0].lastOff, 3500, "lastOff must reflect later untimed segment offsets");
});

test("inject caption-tracks preserves latestPlayerOptions on null scan, skips empty videoId, and strips cbrand/cmodel/xoaf", () => {
  let playerResp = {
    captions: {
      playerCaptionsTracklistRenderer: {
        captionTracks: [
          {
            baseUrl: "https://www.youtube.com/api/timedtext?v=vid12345678&lang=en",
            languageCode: "en",
            vssId: ".en",
            name: { simpleText: "English" }
          }
        ]
      }
    }
  };
  let lastSetOpt = null;
  const moviePlayer = {
    getPlayerResponse: () => playerResp,
    setOption: (_m, _k, opts) => { lastSetOpt = opts; }
  };
  const win = {
    location: { href: "https://www.youtube.com/watch?v=vid12345678", pathname: "/watch" },
    ytInitialPlayerResponse: null
  };
  const ctx = {
    window: win,
    location: win.location,
    document: {
      getElementById: (id) => (id === "movie_player" ? moviePlayer : null),
      querySelector: () => moviePlayer
    },
    URL,
    URLSearchParams,
    YTDS_SHARED: shared
  };
  const catalog = loadTsModulesInVm(ctx, ["inject/caption-tracks.ts"]);

  assert.equal(catalog.scan(""), null, "empty videoId must not return stale tracks");

  const first = catalog.scan("vid12345678");
  assert.equal(first.tracks.length, 1);

  // Transient null player response must NOT wipe latestPlayerOptions
  playerResp = null;
  assert.equal(catalog.scan("vid12345678"), null);
  catalog.requestPlayerTrack(first.tracks[0]);
  assert.equal(lastSetOpt.vssId, ".en", "latestPlayerOptions must survive transient null scan");

  const k1 = catalog.sourceKey("https://www.youtube.com/api/timedtext?v=vid12345678&lang=en");
  const k2 = catalog.sourceKey("https://www.youtube.com/api/timedtext?v=vid12345678&lang=en&cbrand=google&cmodel=pixel&xoaf=5");
  assert.equal(k1, k2, "cbrand/cmodel/xoaf must be treated as volatile params");
});

// ---- 4. content/ regressions ------------------------------------------------

test("content ledger eviction keeps smaller older entries after evicting one huge entry and avoids overlap on merge", async () => {
  const storage = {
    aiLedgerIndexV1: {
      "aiLedgerV1:huge:k": { chars: 4_500_000, at: 3000 },
      "aiLedgerV1:small1:k": { chars: 100_000, at: 2000 },
      "aiLedgerV1:small2:k": { chars: 100_000, at: 1000 }
    },
    "aiLedgerV1:curVid:key": {
      v: 1,
      groups: 20,
      units: [
        [0, 10, "h1", "old0-10"],
        [15, 18, "h2", "old15-18"]
      ]
    }
  };
  const removedKeys = [];
  const ctx = {
    YTDS_SHARED: shared,
    AI_LEDGER_KEY_PREFIX: "aiLedgerV1:",
    AI_LEDGER_INDEX_KEY: "aiLedgerIndexV1",
    AI_CACHE_CLEAR_REVISION_KEY: "aiTranslationCacheRevision",
    AI_LEDGER_MAX_VIDEOS: 60,
    AI_LEDGER_MAX_TOTAL_CHARS: 4_000_000,
    captionSession: {
      ledger: {
        key: "aiLedgerV1:curVid:key",
        videoId: "curVid",
        groups: 20,
        timedOut: true,
        discarded: false,
        cacheRevision: 0,
        timer: null,
        units: new Map([[2, [2, 12, "hNew", "new2-12"]]])
      },
      ledgerWriteChain: Promise.resolve(),
      sentGroups: Array.from({ length: 20 }, (_, i) => ({ text: `w${i}`, start: i * 100, end: (i + 1) * 100 })),
      semanticGroupToCommitRegion: Array(20).fill(0),
      semanticCommitStateByRegion: new Map(),
      transCache: new Map(),
      semanticUnitCache: new Map(),
      semanticSourceCache: new Map(),
      semanticAlignedChunksCache: new Map(),
      semanticLayoutWidth: 0
    },
    settings: { targetLang: "zh-CN", aiBaseUrl: "https://api.deepseek.com", aiModel: "deepseek-chat", aiContextPast: 1, aiContextFuture: 1 },
    groupKey: (id) => `curVid g${id}`,
    mergeCueTexts: (parts) => parts.map((p) => p.text).join(" "),
    cacheAiDisplayNeighborhood: () => {},
    semanticDisplayWidth: () => 800,
    setTimeout,
    clearTimeout,
    Date,
    chrome: {
      storage: {
        local: {
          async get(keys) {
            if (typeof keys === "string") return { [keys]: storage[keys] };
            const out = {};
            for (const [k, def] of Object.entries(keys)) out[k] = k in storage ? storage[k] : def;
            return out;
          },
          async set(obj) { Object.assign(storage, obj); },
          async remove(keys) {
            for (const k of keys) { removedKeys.push(k); delete storage[k]; }
          }
        }
      }
    }
  };
  loadTsModulesInVm(ctx, ["content/translation-ledger.ts"]);

  await ctx.flushAiLedger();
  assert.deepEqual(removedKeys, ["aiLedgerV1:huge:k"], "only huge entry should be evicted; smaller older entries must survive");
  assert.ok("aiLedgerV1:small1:k" in storage.aiLedgerIndexV1);
  assert.ok("aiLedgerV1:small2:k" in storage.aiLedgerIndexV1);

  const savedUnits = storage["aiLedgerV1:curVid:key"].units;
  assert.deepEqual(plain(savedUnits.map((u) => [u[0], u[1]])), [[2, 12], [15, 18]],
    "timeout merge must drop overlapping existing [0,10] while keeping non-overlapping [15,18]");

  // hydrateAiLedgerUnits must set semanticLayoutWidth
  ctx.captionSession.semanticLayoutWidth = 0;
  const hash0 = ctx.aiLedgerHash(["w0"]);
  ctx.hydrateAiLedgerUnits([[0, 0, hash0, "词0"]]);
  assert.equal(ctx.captionSession.semanticLayoutWidth, 800,
    "hydrateAiLedgerUnits must record semanticLayoutWidth to avoid double full-video reflow");
});

test("content export buildSrt fixes CR newlines, equal-start overlaps, zero duration, and O(N+M) CJK manual join", async () => {
  let downloadedText = "";
  const ctx = {
    YTDS_SHARED: shared,
    ZERO_DUR_FLOOR_MS: 2000,
    settings: { order: "trans-top", targetLang: "zh-CN" },
    captionSession: {
      cueVideoId: "vid1",
      currentVideoId: "vid1",
      selectedTranslationTrackId: "track:zh-cn:manual:1",
      availableCaptionTracks: [{ id: "track:zh-cn:manual:1", languageCode: "zh-CN", label: "Chinese", kind: "manual" }],
      cueList: [
        { start: 0, end: 2000, dur: 2000, text: "Hello\rworld" },
        { start: 0, end: 0, dur: 0, text: "ZeroDur" },
        { start: 1000, end: 3000, dur: 2000, text: "Next" }
      ],
      translationCueList: [
        { start: 0, end: 500, dur: 500, text: "你好" },
        { start: 500, end: 1500, dur: 1000, text: "世界" },
        { start: 1500, end: 3000, dur: 1500, text: "下一句" }
      ]
    },
    manualTranslationSelected: () => true,
    manualTranslationTextAt: () => "",
    videoTitle: () => "Test\u202eTitle",
    document: {
      title: "Test\u202eTitle - YouTube",
      querySelector: () => ({ textContent: "Test\u202eTitle" }),
      createElement: () => ({ href: "", download: "", style: {}, click() {}, remove() {} }),
      body: { appendChild() {} }
    },
    Blob: class FakeBlob { constructor(parts) { downloadedText = parts.join(""); } },
    URL: { createObjectURL: () => "blob:test", revokeObjectURL: () => {} },
    chrome: { runtime: { onMessage: { addListener() {} } } },
    setTimeout: () => 0
  };
  loadTsModulesInVm(ctx, ["content/export.ts"]);

  const built = ctx.buildSrt(ctx.captionSession.cueList, "orig");
  assert.equal(built.text.includes("\r"), false, "bare CR must be normalized");
  assert.equal(built.text.includes("00:00:00,000 --> 00:00:01,000"), true,
    "equal-start cue must clamp against the first strictly later cue");
  assert.equal(built.text.includes("00:00:00,000 --> 00:00:00,000"), false,
    "zero-duration cue must never emit equal start and end timestamps");

  const res = await ctx.handleExport("bi");
  assert.equal(res.ok, true);
  assert.equal(downloadedText.includes("你好世界"), true,
    `manual CJK cues should join without ASCII space: ${downloadedText}`);
  assert.equal(ctx.srtFilename("orig").includes("\u202e"), false, "bidi control chars must be stripped");
});

test("content spanning request failure resumes pending spanned urgent region", async () => {
  const pumped = [];
  const state0 = shared.commitStateCreate({ start: 0, end: 9 }, 32);
  shared.commitStateAdvance(state0, 10, 32); // Region 0 already finished streaming
  const state1 = shared.commitStateCreate({ start: 10, end: 50 }, 32);
  shared.commitStateRaiseDemand(state1, 20, 10); // Playback is urgently waiting on Region 1

  const token = { revision: 1 };
  const ctx = {
    YTDS_SHARED: shared,
    SEMANTIC_COMMIT_GUARD_ITEMS: 16,
    SEMANTIC_MIN_COMMIT_RUNWAY_ITEMS: 32,
    AI_DEFERRAL_SHRINK_ITEMS: 96,
    AI_NO_PROGRESS_EXPAND_STEP: 64,
    captionSession: {
      cueEpoch: 1,
      cueVideoId: "vid1",
      semanticRetryCounts: new Map(),
      semanticExhaustedRegions: new Map(),
      semanticVisibleErrors: new Map(),
      semanticCommitStateByRegion: new Map([[0, state0], [1, state1]])
    },
    semanticCommitState: (idx) => ctx.captionSession.semanticCommitStateByRegion.get(idx),
    isCaptionSessionCurrent: (tok) => tok === token,
    captureCaptionSession: () => token,
    aiResponseWithBufferedProgress: (_req, resp) => resp,
    aiUpdateDisplayError: () => {},
    aiCommitPending: (st) => st.cursor <= st.limitEnd && (st.targetThrough >= st.cursor || st.urgentTarget >= st.cursor),
    aiConfiguredRequestItems: () => 320,
    aiMaxRequestItems: () => 320,
    aiBatchRetryKey: (s, e, v, ep) => `${v}:${ep}:${s}:${e}`,
    scheduleAiBatchRetry: () => {},
    repaintActiveAiTranslation: () => {},
    emitDebug: () => {},
    emitCaptionStateTransition: () => {},
    pumpAiCommitRegion: (regionIndex, urgent) => pumped.push({ regionIndex, urgent }),
    queueMicrotask
  };
  loadTsModulesInVm(ctx, ["content/semantic-lookahead.ts", "content/semantic-results.ts"]);

  ctx.handleAiBatchResult(
    {
      regionIndex: 0,
      requestId: "r1",
      requestStart: 0,
      requestEnd: 50,
      limitEnd: 9,
      reqVid: "vid1",
      reqEpoch: 1,
      sessionToken: token,
      urgent: true,
      spanRegions: [{ regionIndex: 1, start: 10, end: 50, regionEnd: 50 }]
    },
    { ok: false, error: "network disconnect", netfail: true },
    null
  );

  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(pumped, [{ regionIndex: 1, urgent: true }],
    "failed spanning request must resume waiting urgent spanned region");
});

// ---- 5. popup/ regressions --------------------------------------------------

test("popup flushPendingPopupEditsSync flushes aiBaseUrl, targetLang, and syncs model extraBody", () => {
  const localWrites = [];
  const syncWrites = [];
  const elements = {
    aiExtraBody: { value: "{}", setAttribute() {} },
    aiApiKey: { value: "local-key" },
    targetLang: { value: "ja" },
    aiBaseUrl: { value: "http://localhost:11434/v1" },
    aiModel: { value: "qwen2.5" }
  };
  const ctx = {
    YTDS_SHARED: shared,
    DEFAULTS: shared.DEFAULTS,
    $: (id) => elements[id] || null,
    t: (_k, fb) => fb,
    state: {
      targetLang: "zh-CN",
      aiBaseUrl: "https://api.deepseek.com",
      aiModel: "deepseek-chat",
      aiExtraBodyRevision: 1,
      aiRequestItems: 320,
      aiRateLimitRpm: 0,
      aiMaxConcurrency: 4
    },
    AI_TUNING_FIELDS: [],
    chrome: {
      storage: {
        local: { set: (patch) => localWrites.push(patch) },
        sync: { set: (patch) => syncWrites.push(patch) }
      }
    },
    setTimeout,
    clearTimeout
  };
  loadTsModulesInVm(ctx, ["popup/ai-profiles.ts"]);

  vm.runInContext(`
    aiConfigProfileReady = true;
    cachedAiApiKeys = { deepseek: "old-ds-key", "custom:http://localhost:11434/v1": "local-key" };
    cachedAiExtraBodyProfiles = { '["http://localhost:11434/v1","qwen2.5"]': '{"temperature":0.2}' };
    aiConfigProfileStore = {
      activeId: "p1",
      profiles: [{
        id: "p1", name: "Local", targetLang: "zh-CN",
        baseUrl: "https://api.deepseek.com", model: "deepseek-chat",
        apiKey: "old-ds-key", extraBody: '{"enable_thinking":false}',
        requestItems: 320, rateLimitRpm: 0, maxConcurrency: 4
      }]
    };
    flushPendingPopupEditsSync();
  `, ctx);

  assert.equal(syncWrites.length, 1);
  assert.equal(syncWrites[0].aiBaseUrl, "http://localhost:11434/v1");
  assert.equal(syncWrites[0].targetLang, "ja");
  assert.equal(syncWrites[0].aiModel, "qwen2.5");
  const savedProfile = localWrites[0].aiConfigProfileStoreV1.profiles[0];
  assert.equal(savedProfile.baseUrl, "http://localhost:11434/v1");
  assert.equal(savedProfile.extraBody, '{"temperature":0.2}',
    "changing model/baseUrl on pagehide must sync profile.extraBody to the new scope");
});

test("config-transfer normalizeBackupProfileStore does not leak live popup state into malformed backup fields", () => {
  const ctx = {
    YTDS_SHARED: shared,
    DEFAULTS: shared.DEFAULTS,
    state: {
      targetLang: "ja",
      aiBaseUrl: "https://live.example.com",
      aiModel: "live-model",
      aiRequestItems: 128,
      aiRateLimitRpm: 55,
      aiMaxConcurrency: 7
    },
    t: (_k, fb) => fb,
    $: () => null
  };
  loadTsModulesInVm(ctx, ["popup/ai-profiles.ts", "popup/config-transfer.ts"]);

  const normalized = ctx.normalizeBackupProfileStore({
    activeId: "p1",
    profiles: [{
      id: "p1",
      name: "Imported",
      baseUrl: "https://api.deepseek.com",
      model: "deepseek-chat",
      contextPast: "corrupt",
      contextFuture: NaN,
      prefetchBatches: "invalid",
      requestItems: "bad",
      rateLimitRpm: "bad",
      maxConcurrency: "bad"
    }]
  }, shared.DEFAULTS);

  const p = normalized.profiles[0];
  assert.equal("contextPast" in p, false);
  assert.equal("contextFuture" in p, false);
  assert.equal("prefetchBatches" in p, false);
  assert.equal(p.requestItems, shared.DEFAULTS.aiRequestItems);
  assert.equal(p.rateLimitRpm, shared.DEFAULTS.aiRateLimitRpm);
  assert.equal(p.maxConcurrency, shared.DEFAULTS.aiMaxConcurrency);
});

// ---- 6. Phase 1-3 architecture & feature #5 regressions ---------------------

test("background ledger coordinator merges concurrent tab writes and blocks stale writes after cache clear", async () => {
  const localData = {};
  const sessionData = {};
  let messageListener = null;
  const cancelledVideos = [];
  const makeStore = (bag) => ({
    async get(keys) {
      if (keys == null) return { ...bag };
      if (typeof keys === "string") return { [keys]: bag[keys] };
      const out = {};
      for (const [k, def] of Object.entries(keys)) out[k] = k in bag ? bag[k] : def;
      return out;
    },
    async set(patch) { Object.assign(bag, patch); },
    async remove(keys) { for (const k of [].concat(keys)) delete bag[k]; }
  });
  const ctx = {
    YTDS_SHARED: shared,
    URL,
    Date,
    setTimeout,
    clearTimeout,
    Promise,
    chrome: {
      runtime: {
        id: "ext-id",
        getURL: (p) => `chrome-extension://ext-id/${p}`,
        onMessage: { addListener: (fn) => { messageListener = fn; } }
      },
      tabs: { onRemoved: { addListener() {} } },
      storage: {
        local: makeStore(localData),
        session: makeStore(sessionData),
        onChanged: { addListener() {} }
      }
    },
    cancelAiTranslationsForVideo: (vid) => cancelledVideos.push(vid),
    cancelAiForSender: () => {},
    cancelAiRequestForSender: () => false,
    promoteAiRequestForSender: () => false,
    classifyAiRateLimit: () => ({ userVisible: false }),
    aiTranslateBatch: async () => []
  };
  loadTsModulesInVm(ctx, ["background/state.ts", "background/ledger.ts", "background/messages.ts"]);
  const controllerA = new AbortController();
  const controllerB = new AbortController();
  controllerA.signal.addEventListener("abort", () => cancelledVideos.push("vidA1234567"));
  controllerB.signal.addEventListener("abort", () => cancelledVideos.push("otherVid123"));
  ctx.aiControllers.set(1, new Set([
    { videoId: "vidA1234567", focusGeneration: 0, requestId: "r1", urgent: true, controller: controllerA, onPromote: null },
    { videoId: "otherVid123", focusGeneration: 0, requestId: "r2", urgent: true, controller: controllerB, onPromote: null }
  ]));

  const sendMsg = (msg, sender) => new Promise((resolve) => {
    messageListener(msg, sender, resolve);
  });
  const ytSender = {
    id: "ext-id",
    tab: { id: 1, url: "https://www.youtube.com/watch?v=vidA1234567" },
    url: "https://www.youtube.com/watch?v=vidA1234567"
  };
  const popupSender = { id: "ext-id", url: "chrome-extension://ext-id/popup.html" };
  const keyA = "aiLedgerV1:vidA1234567:hashA";

  // Concurrent writes from two tabs on the same video merge non-overlapping intervals
  const [w1, w2] = await Promise.all([
    sendMsg({
      type: "ledgerWrite", key: keyA, videoId: "vidA1234567", groups: 20,
      cacheRevision: 0,
      units: [[0, 4, "h1", "前五词"]]
    }, ytSender),
    sendMsg({
      type: "ledgerWrite", key: keyA, videoId: "vidA1234567", groups: 20,
      cacheRevision: 0,
      units: [[10, 14, "h2", "后五词"]]
    }, ytSender)
  ]);
  assert.equal(w1.ok, true);
  assert.equal(w2.ok, true);
  assert.ok(w2.bytes > 0);

  const readBack = await sendMsg({ type: "ledgerRead", key: keyA, videoId: "vidA1234567" }, ytSender);
  assert.equal(readBack.ok, true);
  assert.deepEqual(plain(readBack.record.units.map((u) => [u[0], u[1]])), [[0, 4], [10, 14]],
    "concurrent tab writes must preserve both non-overlapping ranges");

  // Clear current video cache from popup cancels in-flight work and blocks stale tab writes
  const clearResp = await sendMsg({
    type: "clearTranslationCache", scope: "video", videoId: "vidA1234567"
  }, popupSender);
  assert.equal(clearResp.ok, true);
  assert.equal(cancelledVideos.includes("vidA1234567"), true);
  assert.equal(cancelledVideos.includes("otherVid123"), false);

  const staleWrite = await sendMsg({
    type: "ledgerWrite", key: keyA, videoId: "vidA1234567", groups: 20,
    cacheRevision: 0,
    units: [[0, 4, "h1", "stale"]]
  }, ytSender);
  assert.equal(staleWrite.skipped, "cache-cleared",
    "stale tab write after cache clear must not resurrect the cache");
});

test("background RPM urgent preemption re-queues the oldest prefetch instead of rejecting it", async () => {
  const timers = new Set();
  const ctx = {
    YTDS_SHARED: shared, Date, Promise, chrome: {},
    setTimeout: (fn, ms) => {
      const id = setTimeout(() => { timers.delete(id); fn(); }, ms);
      timers.add(id);
      return id;
    },
    clearTimeout: (id) => { timers.delete(id); clearTimeout(id); }
  };
  loadTsModulesInVm(ctx, ["background/rate-limit.ts"]);

  try {
    const config = { baseUrl: "https://api.example.com", model: "m1", rateLimitRpm: 600 };
    const order = [];
    // First call consumes immediate slot; 250ms min spacing makes subsequent calls wait.
    await ctx.waitForAiRequestSlot(config, null, false);
    const prefetchPromise = ctx.waitForAiRequestSlot(config, null, false).then(() => order.push("prefetch"));
    const urgentPromise = ctx.waitForAiRequestSlot(config, null, true).then(() => order.push("urgent"));

    await Promise.all([prefetchPromise, urgentPromise]);
    assert.deepEqual(order, ["urgent", "prefetch"],
      "urgent request must run first while preempted prefetch survives and runs next");
  } finally {
    for (const id of timers) clearTimeout(id);
  }
});

test("background readBoundedResponseText caps oversized error bodies and IPv6 literals are rejected", async () => {
  assert.equal(shared.normalizeAiBaseUrl("https://[::1]:8443/v1"), "");
  assert.equal(shared.aiHostPermissionPattern("https://[::1]:8443/v1"), "");

  const ctx = {
    YTDS_SHARED: shared, TextDecoder, Uint8Array, Date, setTimeout, clearTimeout, Promise,
    chrome: { storage: { local: { get: async () => ({}) }, session: { get: async () => ({}), set: async () => {} } } }
  };
  loadTsModulesInVm(ctx, ["background/http.ts"]);

  let cancelled = false;
  const bigChunk = new Uint8Array(40000).fill(65); // 'A'
  let reads = 0;
  const fakeResp = {
    body: {
      getReader() {
        return {
          async read() {
            reads++;
            if (reads <= 10) return { value: bigChunk, done: false };
            return { value: undefined, done: true };
          },
          async cancel() { cancelled = true; },
          releaseLock() {}
        };
      }
    }
  };
  const bounded = await ctx.readBoundedResponseText(fakeResp, 4096);
  assert.equal(bounded.length, 4096);
  assert.equal(cancelled, true, "oversized error stream must cancel reader once cap is reached");
});

test("content cue-recovery enforces finite retry cap, defers when hidden, and scopes CC button to active player", () => {
  const scheduled = [];
  const activePlayer = { querySelector: () => null };
  const ctx = {
    settings: { enabled: true },
    captionSession: {
      currentVideoId: "liveVid1234",
      cueList: null,
      cueRecoveryTimer: null,
      cueRecoveryDeferred: false,
      cueRecoveryAttempt: 0,
      availableCaptionTracks: [{ id: "t1" }],
      forceReloadTimers: [],
      forceReloadInProgress: false,
      weEnabledCC: false
    },
    document: {
      hidden: true,
      readyState: "complete",
      querySelector: () => ({ getAttribute: () => "false", click() { throw new Error("must not click hidden player CC"); } })
    },
    getPlayer: () => activePlayer,
    getVideo: () => null,
    emitDebug: () => {},
    sendConfig: () => {},
    extensionContextAlive: () => true,
    captureCaptionSession: () => ({}),
    isCaptionSessionCurrent: () => true,
    setTimeout: (fn, ms) => { scheduled.push({ fn, ms }); return scheduled.length; },
    clearTimeout: () => {}
  };
  loadTsModulesInVm(ctx, ["content/cue-recovery.ts"]);

  assert.equal(ctx.queryCaptionButton(), null, "must not fall back to document CC button when active player has none");

  ctx.scheduleCueRecovery();
  assert.equal(scheduled.length, 0, "must defer recovery while tab is hidden");
  assert.equal(ctx.captionSession.cueRecoveryDeferred, true);

  ctx.document.hidden = false;
  ctx.captionSession.cueRecoveryAttempt = 16; // MAX_TRACK_RECOVERY_ATTEMPTS
  ctx.scheduleCueRecovery();
  assert.equal(scheduled.length, 0, "must stop scheduling after MAX_TRACK_RECOVERY_ATTEMPTS");
});

test("content non-urgent lookahead retry resumes via pumpAiCommitRegion and urgent preempts local-concurrency hold", async () => {
  const pumped = [];
  const state2 = shared.commitStateCreate({ start: 200, end: 250 }, 32);
  shared.commitStateExtendLookahead(state2, 230);
  const token = { revision: 1 };
  const timers = [];
  const ctx = {
    YTDS_SHARED: shared,
    AI_RATE_RETRY_LIMIT: 5,
    AI_COLD_RETRY_DELAYS_MS: [50, 100],
    captionSession: {
      cueEpoch: 1,
      cueVideoId: "vid1",
      activeGroupIdx: 10,
      activeCueIdx: 0,
      cueList: [],
      semanticFocusGeneration: 1,
      semanticRequestMeta: new Map(),
      semanticRequestHolds: new Map(),
      transInflight: new Set(),
      semanticRetryCounts: new Map(),
      semanticExhaustedRegions: new Map(),
      semanticVisibleErrors: new Map(),
      semanticGroupToCommitRegion: Array.from({ length: 260 }, (_, i) => (i < 100 ? 0 : i < 200 ? 1 : 2)),
      semanticCommitStateByRegion: new Map([[2, state2]])
    },
    semanticCommitState: (idx) => ctx.captionSession.semanticCommitStateByRegion.get(idx),
    aiCommitPending: (st) => st.cursor <= st.limitEnd && (st.targetThrough >= st.cursor || st.lookaheadThrough >= st.cursor || st.urgentTarget >= st.cursor),
    captureCaptionSession: () => token,
    isCaptionSessionCurrent: (tok) => tok === token,
    aiBatchRetryKey: (s, e, v, ep) => `${v}:${ep}:${s}:${e}`,
    emitDebug: () => {},
    emitCaptionStateTransition: () => {},
    pumpAiCommitRegion: (regionIndex, urgent, opts) => pumped.push({ regionIndex, urgent, opts }),
    aiRequestBatch: () => { throw new Error("non-urgent future retry must not route through aiRequestBatch"); },
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: () => {}
  };
  loadTsModulesInVm(ctx, ["content/semantic-requests.ts"]);

  // 1. Non-urgent retry on future region 2 resumes via pumpAiCommitRegion
  ctx.scheduleAiBatchRetry(200, 200, 250, "vid1", 1, "busy", {
    rateLimited: true, retryAfterMs: 1500, urgent: false,
    error: { limitReason: "local-concurrency" }
  });
  assert.equal(ctx.captionSession.transInflight.has("dsb:2"), true);
  assert.equal(timers.length, 1);

  // Urgent preempt can immediately release local-concurrency hold
  assert.equal(ctx.preemptAiLocalConcurrencyHold("dsb:2"), true);
  assert.equal(ctx.captionSession.transInflight.has("dsb:2"), false);

  // Re-schedule a normal non-urgent retry and fire timer
  ctx.scheduleAiBatchRetry(200, 200, 250, "vid1", 1, "429", {
    rateLimited: true, retryAfterMs: 500, urgent: false, error: { errorCode: "HTTP_429" }
  });
  timers[1].fn();
  assert.deepEqual(plain(pumped), [{ regionIndex: 2, urgent: false, opts: { bypassCache: false } }]);
});

test("MAIN world deletes bootstrap helper globals after inject.js boots, detects live sq= once, and consumes manual translation response without double fetch", async () => {
  const { MAIN_FILES } = require("./helpers");
  const listeners = new Map();
  const posts = [];
  const fetchCalls = [];
  const playerTrackRequests = [];
  const json3Body = JSON.stringify({
    events: [{ tStartMs: 0, dDurationMs: 2000, segs: [{ utf8: "你好世界" }] }]
  });
  let mockPlayerFetch;
  const ctx = {
    URL, AbortController,
    location: { href: "https://www.youtube.com/watch?v=liveVid1234", origin: "https://www.youtube.com", pathname: "/watch" },
    YTDS_SHARED: shared,
    XMLHttpRequest: function XMLHttpRequest() {},
    performance: { getEntriesByType: () => [] },
    document: {
      hidden: false,
      addEventListener: () => {},
      querySelector: () => null,
      getElementById: (id) => id === "movie_player" ? {
        getPlayerResponse: () => ({
          videoDetails: { videoId: "liveVid1234" },
          captions: {
            playerCaptionsTracklistRenderer: {
              captionTracks: [
                { vssId: ".en", languageCode: "en", name: { simpleText: "English" }, baseUrl: "https://www.youtube.com/api/timedtext?v=liveVid1234&lang=en" },
                { vssId: ".zh-Hans", languageCode: "zh-Hans", name: { simpleText: "中文" }, baseUrl: "https://www.youtube.com/api/timedtext?v=liveVid1234&lang=zh-Hans" }
              ]
            }
          }
        }),
        getOption: () => [],
        setOption: (_mod, _opt, track) => {
          playerTrackRequests.push(track);
          // Simulate YouTube player issuing its own fetch for the requested translation track.
          mockPlayerFetch = vm.runInContext(
            'window.fetch("https://www.youtube.com/api/timedtext?v=liveVid1234&lang=zh-Hans&pot=playerPot")',
            ctx
          );
        }
      } : null
    },
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {}
  };
  ctx.XMLHttpRequest.prototype.open = function open() {};
  ctx.XMLHttpRequest.prototype.send = function send() {};
  ctx.window = ctx;
  ctx.addEventListener = (type, cb) => listeners.set(type, cb);
  ctx.postMessage = (msg) => posts.push(msg);
  ctx.fetch = async (url) => {
    fetchCalls.push(String(url));
    if (String(url).includes("pot=playerPot")) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => "application/json" },
        text: async () => json3Body,
        clone: () => ({ text: async () => json3Body })
      };
    }
    return {
      ok: false,
      status: 500,
      headers: { get: () => "" },
      text: async () => "",
      clone: () => ({ text: async () => "" })
    };
  };
  loadTsModulesInVm(ctx, MAIN_FILES);

  // 1. Bootstrap globals must be deleted from window after inject.js boots.
  assert.equal(ctx.window.__ytdsInjected, true);
  for (const key of [
    "__ytdsCaptionTrackCatalog",
    "__ytdsCaptionTrackTransport",
    "__ytdsCaptionTranslationTrack",
    "__ytdsNetworkHooks",
    "__ytdsPlayerSession"
  ]) {
    assert.equal(key in ctx.window, false, `${key} must be deleted from window after inject.js boots`);
  }

  // 2. Manual translation track: initial direct fetch fails (500), triggering
  // requestPlayerTrack; player's own fetch response is consumed directly without
  // issuing an extra internal refetch.
  ctx.__onMsg = listeners.get("message");
  vm.runInContext(`__onMsg({
    source: window,
    origin: location.origin,
    data: { source: "ytds-content", type: "config", nonce: 1, captionTrackId: "auto", translationTrackId: "ai" }
  })`, ctx);
  const catalogPost = posts.find((p) => p.type === "caption-tracks");
  assert.ok(catalogPost, "initial config must publish caption-tracks catalog");
  const zhTrack = catalogPost.tracks.find((tr) => tr.languageCode === "zh-Hans");
  assert.ok(zhTrack, "catalog must contain zh-Hans track");
  ctx.__zhTrackId = zhTrack.id;
  vm.runInContext(`__onMsg({
    source: window,
    origin: location.origin,
    data: { source: "ytds-content", type: "config", nonce: 2, captionTrackId: "auto", translationTrackId: __zhTrackId }
  })`, ctx);
  await new Promise((r) => setTimeout(r, 20));
  if (mockPlayerFetch) await mockPlayerFetch;
  await new Promise((r) => setTimeout(r, 20));
  const transMsg = posts.find((p) => p.type === "translation-cues" && p.captionTrackId === zhTrack.id);
  assert.ok(transMsg, "player response must publish translation-cues directly");
  assert.equal(transMsg.cues[0].text, "你好世界");
  assert.equal(
    fetchCalls.filter((u) => u.includes("pot=playerPot")).length,
    1,
    "must not issue a duplicate fetch after consuming player's own translation response"
  );

  // 3. Live stream sq= URL emits nocues { reason: 'live-stream-sq' } once per video.
  await vm.runInContext('window.fetch("https://www.youtube.com/api/timedtext?v=liveVid1234&lang=en&sq=42")', ctx);
  await vm.runInContext('window.fetch("https://www.youtube.com/api/timedtext?v=liveVid1234&lang=en&sq=43")', ctx);
  const sqNocues = posts.filter((p) => p.type === "nocues" && p.reason === "live-stream-sq");
  assert.equal(sqNocues.length, 1, "live sq= should emit one live-stream-sq nocues notice per video");
});

test("content bridge stops cue recovery and auto-closes overlay/sidebar on live-stream-sq", () => {
  const paints = [];
  let overlayRemoved = 0;
  let sidebarRemoved = 0;
  let recoveryScheduled = 0;
  let ccClicks = 0;
  const ctx = {
    YTDS_SHARED: shared,
    settings: { enabled: true },
    document: {
      hidden: false,
      readyState: "complete",
      documentElement: { classList: { remove: () => {} } },
      querySelector: () => ({
        getAttribute: (k) => (k === "aria-pressed" ? "false" : "false"),
        click: () => { ccClicks++; }
      })
    },
    captionSession: {
      currentVideoId: "liveVid1234",
      configNonce: 5,
      cueList: null,
      cueRecoveryTimer: null,
      cueRecoveryDeferred: false,
      cueRecoveryAttempt: 0,
      liveStreamUnsupported: false,
      captionEnableTimer: null,
      forceReloadTimers: [],
      availableCaptionTracks: []
    },
    stopCueLoop: () => {},
    resetCaptionSessionState: () => {},
    emitDebug: () => {},
    getPlayer: () => null,
    getVideo: () => null,
    ensureOverlay: () => {},
    removeOverlay: () => { overlayRemoved++; },
    removeTranscriptSidebar: () => { sidebarRemoved++; },
    setOriginal: () => {},
    setTranslation: (text, _src, state) => paints.push({ text, state }),
    t: (_k, fb) => fb,
    setTimeout: () => { recoveryScheduled++; return 1; },
    clearTimeout: () => {}
  };
  loadTsModulesInVm(ctx, ["content/cue-recovery.ts", "content/bridge.ts"]);

  ctx.onNoCues({ videoId: "liveVid1234", nonce: 5, reason: "live-stream-sq" });
  assert.equal(ctx.captionSession.liveStreamUnsupported, true);
  assert.equal(paints.length, 0, "must auto-close without painting an error banner over the live video");
  assert.equal(overlayRemoved, 1, "must remove overlay on live-stream-sq");
  assert.equal(sidebarRemoved, 1, "must remove transcript sidebar on live-stream-sq");
  assert.equal(recoveryScheduled, 0, "must not schedule cue recovery on live-stream-sq");

  // Subsequent recovery / CC enable calls remain blocked for this live video.
  ctx.scheduleCueRecovery();
  ctx.ensureCaptionsOn(5, "test");
  assert.equal(recoveryScheduled, 0);
  assert.equal(ccClicks, 0);
});
