"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { loadShared, loadTsModulesInVm } = require("./helpers");

const shared = loadShared();
const plain = (value) => JSON.parse(JSON.stringify(value));

// ---- 1. shared/ regressions -------------------------------------------------

test("shared glossary parser round-trips source terms containing colons without corrupting entries", () => {
  const formatted = shared.formatChannelGlossaryText([
    { source: "Kingdom Come: Deliverance", target: "天国：拯救", note: "RPG title" },
    { source: "Re:Zero", target: "从零开始的异世界生活" }
  ]);
  const parsed = plain(shared.parseChannelGlossaryText(formatted));
  assert.equal(parsed.length, 2);
  assert.deepEqual(parsed[0], {
    source: "Kingdom Come: Deliverance",
    target: "天国：拯救",
    note: "RPG title"
  });
  assert.deepEqual(parsed[1], {
    source: "Re:Zero",
    target: "从零开始的异世界生活"
  });
  // Colon-only lines without arrows still parse normally.
  const colonOnly = plain(shared.parseChannelGlossaryText("KCD: 天国拯救"));
  assert.deepEqual(colonOnly, [{ source: "KCD", target: "天国拯救" }]);
});

test("shared cueReferenceAtoms preserves monotonic timestamps when timed offsets reach cue end", () => {
  const atoms = shared.cueReferenceAtoms([{
    start: 1000,
    end: 2000,
    text: "a b c d e",
    parts: [
      { text: "a", offsetMs: 0 },
      { text: "b", offsetMs: 500 },
      { text: "c", offsetMs: 999 },
      { text: "d", offsetMs: 999 },
      { text: "e", offsetMs: 999 }
    ]
  }]);
  assert.equal(atoms.length, 5);
  for (let i = 1; i < atoms.length; i++) {
    assert.ok(atoms[i].start >= atoms[i - 1].start,
      `atom ${i} start (${atoms[i].start}) must not move backwards below ${atoms[i - 1].start}`);
  }
});

test("shared sanitizeDiagnosticValue redacts Cookie headers, JSON pot/sig, URL-encoded secrets, and preserves JSON delimiters", () => {
  const cookieOut = shared.sanitizeDiagnosticValue("Cookie: session=supersecret123; theme=dark\nSet-Cookie: sid=topsecret456; HttpOnly");
  assert.equal(cookieOut.includes("supersecret123"), false);
  assert.equal(cookieOut.includes("topsecret456"), false);

  const jsonTokens = shared.sanitizeDiagnosticValue(JSON.stringify({ pot: "secret_pot_999", sig: "secret_sig_888" }));
  assert.equal(jsonTokens.includes("secret_pot_999"), false);
  assert.equal(jsonTokens.includes("secret_sig_888"), false);

  const encodedSecret = shared.sanitizeDiagnosticValue("https://example.com/?q=abc%2Bdef%3D123", {
    secrets: ["abc+def=123"]
  });
  assert.equal(encodedSecret.includes("abc%2Bdef%3D123"), false);

  const relUrlInJson = shared.sanitizeDiagnosticValue('{"url":"/api/timedtext?v=abc&pot=secret123","ok":true}');
  assert.equal(relUrlInJson.includes("secret123"), false);
  assert.equal(relUrlInJson.includes('"ok":true'), true, `must preserve trailing JSON: ${relUrlInJson}`);
});

test("shared JSONL parser preserves multi-chunk coordinate-pair units and rewinds spoken chunks behind marker chunks", () => {
  const decoded = shared.aiJsonlRecordFromLine(JSON.stringify([
    [[0, 2], "我今天"],
    [[3, 5], "去了公园。"]
  ]));
  assert.equal(decoded.error, "");
  assert.ok(decoded.record && decoded.record.type === "unit");
  assert.equal(decoded.record.chunks.length, 2);

  const items = [
    { id: "0", text: "Hello", startMs: 0, endMs: 300 },
    { id: "1", text: "world.", startMs: 300, endMs: 600 },
    { id: "2", text: ">>", startMs: 600, endMs: 700 },
    { id: "3", text: "Next", startMs: 700, endMs: 1000 }
  ];
  const st = shared.createAiJsonlTranslationState(items, "zh-CN", "en");
  const prefix = shared.aiJsonlLeadingRecordPrefix(st, {
    type: "unit",
    chunks: [[0, 1, "你好世界"], [2, 2, ">>"], [1, 3, "重叠错误"]]
  });
  assert.equal(prefix, null, "marker chunk >> must not shield the suspect spoken chunk [0,1] from rewind");
});

