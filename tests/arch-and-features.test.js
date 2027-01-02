"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { loadShared, loadTsModulesInVm } = require("./helpers");

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function makeReadableStream(chunks) {
  const encoder = new TextEncoder();
  let index = 0;
  return {
    getReader() {
      return {
        async read() {
          if (index >= chunks.length) return { done: true, value: undefined };
          const value = encoder.encode(chunks[index++]);
          return { done: false, value };
        },
        cancel() { return Promise.resolve(); },
        releaseLock() {}
      };
    }
  };
}

function makeMockResponse(chunks, contentType = "text/event-stream") {
  const fullText = chunks.join("");
  return {
    ok: true,
    status: 200,
    headers: {
      get(name) {
        return String(name || "").toLowerCase() === "content-type" ? contentType : null;
      }
    },
    body: makeReadableStream(chunks),
    async text() { return fullText; }
  };
}

// =========================================================================
// Feature #5: OpenAI-Compatible SSE Parsing & Inline Error Rejection
// =========================================================================

test("SSE parser extracts deltas, usage, finish_reason and rejects inline 200 OK SSE errors", async () => {
  const shared = loadShared();
  const context = vm.createContext({
    YTDS_SHARED: shared,
    TextDecoder,
    TextEncoder,
    URL,
    Date,
    Math,
    AbortController
  });
  loadTsModulesInVm(context, ["background/sse.ts"]);
  const noop = () => {};

  const okStream = makeMockResponse([
    'data: {"choices":[{"delta":{"content":"[[0,0,"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"\\"世界\\"]]"},"finish_reason":"stop"}],"usage":{"prompt_tokens":120,"completion_tokens":15,"total_tokens":135,"prompt_cache_hit_tokens":60}}\n\n',
    'data: [DONE]\n\n'
  ]);
  const res = await context.readSseResponse(okStream, 5, Date.now(), null, noop);
  assert.equal(res.text, '[[0,0,"世界"]]');
  assert.equal(res.finishReason, "stop");
  const usage = shared.normalizeAiTokenUsage(res.usage);
  assert.equal(usage.promptTokens, 120);
  assert.equal(usage.cacheHitTokens, 60);
  assert.equal(usage.completionTokens, 15);

  // Inline 200 OK SSE {"error": ...} must throw instead of succeeding with empty output
  const errStream = makeMockResponse([
    'data: {"error":{"type":"overloaded_error","message":"Provider overloaded"}}\n\n'
  ]);
  await assert.rejects(
    () => context.readSseResponse(errStream, 5, Date.now(), null, noop),
    (err) => err && /Provider overloaded/i.test(err.message)
  );
});

// =========================================================================
// Arch #1: Versioned CacheClearState & Serialized mutateGlossary
// =========================================================================