test("shared video metadata extracts chapters past 600 chars, cognates pass in Latin pairs, display splits mismatched cues, and transcript validates inputs", () => {
  const longDesc = `${"Intro filler text. ".repeat(40)}\n0:00 Intro\n2:30 Main\n5:00 Outro`;
  const meta = shared.normalizeVideoMetadata({
    videoId: "abcdefghijk",
    title: "Long Desc Video",
    description: longDesc,
    chapters: []
  });
  assert.equal(meta.chapters.length, 3);
  assert.equal(meta.chapters[1].title, "Main");

  // Single-word Latin cognate allowed for en -> fr, still rejected for en -> zh-CN.
  const frState = shared.createAiJsonlTranslationState([{ id: "0", text: "important", startMs: 0, endMs: 1000 }], "fr", "en");
  assert.equal(shared.pushAiJsonlTranslationRecord(frState, { type: "unit", chunks: [[0, 0, "important"]] }).ok, true);
  const zhState = shared.createAiJsonlTranslationState([{ id: "0", text: "important", startMs: 0, endMs: 1000 }], "zh-CN", "en");
  assert.equal(shared.pushAiJsonlTranslationRecord(zhState, { type: "unit", chunks: [[0, 0, "important"]] }).ok, false);

  // Oversized chunk splits even when chunk.cues has fewer entries than chunk.ids.
  const splitPlan = shared.alignedChunkDisplayPlan([{
    ids: ["0", "1", "2", "3"],
    cues: [{ start: 0, end: 1000, text: "A very long first sentence. And a very long second sentence." }],
    translation: "这是一个很长的第一句话。这是另一个很长的第二句话。"
  }], 30, 15);
  assert.ok(splitPlan.pages.length >= 2, `expected oversized chunk to split, got ${splitPlan.pages.length} page(s)`);

  // activeTranscriptIndex falls back to timestamp when firstGroup/lastGroup are missing.
  const activeIdx = shared.activeTranscriptIndex(
    [{ id: "a", startMs: 0, endMs: 1000 }, { id: "b", startMs: 1000, endMs: 2000 }],
    1500,
    0
  );
  assert.equal(activeIdx, 1);

  // buildTranscriptMarkdown prevents heading injection via invalid videoId and Infinity startMs.
  const md = shared.buildTranscriptMarkdown(
    [{ id: "a", startMs: Infinity, endMs: 1000, source: "Hello", translation: "你好" }],
    { videoId: "bad\n# Injected" }
  );
  assert.equal(md.includes("# Injected"), false);
  assert.equal(md.includes("Infinity"), false);

  // aiErrorDescriptor falls back past an invalid errorCode string to valid code.
  assert.equal(shared.aiErrorDescriptor({ errorCode: "not valid!", code: "RATE_LIMITED" }).code, "RATE_LIMITED");

  // commitStateShrinkForDeferral shrinks windowItems without moving cursor.
  const lane = shared.commitStateCreate(0, 100, 320);
  shared.commitStateAdvance(lane, 50, 320);
  assert.equal(shared.commitStateShrinkForDeferral(lane, 96), true);
  assert.equal(lane.cursor, 50);
  assert.equal(lane.windowItems, 96);
  assert.equal(lane.deferralShrunk, true);
});

// ---- 2. background/ regressions ---------------------------------------------

test("background glossary preserves other videos' topic cache, enforces keepKey eviction cap, and does not cache [] on malformed JSON", async () => {
  const localData = {
    aiChannelGlossariesV1: {
      UCold1: { channelId: "UCold1", channelName: "Old1", entries: [{ source: "a", target: "甲" }], updatedAt: 10 },
      UCold2: { channelId: "UCold2", channelName: "Old2", entries: [{ source: "b", target: "乙" }], updatedAt: 20 }
    },
    aiTopicGlossariesV1: {},
    aiGlossaryDistilledVideosV1: {},
    aiVideoTopicsCacheV1: {
      existingVid1: { topics: [{ slug: "rust-lang", label: "Rust" }], at: 100 }
    },
    aiChannelGlossaryRevisionV1: { rev: 1 }
  };
  let nextAiRaw = JSON.stringify({
    topics: [{ slug: "street-fighter-6", label: "Street Fighter 6" }],
    terms: [{ source: "Drive Rush", target: "绿冲" }]
  });
  const localStore = {
    async get(keys) {
      const out = {};
      for (const [k, def] of Object.entries(keys)) {
        out[k] = Object.prototype.hasOwnProperty.call(localData, k) ? structuredClone(localData[k]) : structuredClone(def);
      }
      return out;
    },
    async set(patch) {
      Object.assign(localData, structuredClone(patch));
    }
  };
  const ctx = {
    Map, Set, Array, Object, String, Number, Math, Date, JSON, Promise,
    YTDS_SHARED: shared,
    chrome: { storage: { local: localStore } },
    getAiConfig: async () => ({ baseUrl: "https://api.example.com", model: "m" }),
    aiRawCompletion: async () => ({ raw: nextAiRaw }),
    appendDebug: () => {},
    cleanTargetLang: (v) => v
  };
  loadTsModulesInVm(ctx, ["background/glossary.ts"]);

  const res = await ctx.distillVideoGlossary({
    videoId: "newVid00001",
    channelId: "UCnew123456",
    channelName: "FGC",
    sourceLang: "en",
    targetLang: "zh-CN",
    videoMetadata: { videoId: "newVid00001", title: "SF6 Guide", keywords: ["sf6"] },
    samples: [{ source: "Use Drive Rush", translation: "使用绿冲" }],
    force: false,
    debug: false
  });
  assert.equal(res.ok, true);
  assert.ok(localData.aiVideoTopicsCacheV1.existingVid1, "existing video topic cache must be preserved");
  assert.ok(localData.aiVideoTopicsCacheV1.newVid00001, "new video topic cache must be added");

  // Malformed JSON in classifyLockedTermTopic must not permanently poison aiVideoTopicsCacheV1 with [].
  nextAiRaw = "Sorry, I cannot output JSON right now.";
  const classifyFail = await ctx.classifyLockedTermTopic({
    videoId: "badJsonVid1",
    channelId: "UCnew123456",
    source: "Parry",
    target: "招架",
    videoMetadata: { videoId: "badJsonVid1", title: "SF6" },
    debug: false
  });
  assert.equal(classifyFail.ok, false);
  assert.equal(Object.prototype.hasOwnProperty.call(localData.aiVideoTopicsCacheV1, "badJsonVid1"), false);
});

test("background ledger fails closed on read error, enforces exact eviction cap, and reports quota-retry set failure", async () => {
  const store = {};
  let failGet = false;
  let failSetCount = 0;
  const localStore = {
    async get(keys) {
      if (failGet) throw new Error("transient storage read error");
      const out = {};
      for (const [k, def] of Object.entries(keys)) {
        out[k] = Object.prototype.hasOwnProperty.call(store, k) ? structuredClone(store[k]) : structuredClone(def);
      }
      return out;
    },
    async set(patch) {
      if (failSetCount > 0) {
        failSetCount--;
        throw new Error("QUOTA_BYTES exceeded");
      }
      Object.assign(store, structuredClone(patch));
    },
    async remove(keys) {
      for (const k of [].concat(keys)) delete store[k];
    }
  };
  const ctx = {
    Map, Set, Array, Object, String, Number, Math, Date, JSON, Promise, TextEncoder,
    YTDS_SHARED: shared,
    chrome: { storage: { local: localStore } },
    parseStrictFiniteNumber: shared.parseFiniteNumber || ((v) => (typeof v === "number" ? v : NaN)),
    utf8ByteLength: (s) => Buffer.byteLength(String(s || ""), "utf8")
  };
  loadTsModulesInVm(ctx, ["background/ledger.ts"]);

  // Seed 60 existing entries sharing the same future timestamp so stable sort puts new key last.
  const futureAt = Date.now() + 60000;
  store[shared.AI_LEDGER_INDEX_KEY] = {};
  for (let i = 0; i < 60; i++) {
    const k = `${shared.AI_LEDGER_KEY_PREFIX}vid${String(i).padStart(8, "0")}:h`;
    store[k] = { v: 1, groups: 5, units: [[0, 1, "h", "t", null]] };
    store[shared.AI_LEDGER_INDEX_KEY][k] = { chars: 50, bytes: 50, at: futureAt };
  }

  const newKey = `${shared.AI_LEDGER_KEY_PREFIX}newVid00001:h`;
  const writeOk = await ctx.ledgerWriteEntry({
    key: newKey,
    videoId: "newVid00001",
    groups: 5,
    cacheRevision: 0,
    units: [[0, 2, "h1", "t1", null], [1, 3, "h2", "t2", null]]
  });
  assert.equal(writeOk.written, true);
  assert.equal(Object.keys(store[shared.AI_LEDGER_INDEX_KEY]).length, 60, "eviction must never retain 61 videos");
  assert.equal(store[newKey].units.length, 1, "overlapping intra-batch intervals must be resolved");

  // Transient get failure must fail closed without clobbering aiLedgerIndexV1.
  failGet = true;
  const readFailRes = await ctx.ledgerWriteEntry({
    key: `${shared.AI_LEDGER_KEY_PREFIX}newVid00002:h`,
    videoId: "newVid00002",
    groups: 5,
    cacheRevision: 0,
    units: [[0, 1, "h", "t", null]]
  });
  failGet = false;
  assert.equal(readFailRes.written, false);
  assert.equal(Object.keys(store[shared.AI_LEDGER_INDEX_KEY]).length, 60);

  // Quota retry failure must return written: false (not silently true).
  failSetCount = 2;
  const quotaFailRes = await ctx.ledgerWriteEntry({
    key: `${shared.AI_LEDGER_KEY_PREFIX}newVid00003:h`,
    videoId: "newVid00003",
    groups: 5,
    cacheRevision: 0,
    units: [[0, 1, "h", "t", null]]
  });
  assert.equal(quotaFailRes.written, false);
});