test("versioned CacheClearState prevents interleaved video cache clears from resurrecting stale writes", async () => {
  const shared = loadShared();
  const local = {};
  const bgCtx = vm.createContext({
    YTDS_SHARED: shared,
    chrome: {
      storage: {
        local: {
          async get(defaults) {
            if (defaults === null) return structuredClone(local);
            if (Array.isArray(defaults)) {
              const out = {};
              for (const k of defaults) if (k in local) out[k] = structuredClone(local[k]);
              return out;
            }
            return { ...defaults, ...structuredClone(local) };
          },
          async set(patch) { Object.assign(local, structuredClone(patch)); },
          async remove(keys) { for (const k of [].concat(keys)) delete local[k]; }
        },
        sync: { async get(d) { return { ...d }; }, async set() {} },
        session: { async get(d) { return { ...d }; }, async set() {}, async remove() {} }
      },
      runtime: { id: "ext-test" }
    },
    URL,
    Date,
    Math,
    TextEncoder
  });
  loadTsModulesInVm(bgCtx, ["background/state.ts", "background/ledger.ts"]);

  const keyA = "aiLedgerV1:vidAAAAAAA1:hashA";
  const keyB = "aiLedgerV1:vidBBBBBBB2:hashB";
  await bgCtx.ledgerWriteEntry({
    key: keyA, videoId: "vidAAAAAAA1", groups: 2, cacheRevision: 0,
    units: [[0, 0, "Hello", "你好"]]
  });
  await bgCtx.ledgerWriteEntry({
    key: keyB, videoId: "vidBBBBBBB2", groups: 2, cacheRevision: 0,
    units: [[0, 0, "World", "世界"]]
  });

  // Clear video A (rev 1), then clear video B (rev 2).
  await bgCtx.clearAiTranslationCache("vidAAAAAAA1");
  await bgCtx.clearAiTranslationCache("vidBBBBBBB2");
  const clearState = local[shared.AI_CACHE_CLEAR_REVISION_KEY];
  assert.equal(clearState.rev, 2);
  assert.equal(clearState.byVideo.vidAAAAAAA1, 1);
  assert.equal(clearState.byVideo.vidBBBBBBB2, 2);

  // Stale write for video A with cacheRevision=0 must be rejected even though top-level videoId is now video B!
  const staleWriteA = await bgCtx.ledgerWriteEntry({
    key: keyA, videoId: "vidAAAAAAA1", groups: 2, cacheRevision: 0,
    units: [[0, 0, "Hello", "僵尸译文"]]
  });
  assert.equal(staleWriteA.written, false);
  assert.equal(staleWriteA.skipped, "cache-cleared");
  const readA = await bgCtx.ledgerReadEntry(keyA, "vidAAAAAAA1");
  assert.equal(readA.record, null);

  // Fresh write with cacheRevision=1 for video A succeeds.
  const freshWriteA = await bgCtx.ledgerWriteEntry({
    key: keyA, videoId: "vidAAAAAAA1", groups: 2, cacheRevision: 1,
    units: [[0, 0, "Hello", "新译文"]]
  });
  assert.equal(freshWriteA.written, true);
  const readA2 = await bgCtx.ledgerReadEntry(keyA, "vidAAAAAAA1");
  assert.equal(readA2.record.units[0][3], "新译文");
});

test("background mutateGlossary serializes concurrent writes and enforces sender permission boundaries", async () => {
  const shared = loadShared();
  const local = {};
  const bgCtx = vm.createContext({
    YTDS_SHARED: shared,
    chrome: {
      storage: {
        local: {
          async get(defaults) {
            await new Promise((r) => setTimeout(r, 4));
            return { ...defaults, ...structuredClone(local) };
          },
          async set(patch) { Object.assign(local, structuredClone(patch)); }
        }
      }
    },
    Date,
    Math
  });
  loadTsModulesInVm(bgCtx, ["background/glossary.ts"]);

  // Fire two concurrent upserts on the same channel — neither may clobber the other.
  const [r1, r2] = await Promise.all([
    bgCtx.mutateGlossary({
      action: "upsertChannelTerm",
      channelId: "UC1234567890",
      channelName: "TechTalk",
      source: "RLHF",
      target: "RLHF"
    }, false),
    bgCtx.mutateGlossary({
      action: "upsertChannelTerm",
      channelId: "UC1234567890",
      channelName: "TechTalk",
      source: "KV Cache",
      target: "键值缓存"
    }, false)
  ]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  const storeKey = shared.AI_CHANNEL_GLOSSARY_STORE_KEY;
  const entries = local[storeKey].UC1234567890.entries;
  assert.equal(entries.length, 2);
  assert.ok(entries.some((e) => e.source === "RLHF"));
  assert.ok(entries.some((e) => e.source === "KV Cache"));

  // YouTube sender (allowReplaceStores=false) must NOT be allowed to replaceStores or deleteGroup.
  const deniedReplace = await bgCtx.mutateGlossary({ action: "replaceStores", channelStore: {} }, false);
  const deniedDelete = await bgCtx.mutateGlossary({ action: "deleteGroup", scope: "channel", key: "UC1234567890" }, false);
  assert.equal(deniedReplace.ok, false);
  assert.equal(deniedDelete.ok, false);
  assert.equal(local[storeKey].UC1234567890.entries.length, 2);

  // Popup sender (allowReplaceStores=true) can delete a single term cleanly.
  const deleted = await bgCtx.mutateGlossary({
    action: "deleteTerm", scope: "channel", key: "UC1234567890", source: "RLHF"
  }, true);
  assert.equal(deleted.ok, true);
  assert.equal(local[storeKey].UC1234567890.entries.length, 1);
});

// =========================================================================
// Arch #1b: Delta Ledger Flush
// =========================================================================

test("translation-ledger flushes only dirtyUnitStarts deltas and separates keys by baseUrl", async () => {
  const shared = loadShared();
  const sentWrites = [];
  const context = vm.createContext({
    YTDS_SHARED: shared,
    settings: { ...shared.DEFAULTS, targetLang: "zh-CN" },
    extensionContextAlive: () => true,
    sendRuntimeMessage(msg, cb) {
      if (msg && msg.type === "ledgerRead") cb({ ok: true, record: null, clearState: { rev: 3, allRev: 0, byVideo: {} } });
      else if (msg && msg.type === "ledgerWrite") {
        sentWrites.push(structuredClone(msg));
        cb({ ok: true, written: true });
      } else cb({ ok: true });
      return true;
    },
    chrome: {
      storage: { local: { async get(d) { return { ...d }; }, async set() {} } },
      runtime: { lastError: null, getURL: (p) => `chrome-extension://ext/${p || ""}`, sendMessage() {} }
    },
    setTimeout,
    clearTimeout,
    Date,
    Math,
    TextEncoder
  });
  loadTsModulesInVm(context, ["content/session-state.ts", "content/translation-ledger.ts"]);

  context.captionSession.cueVideoId = "vidLedger123";
  context.captionSession.cueTrackSignature = "en:manual";
  context.captionSession.sentGroups = [
    { startMs: 0, endMs: 2000, text: "First line." },
    { startMs: 2000, endMs: 4000, text: "Second line." }
  ];
  const deepseekKey = context.aiLedgerStorageKey();
  context.settings.aiBaseUrl = "https://generativelanguage.googleapis.com/v1beta/openai";
  const geminiKey = context.aiLedgerStorageKey();
  assert.ok(deepseekKey.startsWith("aiLedgerV1:vidLedger123:"));
  assert.notEqual(geminiKey, deepseekKey);

  context.captionSession.ledger = {
    key: geminiKey,
    videoId: "vidLedger123",
    groups: 2,
    loaded: true,
    loading: null,
    units: new Map([[0, [0, 0, "First line.", "第一句。"]]]),
    dirtyUnitStarts: new Set([0]),
    saveTimer: null,
    cacheRevision: 3,
    cacheRevisionLoaded: true,
    discarded: false,
    hydratedCount: 0
  };

  await context.flushAiLedger(context.captionSession.ledger);
  assert.equal(sentWrites.length, 1);
  assert.deepEqual(sentWrites[0].units.map((u) => u[0]), [0]);
  assert.equal(context.captionSession.ledger.dirtyUnitStarts.size, 0);

  // Adding unit 1 flushes ONLY unit 1 (delta), not unit 0 again.
  context.captionSession.ledger.units.set(1, [1, 1, "Second line.", "第二句。"]);
  context.captionSession.ledger.dirtyUnitStarts.add(1);
  await context.flushAiLedger(context.captionSession.ledger);
  assert.equal(sentWrites.length, 2);
  assert.deepEqual(sentWrites[1].units.map((u) => u[0]), [1]);
});

// =========================================================================
// Arch #5: Script-Pair Validation
// =========================================================================

test("script-pair validation handles same-script vs cross-script pairs and bicameral overrun gating", () => {
  const shared = loadShared();
  const transCtx = vm.createContext({ YTDS_SHARED: shared });
  loadTsModulesInVm(transCtx, ["shared/translation.ts"]);

  assert.equal(shared.scriptFamilyOf("en"), "latin");
  assert.equal(shared.scriptFamilyOf("fr"), "latin");
  assert.equal(shared.scriptFamilyOf("ru"), "cyrillic");
  assert.equal(shared.scriptFamilyOf("uk"), "cyrillic");
  assert.equal(shared.scriptFamilyOf("zh-CN"), "han");
  assert.equal(shared.isBicameralScript(shared.scriptFamilyOf("en")), true);
  assert.equal(shared.isBicameralScript(shared.scriptFamilyOf("ru")), true);
  assert.equal(shared.isBicameralScript(shared.scriptFamilyOf("zh-CN")), false);
  assert.equal(shared.isBicameralScript(shared.scriptFamilyOf("ja")), false);

  const enSrc = [{ text: "Welcome to the engineering deep dive." }];
  const ruSrc = [{ text: "Привет мир и добро пожаловать." }];

  // Cross-script (en -> zh-CN): English output is flagged untranslated
  assert.notEqual(
    transCtx.untranslatedRangeReason(enSrc, 0, 1, "Welcome to the engineering deep dive.", "en", "zh-CN"),
    ""
  );
  // Same-script (en -> fr): genuinely translated French sentence must NOT be rejected
  assert.equal(
    transCtx.untranslatedRangeReason(enSrc, 0, 1, "Bienvenue dans cette plongée technique.", "en", "fr"),
    ""
  );
  // Same-script (en -> fr): verbatim English echo IS rejected
  assert.notEqual(
    transCtx.untranslatedRangeReason(enSrc, 0, 1, "Welcome to the engineering deep dive.", "en", "fr"),
    ""
  );
  // Cyrillic -> Cyrillic (ru -> uk): translated Ukrainian passes
  assert.equal(
    transCtx.untranslatedRangeReason(ruSrc, 0, 1, "Привіт світе та ласкаво просимо.", "ru", "uk"),
    ""
  );

  // Bicameral overrun trims English sentence-opening word (end=1 -> trimmed to 0, cursor=1),
  // while uncased Chinese keeps exact boundaries without trimming (cursor=2).
  const enItems = [
    { id: "0", text: "Hello world.", startMs: 0, endMs: 1200 },
    { id: "1", text: "Welcome", startMs: 1200, endMs: 1800 },
    { id: "2", text: "back today.", startMs: 1800, endMs: 2800 }
  ];
  const enState = shared.createAiJsonlTranslationState(enItems, "zh-CN", "en");
  shared.pushAiJsonlTranslationRecord(enState, { type: "unit", chunks: [[0, 1, "你好世界。"]] });
  assert.equal(enState.error, "");
  assert.equal(enState.cursor, 1);

  const zhItems = [
    { id: "0", text: "你好世界。", startMs: 0, endMs: 1200 },
    { id: "1", text: "欢迎", startMs: 1200, endMs: 1800 },
    { id: "2", text: "回来。", startMs: 1800, endMs: 2800 }
  ];
  const zhState = shared.createAiJsonlTranslationState(zhItems, "en", "zh-CN");
  shared.pushAiJsonlTranslationRecord(zhState, { type: "unit", chunks: [[0, 1, "Hello world."]] });
  assert.equal(zhState.error, "");
  assert.equal(zhState.cursor, 2);
});

// =========================================================================
// Arch #4: Shorts-Aware Player Adapter, MessageChannel Bridge & Watch Host
// =========================================================================

test("inject player-adapter prioritizes #shorts-player on Shorts URLs and #movie_player on Watch URLs", () => {
  const shortsEl = { id: "shorts-player", getPlayerResponse: () => ({ videoDetails: { videoId: "short123456" } }) };
  const watchEl = { id: "movie_player", getPlayerResponse: () => ({ videoDetails: { videoId: "watch123456" } }) };
  const loc = { pathname: "/shorts/short123456" };
  const context = vm.createContext({
    location: loc,
    document: {
      getElementById(id) {
        if (id === "shorts-player") return shortsEl;
        if (id === "movie_player") return watchEl;
        return null;
      },
      querySelector() { return null; }
    },
    window: { addEventListener() {}, removeEventListener() {} }
  });
  loadTsModulesInVm(context, ["inject/player-adapter.ts"]);

  assert.equal(context.isShortsPathname("/shorts/short123456"), true);
  assert.equal(context.orderedPlayerElements()[0], shortsEl);

  loc.pathname = "/watch";
  assert.equal(context.isShortsPathname("/watch"), false);
  assert.equal(context.orderedPlayerElements()[0], watchEl);
});

test("content bridge establishes MessageChannel port and routes post-ack configs over MessagePort", () => {
  const shared = loadShared();
  const postedToWindow = [];
  const port1Sent = [];
  let nonce = 0;
  const mockPort1 = {
    onmessage: null,
    start() {},
    close() { this.closed = true; },
    postMessage(msg) { port1Sent.push(msg); }
  };
  const mockPort2 = { tag: "port2" };
  const context = vm.createContext({
    YTDS_SHARED: shared,
    settings: { ...shared.DEFAULTS, enabled: true },
    nextConfigNonce: () => ++nonce,
    emitDebug: () => {},
    captionButtonDebugState: () => ({}),
    window: {
      postMessage(msg, targetOrigin, transfer) {
        postedToWindow.push({ msg, targetOrigin, transfer });
      }
    },
    location: { origin: "https://www.youtube.com", href: "https://www.youtube.com/watch?v=abc12345678", search: "?v=abc12345678", pathname: "/watch" },
    MessageChannel: function MockMessageChannel() {
      this.port1 = mockPort1;
      this.port2 = mockPort2;
    }
  });
  loadTsModulesInVm(context, ["content/session-state.ts", "content/bridge.ts"]);

  assert.equal(context.establishBridgePort(), true);
  assert.equal(postedToWindow.length, 1);
  assert.equal(postedToWindow[0].msg.type, "bridge-port");
  assert.equal(postedToWindow[0].transfer[0], mockPort2);

  // Before ack, sendConfig falls back to window.postMessage.
  context.sendConfig("boot");
  assert.equal(postedToWindow.length, 2);
  assert.equal(postedToWindow[1].msg.type, "config");

  // Simulate inject ack over port1 -> subsequent sendConfig uses port1 directly!
  mockPort1.onmessage({ data: { source: "ytds-inject", type: "bridge-port-ack" } });
  context.sendConfig("after-ack");
  assert.equal(port1Sent.length, 1);
  assert.equal(port1Sent[0].type, "config");

  context.closeBridgePort();
  assert.equal(mockPort1.closed, true);
});

test("unified watch-host shares one MutationObserver across consumers and disconnects on non-watch pages", () => {
  let observerInstances = 0;
  let disconnectCalls = 0;
  let currentVideoId = "watch123456";
  let needA = true;
  let mountedA = 0;
  let lastObserver = null;

  class MockMutationObserver {
    constructor(cb) {
      this.cb = cb;
      observerInstances++;
      lastObserver = this;
    }
    observe() {}
    disconnect() { disconnectCalls++; }
  }

  const context = vm.createContext({
    YTDS_SHARED: loadShared(),
    MutationObserver: MockMutationObserver,
    document: { documentElement: { tagName: "HTML" } },
    videoIdFromLocation: () => currentVideoId,
    requestAnimationFrame: (fn) => { fn(); return 1; },
    cancelAnimationFrame: () => {}
  });
  loadTsModulesInVm(context, ["content/watch-host.ts"]);

  context.registerWatchHostMount({
    id: "toggle",
    needsMount: () => needA,
    mount: () => { mountedA++; }
  });
  context.registerWatchHostMount({
    id: "sidebar",
    needsMount: () => false,
    mount: () => {}
  });

  // Both consumers share ONE single MutationObserver.
  assert.equal(observerInstances, 1);
  assert.equal(context.watchHostObserverActive(), true);

  // When a mutation fires while needA is false, mount is skipped via fast path.
  needA = false;
  lastObserver.cb();
  assert.equal(mountedA, 0);

  // On non-watch pages (homepage), observer disconnects cleanly.
  currentVideoId = "";
  context.syncWatchHostObserver();
  assert.equal(context.watchHostObserverActive(), false);
  assert.equal(disconnectCalls, 1);
});

// =========================================================================
// Arch #3 & Feature #2: Targeted Re-translation & Matching-Line Refresh
// =========================================================================

test("findEntriesMatchingTerm matches whole ASCII words and CJK substrings accurately", () => {
  const shared = loadShared();
  const context = vm.createContext({ YTDS_SHARED: shared });
  loadTsModulesInVm(context, ["content/session-state.ts", "content/semantic-retranslate.ts"]);

  const entries = [
    { id: "semantic-0", translated: true, firstGroup: 0, lastGroup: 0, startMs: 0, endMs: 2000, source: "The ASR pipeline works.", translation: "ASR 管线工作。" },
    { id: "semantic-1", translated: true, firstGroup: 1, lastGroup: 1, startMs: 2000, endMs: 4000, source: "Laser beams do not match asr.", translation: "激光束。" },
    { id: "semantic-2", translated: true, firstGroup: 2, lastGroup: 2, startMs: 4000, endMs: 6000, source: "Only laser here.", translation: "只有激光。" },
    { id: "semantic-3", translated: true, firstGroup: 3, lastGroup: 3, startMs: 6000, endMs: 8000, source: "这是神经网络模型。", translation: "Neural net." }
  ];

  const asrMatches = context.findEntriesMatchingTerm(entries, "ASR");
  assert.deepEqual(plain(asrMatches.map((e) => e.id)), ["semantic-0", "semantic-1"]);
  const cjkMatches = context.findEntriesMatchingTerm(entries, "神经网络");
  assert.deepEqual(plain(cjkMatches.map((e) => e.id)), ["semantic-3"]);
});

test("retranslateSemanticEntries sends bypassCache translateBatch and updates cache, ledger, overlay, and events", async () => {
  const shared = loadShared();
  const runtimeCalls = [];
  let recordedLedgerUnits = null;
  let overlayRepaints = 0;
  const sessionEvents = [];

  const context = vm.createContext({
    YTDS_SHARED: shared,
    settings: {
      ...shared.DEFAULTS,
      targetLang: "zh-CN",
      aiContextPast: 1,
      aiContextFuture: 1
    },
    extensionContextAlive: () => true,
    sendRuntimeMessage(msg, cb) {
      runtimeCalls.push(structuredClone(msg));
      cb({
        ok: true,
        translations: [
          { id: 1, unitId: "1-1", unitStart: 1, unitEnd: 1, translation: "上下文窗口使用 KV 缓存。" }
        ]
      });
      return true;
    },
    groupKey: (idx) => `g:${idx}`,
    recordAiLedgerUnits: (units) => { recordedLedgerUnits = units; },
    repaintActiveAiTranslation: () => { overlayRepaints++; },
    activeCaptionLang: () => "en",
    Date,
    Math
  });
  loadTsModulesInVm(context, ["content/session-state.ts", "content/semantic-retranslate.ts"]);

  context.onCaptionSessionEvent((evt) => {
    if (evt && evt.kind === "units-committed") sessionEvents.push(evt);
  });
  context.captionSession.cueVideoId = "vidRetrans12";
  context.captionSession.cueSourceLang = "en";
  context.captionSession.channelGlossary = [{ source: "KV Cache", target: "KV 缓存", origin: "manual" }];
  context.captionSession.sentGroups = [
    { startMs: 0, endMs: 2000, text: "Intro line." },
    { startMs: 2000, endMs: 4000, text: "The context window uses KV Cache." },
    { startMs: 4000, endMs: 6000, text: "Closing line." }
  ];
  context.captionSession.transCache.set("g:1", "旧译文。");
  context.captionSession.semanticUnitCache.set("g:1", "1-1");
  context.captionSession.semanticSourceCache.set("g:1", "The context window uses KV Cache.");

  const outcome = await context.retranslateSemanticEntries([
    {
      id: "semantic-1",
      translated: true,
      firstGroup: 1,
      lastGroup: 1,
      startMs: 2000,
      endMs: 4000,
      source: "The context window uses KV Cache.",
      translation: "旧译文。"
    }
  ]);

  assert.equal(outcome.ok, true);
  assert.equal(outcome.updatedUnits, 1);
  assert.equal(runtimeCalls.length, 1);
  assert.equal(runtimeCalls[0].type, "translateBatch");
  assert.equal(runtimeCalls[0].bypassCache, true);
  assert.equal(runtimeCalls[0].contextBefore.length, 1);
  assert.equal(runtimeCalls[0].contextAfter.length, 1);
  assert.equal(runtimeCalls[0].channelGlossary[0].target, "KV 缓存");
  assert.equal(context.captionSession.transCache.get("g:1"), "上下文窗口使用 KV 缓存。");
  assert.ok(Array.isArray(recordedLedgerUnits) && recordedLedgerUnits.length === 1);
  assert.equal(overlayRepaints, 1);
  assert.equal(sessionEvents.length, 1);
});

// =========================================================================
// Popup: Sync Serialization, Provider Switching, Secret-Free Export, Drag & Tabs A11y
// =========================================================================

test("popup writeSyncSerialized executes writes strictly in FIFO order", async () => {
  const shared = loadShared();
  const order = [];
  let call = 0;
  const context = vm.createContext({
    YTDS_SHARED: shared,
    chrome: {
      storage: {
        sync: {
          set(patch) {
            const idx = ++call;
            const delay = idx === 1 ? 25 : 2;
            return new Promise((resolve) => setTimeout(() => {
              order.push(plain(patch));
              resolve();
            }, delay));
          }
        }
      }
    },
    setTimeout,
    clearTimeout
  });
  loadTsModulesInVm(context, ["popup/state.ts"]);

  await Promise.all([
    context.writeSyncSerialized({ targetLang: "ja" }),
    context.writeSyncSerialized({ targetLang: "ko" })
  ]);
  assert.deepEqual(order, [{ targetLang: "ja" }, { targetLang: "ko" }]);
});

test("profile-menu drag captures pointer on menu container and persists order on lostpointercapture", async () => {
  const shared = loadShared();
  const menuListeners = new Map();
  let capturedOnMenu = 0;
  let capturedOnItem = 0;
  let persisted = 0;

  const makeOption = (id) => ({
    dataset: { profileId: id },
    classList: { add() {}, remove() {} },
    closest(sel) { return sel === ".ai-profile-option" ? this : null; },
    setPointerCapture() { capturedOnItem++; }
  });
  const opt1 = makeOption("p1");
  const opt2 = makeOption("p2");

  const menu = {
    children: [opt1, opt2],
    hidden: false,
    contains(node) { return node === opt1 || node === opt2; },
    appendChild(node) {
      this.children = this.children.filter((c) => c !== node);
      this.children.push(node);
    },
    setPointerCapture() { capturedOnMenu++; },
    addEventListener(type, fn) { menuListeners.set(type, fn); },
    querySelectorAll() { return this.children; },
    replaceChildren(...nodes) { this.children = nodes; }
  };
  const select = { contains: () => true, addEventListener() {} };
  const trigger = { addEventListener() {}, setAttribute() {}, focus() {} };

  const context = vm.createContext({
    YTDS_SHARED: shared,
    $: (id) => ({ aiProfileSelect: select, aiProfileSelectButton: trigger, aiProfileMenu: menu }[id] || null),
    t: (_k, fb) => fb,
    document: {
      addEventListener() {},
      elementFromPoint: () => opt2
    },
    window: { addEventListener() {} },
    persistAiConfigProfileStore: async () => { persisted++; },
    reorderAiConfigProfiles(fromId, toId) {
      const arr = context.popupState.aiConfigProfileStore.profiles;
      const from = arr.findIndex((p) => p.id === fromId);
      const to = arr.findIndex((p) => p.id === toId);
      if (from < 0 || to < 0 || from === to) return false;
      const [moved] = arr.splice(from, 1);
      arr.splice(to, 0, moved);
      return true;
    },
    setTimeout: (fn) => { fn(); return 1; },
    clearTimeout: () => {},
    Math
  });
  loadTsModulesInVm(context, ["popup/state.ts", "popup/profile-menu.ts"]);
  context.popupState.aiConfigProfileStore = {
    activeId: "p1",
    profiles: [{ id: "p1", name: "One" }, { id: "p2", name: "Two" }]
  };
  context.wireAiConfigProfileManager();

  // Start drag on opt1 -> pointer capture happens on stable `menu`, not `opt1`.
  menuListeners.get("pointerdown")({ target: opt1, button: 0, pointerId: 7, clientX: 10, clientY: 10 });
  assert.equal(capturedOnMenu, 1);
  assert.equal(capturedOnItem, 0);

  // Move over opt2 -> reorders profiles.
  menuListeners.get("pointermove")({ pointerId: 7, clientX: 10, clientY: 40, preventDefault() {} });
  assert.deepEqual(plain(context.popupState.aiConfigProfileStore.profiles.map((p) => p.id)), ["p2", "p1"]);

  // Simulate lostpointercapture (e.g. DOM reorder / focus blur) -> MUST persist instead of silently discarding!
  menuListeners.get("lostpointercapture")({});
  assert.equal(persisted, 1);
});

test("popup glossary scope tabs support ArrowRight/ArrowLeft WAI-ARIA keyboard navigation", () => {
  const shared = loadShared();
  const makeTab = (scope) => ({
    dataset: { glossaryScope: scope },
    tabIndex: scope === "channels" ? 0 : -1,
    selected: scope === "channels",
    focused: false,
    textContent: "",
    classList: { toggle() {} },
    setAttribute(name, val) { if (name === "aria-selected") this.selected = val === "true"; },
    addEventListener() {},
    focus() { this.focused = true; doc.activeElement = this; }
  });
  const tabChannels = makeTab("channels");
  const tabTopics = makeTab("topics");
  let tablistKeydown = null;
  const tablist = {
    querySelectorAll: () => [tabChannels, tabTopics],
    addEventListener(type, fn) { if (type === "keydown") tablistKeydown = fn; }
  };
  const doc = {
    activeElement: tabChannels,
    querySelectorAll: (sel) => (sel === "#glossaryScopeTabs .tab" ? [tabChannels, tabTopics] : []),
    createDocumentFragment: () => ({ appendChild() {} })
  };
  const els = {
    glossaryScopeTabs: tablist,
    glossaryTree: { hidden: false, replaceChildren() {}, addEventListener() {}, contains: () => false },
    glossaryEmpty: { hidden: true, textContent: "" }
  };
  const context = vm.createContext({
    YTDS_SHARED: shared,
    $: (id) => els[id] || null,
    t: (_k, fb) => fb,
    document: doc,
    chrome: { storage: { local: { async get(d) { return d; }, async set() {} } } },
    setTimeout,
    clearTimeout
  });
  loadTsModulesInVm(context, ["popup/channel-glossary.ts"]);
  context.wireChannelGlossaryControls();

  let prevented = false;
  tablistKeydown({ key: "ArrowRight", preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(tabTopics.selected, true);
  assert.equal(tabTopics.tabIndex, 0);
  assert.equal(tabChannels.tabIndex, -1);
  assert.equal(tabTopics.focused, true);

  tablistKeydown({ key: "ArrowLeft", preventDefault() {} });
  assert.equal(tabChannels.selected, true);
  assert.equal(tabChannels.tabIndex, 0);
  assert.equal(tabChannels.focused, true);
});