test("background readBoundedResponseText marks trace stopped before cancelling oversized error body", async () => {
  const events = [];
  const ctx = {
    YTDS_SHARED: shared,
    TextDecoder,
    Uint8Array,
    Promise,
    chrome: { storage: { local: { get: async () => ({}) }, session: { get: async () => ({}), set: async () => {} } } },
    appendDebug: () => {},
    markAiNetworkTraceStopped: () => {}
  };
  loadTsModulesInVm(ctx, ["background/http.ts"]);

  const bigChunk = new Uint8Array(2048).fill(65);
  const fakeResp = {
    body: {
      getReader() {
        return {
          async read() { return { value: bigChunk, done: false }; },
          async cancel(reason) { events.push(["cancel", reason]); },
          releaseLock() {}
        };
      }
    }
  };
  await ctx.readBoundedResponseText(fakeResp, 1024, (reason) => events.push(["markStopped", reason]));
  assert.deepEqual(events, [["markStopped", "error-body-limit"], ["cancel", "error-body-limit"]]);
});

// ---- 3. content/ regressions ------------------------------------------------

test("content aiUnitPreservingSlice preserves straddling unit members and seek adoption keeps streaming lookahead writers", () => {
  const ctx = {
    Map, Set, Array, Object, String, Number, Math, Date, Promise,
    YTDS_SHARED: shared,
    captionSession: {
      cueVideoId: "vid1",
      cueEpoch: 1,
      semanticRequestMeta: new Map(),
      semanticCommitStateByRegion: new Map(),
      semanticCommitRegions: [{ start: 0, end: 99 }, { start: 100, end: 199 }],
      semanticGroupToCommitRegion: [...new Array(100).fill(0), ...new Array(100).fill(1)],
      sentGroups: Array.from({ length: 200 }, (_, i) => ({ text: `w${i}` }))
    },
    isCaptionSessionCurrent: () => true,
    aiLookaheadItems: () => 200
  };
  loadTsModulesInVm(ctx, ["content/semantic-requests.ts"]);

  // Straddling unit [19,20,21,22] must keep members 19,20 when slicing [21,60].
  const items = [
    { id: "19", unitId: "u1", translation: "straddle" },
    { id: "20", unitId: "u1", translation: "straddle" },
    { id: "21", unitId: "u1", translation: "straddle" },
    { id: "22", unitId: "u1", translation: "straddle" },
    { id: "23", unitId: "u2", translation: "clean" }
  ];
  const sliced = ctx.aiUnitPreservingSlice(items, 21, 60);
  assert.deepEqual(sliced.map((x) => x.id), ["19", "20", "21", "22", "23"]);

  // Streaming lookahead writer in Region 0 (requestStart=0, requestEnd=99) that
  // already committed through cursor=60 must be kept when user rewinds to target=20.
  const state0 = shared.commitStateCreate(0, 99, 100);
  shared.commitStateAdvance(state0, 60, 100);
  ctx.captionSession.semanticCommitStateByRegion.set(0, state0);
  ctx.captionSession.semanticRequestMeta.set("dsb:0", {
    regionIndex: 0,
    requestStart: 0,
    requestEnd: 99,
    commitFloor: 0,
    reqVid: "vid1",
    reqEpoch: 1,
    requestId: "r1"
  });
  const kept = ctx.aiCommitRequestsWantedAfterSeek(20);
  assert.equal(kept.has("dsb:0"), true, "actively streaming lookahead writer must not be cancelled on rewind");
});

test("content handleAiBatchRejected guards completed region and handleAiBatchAccepted shrinks window on deferral after streaming progress", () => {
  const retryCalls = [];
  const state0 = shared.commitStateCreate(0, 10, 320);
  shared.commitStateAdvance(state0, 11, 320); // Region 0 already finished via streaming!

  const state1 = shared.commitStateCreate(11, 100, 320);
  shared.commitStateAdvance(state1, 50, 320); // Region 1 advanced via streaming progress.

  const ctx = {
    Map, Set, Array, Object, String, Number, Math, Date, Promise, queueMicrotask,
    YTDS_SHARED: shared,
    captionSession: {
      cueVideoId: "vid1",
      cueEpoch: 1,
      activeGroupIdx: 0,
      semanticRetryCounts: new Map(),
      semanticExhaustedRegions: new Map(),
      semanticVisibleErrors: new Map()
    },
    emitDebug: () => {},
    emitCaptionStateTransition: () => {},
    captureCaptionSession: () => ({ rev: 1 }),
    isCaptionSessionCurrent: () => true,
    repaintActiveAiTranslation: () => {},
    aiConfiguredRequestItems: () => 320,
    aiMaxRequestItems: () => 320,
    aiCommitPending: (st) => st.cursor <= st.limitEnd,
    commitSemanticResponsePrefix: (_r, start) => start,
    aiAlignedRecoveryInput: (t) => t,
    aiLeadingUnitReachesRequestEnd: () => false,
    aiBatchRetryKey: (s, e, v, ep) => `${v}:${ep}:${s}:${e}`,
    scheduleAiBatchRetry: (...args) => retryCalls.push(args),
    aiSkipCommittedBlock: () => {},
    advanceAiLookahead: () => {}
  };
  loadTsModulesInVm(ctx, ["content/semantic-results.ts"]);

  // 1) Region 0 already completed (cursor=11 > requestEnd=10) and spanning request gets 429:
  // must NOT call scheduleAiBatchRetry with out-of-region retryStart=11!
  ctx.handleAiBatchRejected({
    request: { regionIndex: 0 },
    state: state0,
    regionIndex: 0,
    requestId: "r0",
    requestStart: 0,
    requestEnd: 10,
    reqVid: "vid1",
    reqEpoch: 1,
    urgent: false
  }, { ok: false, rateLimited: true, retryAfterMs: 10000, errorCode: "HTTP_429" });
  assert.equal(retryCalls.length, 0, "completed region must not schedule an out-of-region retry");

  // 2) Region 1 streamed progress from 11 -> 50, then final response reports deferredIds:
  // windowItems must shrink to 96 via commitStateShrinkForDeferral.
  ctx.handleAiBatchAccepted({
    request: { regionIndex: 1, limitEnd: 100, itemCount: 90, maxRequestItems: 320 },
    state: state1,
    regionIndex: 1,
    requestId: "r1",
    requestStart: 11,
    requestEnd: 100,
    reqVid: "vid1",
    reqEpoch: 1,
    urgent: false
  }, { ok: true, translations: [], deferredIds: ["50", "51"] });
  assert.equal(state1.windowItems, 96);
  assert.equal(state1.deferralShrunk, true);
});

test("content onInjectMessage rejects nonce=0 before config and handleStorageChange ignores redundant enabled echo", () => {
  let onCuesCalled = 0;
  const bridgeCtx = {
    Map, Set, Array, Object, String, Number,
    YTDS_SHARED: shared,
    window: null,
    location: { origin: "https://www.youtube.com" },
    settings: { enabled: true },
    uiDom: { settingsLoaded: false },
    captionSession: { currentVideoId: "vid00000001", configNonce: 0 },
    onCues: () => { onCuesCalled++; },
    emitDebug: () => {}
  };
  bridgeCtx.window = bridgeCtx;
  loadTsModulesInVm(bridgeCtx, ["content/bridge.ts"]);

  bridgeCtx.onInjectMessage({
    source: bridgeCtx,
    origin: "https://www.youtube.com",
    data: { source: "ytds-inject", type: "cues", videoId: "vid00000001", nonce: 0, cues: [] }
  });
  assert.equal(onCuesCalled, 0, "nonce=0 cues message before sendConfig must be rejected");

  // handleStorageChange must not re-send config when player-toggle already updated settings.enabled.
  let sendConfigCalls = 0;
  let onStorageChanged = null;
  const uiCtx = {
    Map, Set, Array, Object, String, Number,
    YTDS_SHARED: shared,
    chrome: { storage: { onChanged: { addListener(fn) { onStorageChanged = fn; } } } },
    captionSession: { currentVideoId: "vid00000001", cueList: null, activeGroupIdx: -1 },
    sendConfig: () => { sendConfigCalls++; },
    scheduleCueRecovery: () => {},
    applyStateToDom: () => {},
    syncPlayerToggle: () => {},
    syncCaptions: () => {}
  };
  loadTsModulesInVm(uiCtx, ["content/state-ui.ts"]);
  assert.equal(typeof onStorageChanged, "function");
  uiCtx.settings.enabled = true; // already set optimistically by player toggle
  onStorageChanged({ enabled: { oldValue: false, newValue: true } }, "sync");
  assert.equal(sendConfigCalls, 0, "echoed enabled change must not trigger duplicate sendConfig");
});

// ---- 4. inject/ regressions -------------------------------------------------

test("inject track selection prefers declared defaultAudioLanguage, excludes tlang watches, and migrates proof URLs", () => {
  const tracksCtx = {
    Map, Set, Array, Object, String, Number, URL, URLSearchParams,
    location: { href: "https://www.youtube.com/watch?v=vidAudio001" },
    window: {
      ytInitialPlayerResponse: {
        videoDetails: { videoId: "vidAudio001", defaultAudioLanguage: "en" },
        captions: {
          playerCaptionsTracklistRenderer: {
            audioTracks: [{ captionTrackIndices: [0, 1] }],
            captionTracks: [
              { baseUrl: "https://www.youtube.com/api/timedtext?v=vidAudio001&lang=ar", languageCode: "ar", vssId: ".ar", name: { simpleText: "Arabic" } },
              { baseUrl: "https://www.youtube.com/api/timedtext?v=vidAudio001&lang=en&kind=asr", languageCode: "en", kind: "asr", vssId: "a.en", name: { simpleText: "English (auto)" } }
            ]
          }
        }
      }
    },
    document: { getElementById: () => null, querySelector: () => null }
  };
  loadTsModulesInVm(tracksCtx, ["inject/caption-tracks.ts"]);
  const catalog = tracksCtx.scan("vidAudio001");
  assert.ok(catalog && catalog.preferredTrackId.includes(":en:"),
    `expected English track via defaultAudioLanguage, got ${catalog && catalog.preferredTrackId}`);

  // selectIncomingTrackCandidate must set watches: false on tlang URLs in explicit mode,
  // and reconcileCaptionCatalog must retain proof-bearing URLs across ID migration.
  const sessCtx = { Map, Set, Array, Object, String, Number, URL, URLSearchParams };
  loadTsModulesInVm(sessCtx, ["inject/player-session.ts"]);

  const explicitTlang = sessCtx.selectIncomingTrackCandidate(
    "https://www.youtube.com/api/timedtext?v=vidAudio001&lang=en&tlang=zh-Hans&pot=P1",
    {
      selectedCaptionTrackId: "track:en:manual:.en",
      preferredCaptionTrackId: "track:en:manual:.en",
      availableCaptionTracks: [{ id: "track:en:manual:.en", languageCode: "en", kind: "manual", label: "English" }],
      captionTrackSources: new Map()
    },
    {
      sourceTrackUrl: (u) => u.replace("&tlang=zh-Hans", ""),
      captionTrackIdForUrl: () => "track:en:manual:.en",
      hasTlang: (u) => u.includes("tlang=")
    }
  );
  assert.equal(explicitTlang.watches, false, "tlang response must never be watched directly in explicit mode");

  const proofUrl = "https://www.youtube.com/api/timedtext?v=vidAudio001&lang=en&pot=PROOF1";
  const baseUrl = "https://www.youtube.com/api/timedtext?v=vidAudio001&lang=en";
  const reconciled = sessCtx.reconcileCaptionCatalog(
    {
      tracks: [{ id: "track:en:manual:.en", languageCode: "en", kind: "manual", label: "English" }],
      preferredTrackId: "track:en:manual:.en",
      sources: { "track:en:manual:.en": baseUrl },
      sourceKeys: { "track:en:manual:.en": "en:manual" },
      fingerprint: "fp1"
    },
    {
      captionTrackFingerprint: "",
      availableCaptionTracks: [{ id: "track:en:manual:obs1", languageCode: "en", kind: "manual", label: "en" }],
      captionTrackSources: new Map([["track:en:manual:obs1", proofUrl]]),
      captionTrackSourceKeys: new Map([["en:manual", "track:en:manual:obs1"]]),
      catalogPreferredCaptionTrackId: "",
      preferredCaptionTrackId: "",
      selectedCaptionTrackId: "auto",
      selectedTranslationTrackId: "ai",
      sourceTrackId: "track:en:manual:obs1",
      sourceUrl: proofUrl,
      pendingTranslationTrackId: ""
    },
    {
      hasSessionParams: (u) => u.includes("pot="),
      vidOfUrl: () => "vidAudio001",
      normKey: () => "en:manual"
    }
  );
  assert.equal(reconciled.captionTrackSources.get("track:en:manual:.en"), proofUrl,
    "proof-bearing URL must migrate from observed track ID to catalog vssId");
});

test("inject translation-track ignores stale player response and video-metadata fails closed on missing ytInitialData videoId", () => {
  const ttCtx = { Map, Set, Array, Object, String, Number, URL, URLSearchParams, Promise };
  loadTsModulesInVm(ttCtx, ["inject/translation-track.ts"]);
  const ctrl = ttCtx.createController({
    trackTransport: {
      fetchCaptionCues: async () => new Promise(() => {}), // stays pending
      parseCaptionResponse: () => [{ start: 0, end: 1000, text: "hi" }],
      sourceLanguageOf: () => "ja",
      trackKindOf: () => "manual",
      donorRequestUrl: (u) => u,
      hasSessionParams: () => true
    },
    getCurrentVideoId: () => "vid1",
    getAvailableTracks: () => [{ id: "track:ja:manual:.ja", languageCode: "ja", kind: "manual", label: "Japanese" }],
    getSelectedCaptionTrackId: () => "auto",
    getPreferredCaptionTrackId: () => "",
    getTrackSource: (id) => id === "track:ja:manual:.ja" ? "https://www.youtube.com/api/timedtext?v=vid1&lang=ja" : "",
    getDonorUrl: () => "",
    recordTrackSource: () => {},
    normKey: (u) => u,
    markInternal: () => {},
    requestPlayerTrack: () => true,
    post: () => {},
    postDiagnostic: () => {}
  });
  ctrl.setSelectedTrackId("track:fr:manual:.fr");
  ctrl.setPendingTrackId("track:fr:manual:.fr");
  ctrl.observeIncoming("track:fr:manual:.fr", "https://www.youtube.com/api/timedtext?v=vid1&lang=fr", true);
  // User switches to Japanese before French player response arrives.
  ctrl.setSelectedTrackId("track:ja:manual:.ja");
  ctrl.fetchCues();
  assert.equal(ctrl.needsRetry(), false);
  // Stale French player response arrives: must not clobber fetchInFlight for Japanese.
  ctrl.consumePlayerResponse("https://www.youtube.com/api/timedtext?v=vid1&lang=fr", "{}", { status: 200 });
  assert.equal(ctrl.needsRetry(), false, "stale player response must not clear fetchInFlight for new track");

  // video-metadata must fail closed when ytInitialData lacks watchEndpoint.videoId.
  const metaCtx = {
    Map, Set, Array, Object, String, Number,
    window: {
      ytInitialPlayerResponse: {
        videoDetails: { videoId: "vidNew00001", title: "New Video", channelId: "UC12345678", author: "Ch", keywords: ["rust"] },
        microformat: { playerMicroformatRenderer: { category: "Science & Technology" } }
      },
      ytInitialData: {
        // Missing currentVideoEndpoint.watchEndpoint.videoId -> stale initial chapters must be ignored!
        playerOverlays: {
          playerOverlayRenderer: {
            decoratedPlayerBarRenderer: {
              decoratedPlayerBarRenderer: {
                playerBar: {
                  multiMarkersPlayerBarRenderer: {
                    markersMap: [{
                      key: "AUTO_CHAPTERS",
                      value: { chapters: [{ chapterRenderer: { timeRangeStartMillis: 0, title: { simpleText: "Stale Chapter" } } }] }
                    }]
                  }
                }
              }
            }
          }
        }
      }
    },
    document: { getElementById: () => null, querySelector: () => null }
  };
  loadTsModulesInVm(metaCtx, ["inject/video-metadata.ts"]);
  const scanned = metaCtx.scanVideoMetadata("vidNew00001");
  assert.equal(scanned.chapters.length, 0, "ytInitialData without matching videoId must fail closed");
  const fp1 = metaCtx.videoMetadataFingerprint(scanned);
  const fp2 = metaCtx.videoMetadataFingerprint({ ...scanned, category: "Gaming", keywords: ["sf6"] });
  assert.notEqual(fp1, fp2, "videoMetadataFingerprint must include category and keywords");
});

// ---- 5. popup/ regressions --------------------------------------------------

test("popup guards pagehide flush during hydration, clears secrets on rejected baseUrl, and rejects [null] backup profiles", async () => {
  const localWrites = [];
  const syncWrites = [];
  const elements = {
    aiApiKey: { value: "" },
    aiBaseUrl: { value: "http://192.168.1.5:8000/v1" },
    aiModel: { value: "deepseek-v4-flash" },
    targetLang: { value: "zh-CN" }
  };
  const ctx = {
    Map, Set, Array, Object, String, Number, Math, Date, JSON, Promise, URL, TextEncoder,
    setTimeout, clearTimeout,
    YTDS_SHARED: shared,
    document: { getElementById: (id) => elements[id] || null },
    chrome: {
      storage: {
        local: {
          get: async () => ({ aiApiKeys: { deepseek: "sk-real-secret-1234" } }),
          set: async (patch) => localWrites.push(structuredClone(patch))
        },
        sync: {
          get: async () => ({ aiExtraBodyRevision: 1 }),
          set: async (patch) => syncWrites.push(structuredClone(patch))
        }
      }
    }
  };
  loadTsModulesInVm(ctx, ["popup/state.ts", "popup/ai-profiles.ts", "popup/config-transfer.ts"]);

  // 1) normalizeAiConfigProfile must NOT bind a rejected baseUrl's apiKey to DeepSeek fallback.
  const norm = ctx.normalizeAiConfigProfile({
    baseUrl: "http://10.0.0.8:8000/v1",
    model: "llama3",
    apiKey: "sk-internal-secret",
    extraBody: '{"temperature":0.2}'
  }, 0);
  assert.equal(norm.baseUrl, shared.AI_DEFAULT_BASE_URL);
  assert.equal(norm.apiKey, "", "rejected baseUrl must not leak its apiKey to fallback DeepSeek profile");
  assert.equal(norm.extraBody, "{}");

  // 2) flushPendingPopupEditsSync must be a no-op while aiDomHydrating === true.
  ctx.popupState.aiConfigProfileStore = {
    activeId: "p1",
    profiles: [ctx.normalizeAiConfigProfile({ id: "p1", baseUrl: shared.AI_DEFAULT_BASE_URL, model: "deepseek-v4-flash", apiKey: "sk-real-secret-1234" }, 0)]
  };
  ctx.popupState.cachedAiApiKeys = { deepseek: "sk-real-secret-1234" };
  ctx.popupState.aiConfigProfileReady = true;
  ctx.popupState.aiDomHydrating = true;
  ctx.flushPendingPopupEditsSync();
  assert.equal(localWrites.length, 0, "pagehide during hydration must never wipe saved API key");

  // 3) Even after hydration, invalid #aiBaseUrl input must block overwriting previous endpoint's API key.
  ctx.popupState.aiDomHydrating = false;
  elements.aiApiKey.value = "sk-wrong-endpoint-key";
  elements.aiBaseUrl.value = "http://proxy.lan:8080/v1";
  const saved = await ctx.saveCurrentAiApiKey("sk-wrong-endpoint-key");
  assert.equal(saved, false);
  ctx.flushPendingPopupEditsSync();
  assert.equal(ctx.popupState.cachedAiApiKeys.deepseek, "sk-real-secret-1234");
  assert.equal(localWrites.length, 0);

  // 4) Malformed backup with profiles: [null] must fail validation instead of synthesizing defaults.
  assert.throws(() => ctx.normalizeConfigBackup({
    format: "captionai-duo-settings",
    version: 1,
    settings: {},
    local: { aiConfigProfileStoreV1: { profiles: [null] } }
  }), /missing-profiles/);
});
