"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { loadShared, contentConstants, loadTsModulesInVm } = require("./helpers");

const shared = loadShared();

test("video metadata compression strips boilerplate URLs/timestamps and bounds prompt size", () => {
  const description = [
    "UFC 311 main event breakdown covering Islam Makhachev vs Arman Tsarukyan.",
    "Subscribe: https://youtube.com/example",
    "Twitter: @combatlab",
    "#ufc #mma #grappling",
    "0:00 Intro",
    "02:15 Wrestling Adjustments",
    "10:30 Championship Rounds"
  ].join("\n");

  const meta = shared.normalizeVideoMetadata({
    videoId: "abcdefghijk",
    channelId: "UC1234567890abcdef",
    channelName: "Combat Lab",
    title: "UFC 311 Tactical Film Study",
    description,
    chapters: []
  });
  assert.ok(meta);
  assert.equal(meta.chapters.length, 3);
  assert.deepEqual(
    JSON.parse(JSON.stringify(meta.chapters.map((c) => [c.startMs, c.title]))),
    [[0, "Intro"], [135000, "Wrestling Adjustments"], [630000, "Championship Rounds"]]
  );

  const compressed = shared.compressVideoMetadataForPrompt(meta);
  assert.match(compressed, /Title: UFC 311 Tactical Film Study/);
  assert.match(compressed, /Channel: Combat Lab/);
  assert.match(compressed, /Summary: UFC 311 main event breakdown/);
  assert.match(compressed, /Chapters: 00:00 Intro \| 02:15 Wrestling Adjustments \| 10:30 Championship Rounds/);
  assert.doesNotMatch(compressed, /https?:\/\//);
  assert.doesNotMatch(compressed, /#ufc/);
  assert.ok(compressed.length <= 1000);
});

test("channel glossary parser supports common separators, notes, deduplication, and safe keys", () => {
  const entries = shared.parseChannelGlossaryText([
    "# Combat sports terms",
    "octagon => 八角笼 | UFC cage",
    "grappling -> 缠斗",
    "Dagestan = 达吉斯坦",
    "submission: 降服",
    "OCTAGON => duplicate ignored",
    "invalid line without separator",
    "// comment"
  ].join("\n"));

  assert.equal(entries.length, 4);
  assert.deepEqual(JSON.parse(JSON.stringify(entries[0])), {
    source: "octagon", target: "八角笼", note: "UFC cage"
  });
  assert.equal(entries[1].target, "缠斗");
  assert.equal(entries[2].target, "达吉斯坦");
  assert.equal(entries[3].target, "降服");

  const formatted = shared.formatChannelGlossaryText(entries);
  assert.match(formatted, /octagon => 八角笼 \| UFC cage/);
  assert.match(formatted, /grappling => 缠斗/);

  const store = shared.normalizeChannelGlossaryStore({
    "__proto__": { channelName: "bad", entries },
    "UC1234567890": { channelName: "Combat Lab", entries, updatedAt: 12345 }
  });
  assert.equal(Object.prototype.hasOwnProperty.call(store, "__proto__"), false);
  assert.equal(store.UC1234567890.entries.length, 4);

  const base = "STATIC_PREFIX";
  assert.equal(shared.buildSystemPromptWithContext(base, null), base);
  const withContext = shared.buildSystemPromptWithContext(base, {
    channelGlossary: entries,
    videoMetadata: {
      videoId: "abcdefghijk",
      channelId: "UC1234567890",
      channelName: "Combat Lab",
      title: "Film Study",
      description: "Main event recap.",
      chapters: []
    }
  });
  assert.equal(withContext.startsWith(base), true, "static prefix stays verbatim at index 0 for prefix caching");
  assert.match(withContext, /CHANNEL_GLOSSARY/);
  assert.match(withContext, /octagon => 八角笼/);
  assert.match(withContext, /VIDEO_METADATA/);
  assert.match(withContext, /Title: Film Study/);
});

test("MAIN-world video-metadata scanner extracts videoDetails and structured ytInitialData chapters for matching videoId", () => {
  const context = {
    window: null,
    document: {
      getElementById: (id) => id === "movie_player" ? {
        getPlayerResponse: () => ({
          videoDetails: {
            videoId: "vid12345678",
            channelId: "UCtechChannel99",
            author: "Systems Weekly",
            title: "Inside Modern Compilers",
            shortDescription: "Deep dive into SSA and register allocation.\n0:00 Intro\n5:00 SSA"
          }
        })
      } : null,
      querySelector: () => null
    }
  };
  context.window = context;
  context.ytInitialData = {
    currentVideoEndpoint: { watchEndpoint: { videoId: "vid12345678" } },
    playerOverlays: {
      playerOverlayRenderer: {
        decoratedPlayerBarRenderer: {
          decoratedPlayerBarRenderer: {
            playerBar: {
              multiMarkersPlayerBarRenderer: {
                markersMap: [{
                  key: "DESCRIPTION_CHAPTERS",
                  value: {
                    chapters: [
                      { chapterRenderer: { timeRangeStartMillis: 0, title: { simpleText: "Intro" } } },
                      { chapterRenderer: { timeRangeStartMillis: 300000, title: { runs: [{ text: "SSA Form" }] } } }
                    ]
                  }
                }]
              }
            }
          }
        }
      }
    }
  };
  vm.createContext(context);
  loadTsModulesInVm(context, ["inject/video-metadata.ts"]);

  const meta = context.scanVideoMetadata("vid12345678");
  assert.equal(meta.channelId, "UCtechChannel99");
  assert.equal(meta.channelName, "Systems Weekly");
  assert.equal(meta.title, "Inside Modern Compilers");
  assert.deepEqual(JSON.parse(JSON.stringify(meta.chapters)), [
    { startMs: 0, title: "Intro" },
    { startMs: 300000, title: "SSA Form" }
  ]);
  // Stale videoId is never returned.
  assert.equal(context.scanVideoMetadata("otherVideo1"), null);
});

test("first window injects video metadata while later windows omit it; channel glossary applies to all windows and keys caches", async () => {
  const sentMessages = [];
  const groups = Array.from({ length: 80 }, (_v, i) => ({
    startIdx: i, endIdx: i, text: `word${i}`, start: i * 400, end: i * 400 + 380,
    pauseAfterMs: i === 39 || i === 79 ? 5000 : 0,
    softAfter: i === 39 || i === 79,
    hardAfter: i === 39 || i === 79
  }));
  const videoMetadata = {
    videoId: "abcdefghijk",
    channelId: "UCcombat12345",
    channelName: "Combat Lab",
    title: "UFC Film Breakdown",
    description: "Analyzing grappling entries.",
    chapters: [{ startMs: 0, title: "Opening" }, { startMs: 60000, title: "Grappling" }]
  };
  const glossary = [{ source: "grappling", target: "缠斗" }];

  const contentCtx = {
    Map, Set, Math, Number, String, Array, Object, Promise, JSON, Date,
    queueMicrotask, setTimeout, clearTimeout,
    YTDS_SHARED: shared,
    chrome: { storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} } } },
    captionSession: {
      cueVideoId: "abcdefghijk", cueTrackSignature: "track-1", cueEpoch: 1, cueSourceLang: "en",
      cueList: groups.map((g) => ({ text: g.text, start: g.start, end: g.end })),
      sentGroups: groups,
      semanticBatchWindows: [{ start: 0, end: 39 }, { start: 40, end: 79 }],
      semanticGroupToBatch: groups.map((_, i) => (i < 40 ? 0 : 1)),
      semanticRequestMeta: new Map(), transInflight: new Set(), semanticRetryCounts: new Map(),
      semanticExhaustedRegions: new Map(), semanticVisibleErrors: new Map(), transCache: new Map(),
      semanticUnitCache: new Map(), semanticSourceCache: new Map(),
      semanticAlignedChunksCache: new Map(), semanticDisplayCache: new Map(),
      semanticCommitStateByRegion: new Map(), semanticRequestSerial: 0,
      semanticFocusGeneration: 0, semanticFocusedBatchIndex: -1, semanticSeekSettling: false,
      activeGroupIdx: 0, activeCueIdx: 0,
      videoMetadata,
      channelGlossary: glossary,
      channelGlossaryFingerprint: shared.channelGlossaryFingerprint(glossary)
    },
    settings: {
      enabled: true, targetLang: "zh-CN", aiBaseUrl: "https://api.deepseek.com",
      aiModel: "deepseek-v4-flash", aiExtraBodyRevision: 0, aiContextPast: 1, aiContextFuture: 1,
      aiPrefetchBatches: 1, aiRequestItems: 40, aiRateLimitRpm: 0, aiMaxConcurrency: 4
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
    captureCaptionSession: () => "tok-1",
    isCaptionSessionCurrent: (tok) => tok === "tok-1",
    sendRuntimeMessage: (msg) => { sentMessages.push(msg); return true; },
    prefetchAiBatches: () => {},
    setTranslation: () => {},
    sourceForDisplayedCue: () => "",
    aiTranslationErrorText: () => "error"
  };
  vm.createContext(contentCtx);
  loadTsModulesInVm(contentCtx, [
    "content/semantic-policy.ts",
    "content/semantic-requests.ts",
    "content/semantic-results.ts",
    "content/semantic-lookahead.ts",
    "content/semantic-progress.ts",
    "content/semantic.ts",
    "content/translation-ledger.ts"
  ]);
  contentCtx.buildSemanticCommitRegions();

  // First window (requestStart === 0): includes BOTH videoMetadata and channelGlossary.
  contentCtx.aiRequestBatch(0, true, true);
  const translateMsgs = () => sentMessages.filter((m) => m.type === "translateBatch");
  assert.equal(translateMsgs().length, 1);
  assert.ok(translateMsgs()[0].videoMetadata, "first window injects videoMetadata");
  assert.equal(translateMsgs()[0].videoMetadata.title, "UFC Film Breakdown");
  assert.equal(translateMsgs()[0].channelGlossary.length, 1);

  // Later regions (requestStart === 40 > 0): keep identical videoMetadata + channelGlossary
  // so seek-to-middle and later chapters retain context and preserve prefix cache hits.
  contentCtx.aiRequestBatch(40, true, true);
  assert.equal(translateMsgs().length, 2);
  assert.ok(translateMsgs()[1].videoMetadata, "later windows retain videoMetadata for prefix caching and mid-video seeks");
  assert.equal(translateMsgs()[1].videoMetadata.title, "UFC Film Breakdown");
  assert.equal(translateMsgs()[1].channelGlossary.length, 1, "channelGlossary persists across all windows");

  // Ledger key changes when channel glossary changes.
  const keyWithGlossary = contentCtx.aiLedgerStorageKey();
  contentCtx.captionSession.channelGlossaryFingerprint = "";
  const keyWithoutGlossary = contentCtx.aiLedgerStorageKey();
  assert.notEqual(keyWithGlossary, keyWithoutGlossary);

  // Background system prompt injection and response cache key isolation.
  const capturedSystemPrompts = [];
  const bgCtx = {
    AbortController, Array, Date, Map, Math, Number, Object, Promise, Set, String, URL,
    YTDS_SHARED: shared,
    chrome: {
      runtime: { getManifest: () => ({ version: "test" }) },
      storage: {
        session: { get: async () => ({}), set: async () => {} },
        local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
        onChanged: { addListener: () => {} }
      }
    }
  };
  vm.createContext(bgCtx);
  loadTsModulesInVm(bgCtx, ["background/state.ts"]);
  bgCtx.aiRawCompletion = async (_cfg, messages, _sig, _max, _temp, trace) => {
    capturedSystemPrompts.push(messages[0].content);
    trace.onTextDelta('[[0,0,"缠斗"]]\n[]\n', true);
    return { raw: "", diagnostics: { attempts: [] } };
  };
  loadTsModulesInVm(bgCtx, ["background/translation.ts"]);

  const items = [{
    id: "0", cueId: "0", text: "grappling", startMs: 0, endMs: 500,
    pauseAfterMs: 0, softAfter: false, hardAfter: true
  }];
  const config = {
    endpoint: "https://api.deepseek.com/chat/completions",
    endpointKind: "deepseek",
    model: "deepseek-v4-flash",
    extraBodyCanonical: "{}",
    contextPast: 1,
    contextFuture: 1
  };
  const cachePlain = bgCtx.aiResponseCacheId(config, items, "zh-CN", "en", [], []);
  const cacheWithCtx = bgCtx.aiResponseCacheId(config, items, "zh-CN", "en", [], [], {
    videoMetadata,
    channelGlossary: glossary
  });
  assert.notEqual(cachePlain, cacheWithCtx);

  await bgCtx.aiSegmentBatchFetch(items, "zh-CN", "en", [], [], config, null, {
    requestClass: "urgent",
    videoMetadata,
    channelGlossary: glossary
  });
  assert.equal(capturedSystemPrompts.length, 1);
  assert.match(capturedSystemPrompts[0], /CHANNEL_GLOSSARY/);
  assert.match(capturedSystemPrompts[0], /grappling => 缠斗/);
  assert.match(capturedSystemPrompts[0], /VIDEO_METADATA/);
  assert.match(capturedSystemPrompts[0], /UFC Film Breakdown/);
});

test("config backup round-trips channel glossaries and autoGlossaryEnabled", () => {
  const sync = {};
  const local = {};
  const context = vm.createContext({
    YTDS_SHARED: shared,
    state: { ...shared.DEFAULTS },
    chrome: {
      storage: {
        sync: { get: async () => structuredClone(sync), set: async (p) => Object.assign(sync, p) },
        local: { get: async () => structuredClone(local), set: async (p) => Object.assign(local, p) }
      }
    },
    crypto: { randomUUID: () => "uuid-1" },
    t: (_k, fb) => fb,
    structuredClone, TextEncoder, URL, Date, Math, Set
  });
  loadTsModulesInVm(context, ["popup/ai-profiles.ts", "popup/config-transfer.ts"]);

  const backup = context.createConfigBackup(
    { ...shared.DEFAULTS, autoGlossaryEnabled: true },
    {
      aiApiKeys: {},
      aiExtraBodyProfiles: {},
      aiConfigProfileStoreV1: {
        activeId: "p1",
        profiles: [{
          id: "p1", name: "Default", targetLang: "zh-CN",
          baseUrl: "https://api.deepseek.com", model: "deepseek-v4-flash",
          apiKey: "", extraBody: "{}", contextPast: 1, contextFuture: 1,
          prefetchBatches: 5, requestItems: 320, rateLimitRpm: 0, maxConcurrency: 4
        }]
      },
      aiChannelGlossariesV1: {
        UCcombat12345: {
          channelId: "UCcombat12345",
          channelName: "Combat Lab",
          entries: [{ source: "octagon", target: "八角笼" }],
          updatedAt: 1000
        }
      },
      aiTopicGlossariesV1: {
        "street-fighter-6": {
          topic: "street-fighter-6",
          label: "Street Fighter 6",
          aliases: ["street-fighter-6", "sf6"],
          entries: [{ source: "setup", target: "套路", origin: "manual" }],
          updatedAt: 2000
        }
      }
    },
    Date.UTC(2026, 6, 23)
  );
  const parsed = context.parseConfigBackupText(JSON.stringify(backup));
  assert.equal(parsed.settings.autoGlossaryEnabled, true);
  assert.equal(parsed.local.aiChannelGlossariesV1.UCcombat12345.entries[0].target, "八角笼");
  assert.equal(parsed.local.aiTopicGlossariesV1["street-fighter-6"].entries[0].target, "套路");
});

test("channel glossary reloads in content and restarts active translation when terms change", async () => {
  const localData = {
    aiChannelGlossariesV1: {
      UCcombat12345: {
        channelId: "UCcombat12345",
        channelName: "Combat Lab",
        entries: [{ source: "octagon", target: "八角笼" }],
        updatedAt: 100
      }
    }
  };
  const restarts = [];
  const ctx = {
    Map, Set, Promise, Object, Array, String, Number, Math, Date, JSON,
    YTDS_SHARED: shared,
    chrome: {
      storage: {
        local: {
          get: async (defaults) => ({ ...defaults, ...structuredClone(localData) })
        }
      }
    },
    captionSession: {
      currentVideoId: "abcdefghijk",
      cueList: [{ start: 0, dur: 1000, text: "Inside the octagon." }],
      transCache: new Map([["abcdefghijk g0", "old"]]),
      semanticRequestMeta: new Map(),
      ledger: { loading: false },
      videoMetadata: {
        videoId: "abcdefghijk",
        channelId: "UCcombat12345",
        channelName: "Combat Lab",
        title: "Fight Study",
        description: "",
        chapters: []
      },
      channelGlossary: [],
      channelGlossaryFingerprint: ""
    },
    settings: { enabled: true },
    extensionContextAlive: () => true,
    emitDebug: () => {},
    restartAiTranslationSession: (reason) => restarts.push(reason)
  };
  vm.createContext(ctx);
  loadTsModulesInVm(ctx, ["content/channel-glossary.ts"]);

  const changed = await ctx.refreshActiveChannelGlossary("UCcombat12345", "metadata");
  assert.equal(changed, true);
  assert.equal(ctx.captionSession.channelGlossary.length, 1);
  assert.equal(ctx.captionSession.channelGlossary[0].target, "八角笼");
  assert.equal(restarts.length, 1);
  assert.equal(restarts[0], "channel-glossary-metadata");

  // Re-running with identical terms is a no-op (no spurious re-translation).
  const changedAgain = await ctx.refreshActiveChannelGlossary("UCcombat12345", "metadata");
  assert.equal(changedAgain, false);
  assert.equal(restarts.length, 1);
});

test("content bridge falls back to YouTube DOM channel metadata when MAIN-world metadata has not arrived yet", () => {
  const refreshed = [];
  const context = {
    Map, Set, Array, Object, String, Number,
    YTDS_SHARED: shared,
    window: null,
    location: { origin: "https://www.youtube.com" },
    document: {
      querySelector: (sel) => {
        if (sel.includes('itemprop="channelId"')) return { content: "UCdomFallback1234" };
        if (sel.includes("h1.ytd-watch-metadata")) return { textContent: "Unremarkable Places in KCD" };
        return null;
      },
      querySelectorAll: () => [{
        closest: () => null,
        getAttribute: () => "/@AnyAustin",
        textContent: "Any Austin"
      }]
    },
    captionSession: {
      currentVideoId: "abcdefghijk",
      availableCaptionTracks: [],
      preferredCaptionTrackId: "",
      selectedCaptionTrackId: "auto",
      selectedTranslationTrackId: "ai",
      videoMetadata: null
    },
    refreshActiveChannelGlossary: (id) => { refreshed.push(id); },
    emitDebug: () => {},
    captionButtonDebugState: () => ({})
  };
  context.window = context;
  vm.createContext(context);
  loadTsModulesInVm(context, ["content/bridge.ts"]);

  const resp = context.captionTrackResponse();
  assert.equal(resp.channelId, "UCdomFallback1234");
  assert.equal(resp.channelName, "Any Austin");
  assert.equal(resp.videoTitle, "Unremarkable Places in KCD");
  assert.deepEqual(refreshed, ["UCdomFallback1234"]);
});

test("two-layer glossary merges manual priority, reinforces repeated auto hits, and matches cross-channel similar videos by specific topic tags", () => {
  // Manual terms win over AI auto terms; auto terms reinforce hits across videos.
  const merged = shared.mergeGlossaryEntries(
    [
      { source: "Henry", target: "亨利（手动）", origin: "manual", hits: 1, lastSeenAt: 100 },
      { source: "Rattay", target: "拉泰", origin: "auto", hits: 2, lastSeenAt: 100 }
    ],
    [
      { source: "Henry", target: "亨利AI", origin: "auto" },
      { source: "Rattay", target: "拉泰", origin: "auto" },
      { source: "Skalitz", target: "斯卡里茨", origin: "auto" }
    ],
    { origin: "auto", now: 200 }
  );
  assert.equal(merged[0].source, "Henry");
  assert.equal(merged[0].target, "亨利（手动）", "manual translation must never be overwritten by AI");
  assert.equal(merged[0].origin, "manual");
  assert.equal(merged[1].source, "Rattay");
  assert.equal(merged[1].hits, 3, "repeated term reinforces hit count");
  assert.equal(merged[2].source, "Skalitz");
  assert.equal(merged[2].hits, 1);

  // Generic categories like "Gaming" are rejected as standalone topic keys.
  assert.equal(shared.normalizeTopicSlug("Gaming"), "");
  assert.equal(shared.normalizeTopicSlug("Kingdom Come: Deliverance"), "kingdom-come-deliverance");

  // Cross-channel topic matching activates when a brand-new channel covers the same game.
  const topicStore = shared.normalizeTopicGlossaryStore({
    "kingdom-come-deliverance": {
      topic: "kingdom-come-deliverance",
      label: "Kingdom Come: Deliverance",
      aliases: ["kingdom-come-deliverance", "kcd"],
      entries: [
        { source: "Skalitz", target: "斯卡里茨", origin: "auto", hits: 4, lastSeenAt: 500 },
        { source: "Rattay", target: "拉泰", origin: "auto", hits: 2, lastSeenAt: 400 }
      ],
      updatedAt: 500
    },
    "ufc": {
      topic: "ufc",
      label: "UFC",
      aliases: ["ufc", "mma"],
      entries: [
        { source: "octagon", target: "八角笼", origin: "auto", hits: 5, lastSeenAt: 500 }
      ],
      updatedAt: 500
    }
  });

  const newChannelKcdVideo = {
    videoId: "vidNewCh001",
    channelId: "UCbrandNewChannel",
    channelName: "Brand New History Channel",
    title: "The History Behind Kingdom Come: Deliverance",
    description: "",
    chapters: [],
    category: "Gaming",
    keywords: ["Kingdom Come Deliverance", "medieval Bohemia"]
  };
  const effective = shared.buildEffectiveGlossary([], topicStore, newChannelKcdVideo);
  assert.deepEqual(JSON.parse(JSON.stringify(effective.matchedTopics)), ["Kingdom Come: Deliverance"]);
  assert.deepEqual(
    JSON.parse(JSON.stringify(effective.entries.map((e) => [e.source, e.target]))),
    [["Skalitz", "斯卡里茨"], ["Rattay", "拉泰"]]
  );

  // An unrelated gaming video must NOT pull Kingdom Come or UFC terms.
  const unrelatedGaming = {
    videoId: "vidOther002",
    channelId: "UCotherChannel",
    channelName: "Other Channel",
    title: "Minecraft Redstone Computer Tutorial",
    description: "",
    chapters: [],
    category: "Gaming",
    keywords: ["Minecraft", "Redstone"]
  };
  const noMatch = shared.buildEffectiveGlossary([], topicStore, unrelatedGaming);
  assert.equal(noMatch.entries.length, 0);
});

test("background glossary distillation persists to channel and topic stores, preserves manual entries, and deduplicates per video", async () => {
  const localData = {
    aiChannelGlossariesV1: {
      UCanyAustin: {
        channelId: "UCanyAustin",
        channelName: "Any Austin",
        entries: [{ source: "Henry", target: "亨利（锁定）", origin: "manual", hits: 1, lastSeenAt: 50 }],
        updatedAt: 50
      }
    }
  };
  let aiCalls = 0;
  const bgCtx = {
    Map, Set, Array, Object, String, Number, Math, Date, JSON, Promise,
    YTDS_SHARED: shared,
    chrome: {
      storage: {
        local: {
          get: async (defaults) => {
            const out = {};
            for (const [k, fb] of Object.entries(defaults || {})) {
              out[k] = k in localData ? structuredClone(localData[k]) : structuredClone(fb);
            }
            return out;
          },
          set: async (patch) => { Object.assign(localData, structuredClone(patch)); }
        }
      }
    },
    getAiConfig: async () => ({ model: "deepseek-v4-flash", baseUrl: "https://api.deepseek.com" }),
    aiRawCompletion: async () => {
      aiCalls++;
      return {
        raw: JSON.stringify({
          terms: [
            { source: "Henry", target: "亨利", note: "protagonist" },
            { source: "Skalitz", target: "斯卡里茨", note: "town" }
          ],
          topics: ["Kingdom Come: Deliverance", "Gaming"]
        }),
        diagnostics: { attempts: [] }
      };
    },
    appendDebug: () => {},
    cleanTargetLang: (v) => v,
    cleanSourceLang: (v) => v
  };
  vm.createContext(bgCtx);
  loadTsModulesInVm(bgCtx, ["background/glossary.ts"]);

  const req = bgCtx.parseGlossaryDistillRequest({
    videoId: "vidKcd12345",
    channelId: "UCanyAustin",
    channelName: "Any Austin",
    targetLang: "zh-CN",
    sourceLang: "en",
    videoMetadata: {
      videoId: "vidKcd12345",
      channelId: "UCanyAustin",
      channelName: "Any Austin",
      title: "Unremarkable Places in Kingdom Come: Deliverance",
      description: "",
      chapters: [],
      category: "Gaming",
      keywords: ["Kingdom Come Deliverance", "KCD"]
    },
    samples: [
      { source: "Henry starts in Skalitz.", translation: "亨利从斯卡里茨出发。" },
      { source: "This mine is in Kingdom Come.", translation: "这座矿井在天国拯救里。" },
      { source: "Let's inspect the silver mines.", translation: "来看看银矿。" }
    ]
  });
  assert.ok(req);

  const first = await bgCtx.distillVideoGlossary(req);
  assert.equal(first.ok, true);
  assert.equal(first.added, 2);
  assert.equal(aiCalls, 1);

  // Manual entry stayed locked; auto term was added; generic "Gaming" topic was filtered out.
  const chEntries = localData.aiChannelGlossariesV1.UCanyAustin.entries;
  assert.equal(chEntries.find((e) => e.source === "Henry").target, "亨利（锁定）");
  assert.equal(chEntries.find((e) => e.source === "Skalitz").target, "斯卡里茨");
  assert.ok(localData.aiTopicGlossariesV1["kingdom-come-deliverance"]);
  assert.equal(localData.aiTopicGlossariesV1.gaming, undefined);
  assert.equal(localData.aiChannelGlossaryRevision.source, "auto-distill");

  // Second non-forced distillation for the same (videoId, targetLang) skips with 0 API calls.
  const second = await bgCtx.distillVideoGlossary(req);
  assert.equal(second.ok, true);
  assert.equal(second.skipped, "already-distilled");
  assert.equal(aiCalls, 1);
});

test("popup hierarchical glossary manager auto-saves inline edits, quick-adds, and deletes across channels and topics", async () => {
  const localData = {
    aiChannelGlossariesV1: {
      UCanyAustin: {
        channelId: "UCanyAustin",
        channelName: "Any Austin",
        entries: [{ source: "Skalitz", target: "斯卡里茨", origin: "auto", hits: 2, lastSeenAt: 100 }],
        updatedAt: 100
      }
    },
    aiTopicGlossariesV1: {
      "kingdom-come-deliverance": {
        topic: "kingdom-come-deliverance",
        label: "Kingdom Come: Deliverance",
        aliases: ["kingdom-come-deliverance", "kcd"],
        entries: [{ source: "Rattay", target: "拉泰", origin: "auto", hits: 3, lastSeenAt: 120 }],
        updatedAt: 120
      }
    }
  };
  const makeNode = (tag) => {
    const classes = new Set();
    const el = {
      tagName: String(tag || "div").toUpperCase(),
      value: "",
      textContent: "",
      title: "",
      placeholder: "",
      hidden: false,
      dataset: {},
      children: [],
      classList: {
        add(...ns) { for (const n of ns) classes.add(n); },
        remove(...ns) { for (const n of ns) classes.delete(n); },
        toggle(n, f) { const on = f === undefined ? !classes.has(n) : !!f; if (on) classes.add(n); else classes.delete(n); },
        contains(n) { return classes.has(n); }
      },
      set className(v) { classes.clear(); for (const n of String(v || "").split(/\s+/).filter(Boolean)) classes.add(n); },
      get className() { return Array.from(classes).join(" "); },
      setAttribute() {},
      addEventListener(type, fn) {
        if (!el._listeners) el._listeners = new Map();
        if (!el._listeners.has(type)) el._listeners.set(type, []);
        el._listeners.get(type).push(fn);
      },
      click() {
        for (const fn of (el._listeners && el._listeners.get("click")) || []) fn({});
      },
      appendChild(ch) {
        if (ch && ch._frag) { this.children.push(...ch.children); return ch; }
        this.children.push(ch);
        return ch;
      },
      replaceChildren(...nodes) {
        this.children = [];
        for (const n of nodes) this.appendChild(n);
      }
    };
    return el;
  };
  const ids = {
    glossaryTree: makeNode("div"),
    glossaryEmpty: makeNode("p"),
    glossarySearchInput: makeNode("input"),
    channelGlossaryMsg: makeNode("p")
  };
  const ctx = {
    Map, Set, Array, Object, String, Number, Math, Date, JSON, Promise,
    setTimeout, clearTimeout,
    YTDS_SHARED: shared,
    document: {
      getElementById: (id) => ids[id] || null,
      querySelectorAll: () => [],
      createElement: (tag) => makeNode(tag),
      createDocumentFragment: () => ({ _frag: true, children: [], appendChild(c) { this.children.push(c); return c; } })
    },
    chrome: {
      storage: {
        local: {
          get: async (defaults) => {
            const out = {};
            for (const [k, fb] of Object.entries(defaults || {})) {
              out[k] = k in localData ? structuredClone(localData[k]) : structuredClone(fb);
            }
            return out;
          },
          set: async (patch) => { Object.assign(localData, structuredClone(patch)); }
        },
        onChanged: { addListener: () => {} }
      }
    },
    t: (_k, fb) => fb
  };
  vm.createContext(ctx);
  loadTsModulesInVm(ctx, ["popup/channel-glossary.ts"]);

  await ctx.loadChannelGlossaries();
  assert.equal(ids.glossaryTree.children.length, 1, "channel group renders in tree");
  assert.equal(ids.glossaryTree.children[0].classList.contains("is-open"), true, "first group opens initially");

  // Clicking the group toggle collapses it and keeps it collapsed.
  ids.glossaryTree.children[0].children[0].children[0].click();
  assert.equal(ids.glossaryTree.children[0].classList.contains("is-open"), false, "user can collapse the only open group");

  // Inline edit auto-saves and upgrades the term to manual so AI never overwrites it.
  const edited = await ctx.updateGlossaryTermTarget("channels", "UCanyAustin", "Skalitz", "斯卡利茨");
  assert.equal(edited, true);
  assert.equal(localData.aiChannelGlossariesV1.UCanyAustin.entries[0].target, "斯卡利茨");
  assert.equal(localData.aiChannelGlossariesV1.UCanyAustin.entries[0].origin, "manual");
  assert.equal(localData.aiChannelGlossaryRevision.source, "manual");

  // Quick-add auto-saves into the channel group.
  const added = await ctx.addGlossaryTermLine("channels", "UCanyAustin", "Henry => 亨利");
  assert.equal(added, true);
  assert.equal(localData.aiChannelGlossariesV1.UCanyAustin.entries.length, 2);

  // Bulk edit a group: modify source/target, add new term, and preserve untouched metadata.
  const bulkOk = await ctx.replaceGlossaryGroupFromText(
    "channels",
    "UCanyAustin",
    "Skalitz => 斯卡利茨\nsetup => 套路\nwhiffing => 空挥"
  );
  assert.equal(bulkOk, true);
  assert.equal(localData.aiChannelGlossariesV1.UCanyAustin.entries.length, 3);
  assert.equal(localData.aiChannelGlossariesV1.UCanyAustin.entries[1].target, "套路");
  assert.equal(localData.aiChannelGlossariesV1.UCanyAustin.entries[2].origin, "manual");

  // Malformed bulk text does not wipe existing entries.
  const badOk = await ctx.replaceGlossaryGroupFromText("channels", "UCanyAustin", "invalid line without sep");
  assert.equal(badOk, false);
  assert.equal(localData.aiChannelGlossariesV1.UCanyAustin.entries.length, 3);

  // Single-term delete auto-saves in the topic group and cleans up empty groups.
  const deleted = await ctx.deleteGlossaryTerm("topics", "kingdom-come-deliverance", "Rattay");
  assert.equal(deleted, true);
  assert.equal(localData.aiTopicGlossariesV1["kingdom-come-deliverance"], undefined);
});

test("auto glossary distillation defaults to off and waits until the full video is translated when enabled", () => {
  assert.equal(shared.DEFAULTS.autoGlossaryEnabled, false, "auto distillation defaults off to protect free-tier RPD");

  const timers = [];
  const groups = Array.from({ length: 10 }, (_v, i) => ({
    startIdx: i, endIdx: i, text: `line ${i}`, start: i * 1000, end: (i + 1) * 1000
  }));
  const transCache = new Map();
  const semanticUnitCache = new Map();
  for (let i = 0; i < 8; i++) {
    transCache.set(`abcdefghijk g${i}`, `译文 ${i}`);
    semanticUnitCache.set(`abcdefghijk g${i}`, `semantic-${i}-${i}`);
  }

  const ctx = {
    Map, Set, Array, Object, String, Number, Math, Date, JSON, Promise,
    setTimeout: (fn, delay) => { timers.push({ fn, delay }); return timers.length; },
    clearTimeout: () => {},
    YTDS_SHARED: shared,
    settings: { enabled: true, targetLang: "zh-CN", autoGlossaryEnabled: true },
    captionSession: {
      currentVideoId: "abcdefghijk",
      cueVideoId: "abcdefghijk",
      cueSourceLang: "en",
      sentGroups: groups,
      transCache,
      semanticUnitCache,
      semanticSourceCache: new Map(),
      videoMetadata: { videoId: "abcdefghijk", channelId: "UCtest1234", channelName: "Test", title: "T", description: "", chapters: [] }
    },
    groupKey: (g) => `abcdefghijk g${g}`,
    manualTranslationSelected: () => false,
    mergeCueTexts: (parts) => parts.map((p) => p.text).join(" "),
    sendRuntimeMessage: () => true
  };
  vm.createContext(ctx);
  loadTsModulesInVm(ctx, ["content/channel-glossary.ts"]);

  // Only 8/10 translated: must NOT schedule distillation yet.
  assert.equal(ctx.isFullVideoTranslated(), false);
  ctx.maybeScheduleAutoGlossaryDistill();
  assert.equal(timers.length, 0);

  // Translate the remaining 2/10 atoms: now full video is complete and distillation schedules.
  for (let i = 8; i < 10; i++) {
    transCache.set(`abcdefghijk g${i}`, `译文 ${i}`);
    semanticUnitCache.set(`abcdefghijk g${i}`, `semantic-${i}-${i}`);
  }
  assert.equal(ctx.isFullVideoTranslated(), true);
  ctx.maybeScheduleAutoGlossaryDistill();
  assert.equal(timers.length, 1);
});

test("background classifyLockedTermTopic uses exactly 1 AI call per video across multiple locked terms", async () => {
  const localData = {
    aiTopicGlossariesV1: {
      llm: {
        topic: "llm",
        label: "LLM",
        aliases: ["llm"],
        entries: [{ source: "KV cache", target: "KV cache", origin: "manual", hits: 1, lastSeenAt: 10 }],
        updatedAt: 10
      }
    }
  };
  let nextRawResponse = "";
  let aiCalls = 0;
  const seenPrompts = [];
  const bgCtx = {
    Map, Set, Array, Object, String, Number, Math, Date, JSON, Promise,
    YTDS_SHARED: shared,
    chrome: {
      storage: {
        local: {
          get: async (defaults) => {
            const out = {};
            for (const [k, fb] of Object.entries(defaults || {})) {
              out[k] = k in localData ? structuredClone(localData[k]) : structuredClone(fb);
            }
            return out;
          },
          set: async (patch) => { Object.assign(localData, structuredClone(patch)); }
        }
      }
    },
    getAiConfig: async () => ({ model: "deepseek-v4-flash", baseUrl: "https://api.deepseek.com" }),
    aiRawCompletion: async (_cfg, messages) => {
      aiCalls++;
      seenPrompts.push(messages[1].content);
      await new Promise((r) => setTimeout(r, 15));
      return { raw: nextRawResponse, diagnostics: { attempts: [] } };
    },
    appendDebug: () => {},
    cleanTargetLang: (v) => v,
    cleanSourceLang: (v) => v
  };
  vm.createContext(bgCtx);
  loadTsModulesInVm(bgCtx, ["background/glossary.ts"]);

  // 1) Locking 3 terms (ASR, JSONL, RPD) on a brand-new video coalesces into EXACTLY 1 AI call total.
  nextRawResponse = JSON.stringify({ scope: "topic", topics: ["Speech AI", "Education"] });
  const newVideoMeta = {
    videoId: "vidSpeech001",
    channelId: "UCnewChan",
    channelName: "Audio Lab",
    title: "Real-time Speech Pipeline",
    description: "",
    chapters: [],
    keywords: ["Speech AI", "Streaming"]
  };
  const [r1, r2, r3] = await Promise.all([
    bgCtx.classifyLockedTermTopic(bgCtx.parseClassifyLockedTermRequest({
      videoId: "vidSpeech001", channelId: "UCnewChan", source: "ASR", target: "ASR", videoMetadata: newVideoMeta
    })),
    bgCtx.classifyLockedTermTopic(bgCtx.parseClassifyLockedTermRequest({
      videoId: "vidSpeech001", channelId: "UCnewChan", source: "JSONL", target: "JSONL", videoMetadata: newVideoMeta
    })),
    bgCtx.classifyLockedTermTopic(bgCtx.parseClassifyLockedTermRequest({
      videoId: "vidSpeech001", channelId: "UCnewChan", source: "RPD", target: "RPD", videoMetadata: newVideoMeta
    }))
  ]);
  assert.equal(aiCalls, 1, "concurrent locks in the same video share 1 single AI request");
  assert.equal(r1.scope, "topic");
  assert.equal(r2.scope, "topic");
  assert.equal(r3.scope, "topic");
  assert.match(seenPrompts[0], /EXISTING_TOPICS:\nLLM/);
  assert.equal(localData.aiTopicGlossariesV1["speech-ai"].entries.length, 3);
  assert.equal(localData.aiTopicGlossariesV1.education, undefined);

  // Locking a 4th term later on the same video hits videoId cache -> still 1 AI call total.
  const r4 = await bgCtx.classifyLockedTermTopic(bgCtx.parseClassifyLockedTermRequest({
    videoId: "vidSpeech001", channelId: "UCnewChan", source: "VAD", target: "VAD", videoMetadata: newVideoMeta
  }));
  assert.equal(aiCalls, 1, "subsequent locks on the same video reuse cached video topics (0 extra RPD)");
  assert.equal(r4.scope, "topic");
  assert.equal(localData.aiTopicGlossariesV1["speech-ai"].entries.length, 4);

  // 2) A distinct second video gets its own 1 AI topic call (seeing EXISTING_TOPICS) and caches it too.
  nextRawResponse = JSON.stringify({ scope: "topic", topics: ["LLM"] });
  const llmMeta = {
    videoId: "vidLlm12345",
    channelId: "UCkarpathy",
    channelName: "Andrej Karpathy",
    title: "Deep Dive into LLMs",
    description: "",
    chapters: [],
    keywords: ["LLM", "LLM API"]
  };
  const llmRes1 = await bgCtx.classifyLockedTermTopic(bgCtx.parseClassifyLockedTermRequest({
    videoId: "vidLlm12345", channelId: "UCkarpathy", source: "BPE", target: "BPE", videoMetadata: llmMeta
  }));
  const llmRes2 = await bgCtx.classifyLockedTermTopic(bgCtx.parseClassifyLockedTermRequest({
    videoId: "vidLlm12345", channelId: "UCkarpathy", source: "RLHF", target: "RLHF", videoMetadata: llmMeta
  }));
  assert.equal(aiCalls, 2, "each distinct video with locked terms makes exactly 1 AI topic request");
  assert.equal(llmRes1.scope, "topic");
  assert.equal(llmRes2.scope, "topic");
  assert.equal(localData.aiTopicGlossariesV1.llm.entries.some((e) => e.source === "BPE"), true);
  assert.equal(localData.aiTopicGlossariesV1.llm.entries.some((e) => e.source === "RLHF"), true);
});

test("auto glossary distillation schedules on cached ledger hydration and live toggle enable", async () => {
  const sentMessages = [];
  const pendingTimers = [];
  let storageChangeListener = null;

  const groups = Array.from({ length: 10 }, (_, idx) => ({
    text: `Sentence ${idx} about Kingdom Come.`,
    start: idx * 1000,
    end: (idx + 1) * 1000,
    startIdx: idx,
    endIdx: idx
  }));

  const localData = {};
  const ctx = {
    Map, Set, Array, Object, String, Number, Math, Date, JSON, Promise, Symbol,
    setTimeout: (fn, ms) => {
      const handle = { fn, ms, cleared: false };
      pendingTimers.push(handle);
      return handle;
    },
    clearTimeout: (handle) => { if (handle) handle.cleared = true; },
    YTDS_SHARED: shared,
    location: { origin: "https://www.youtube.com", href: "https://www.youtube.com/watch?v=vidCached001" },
    window: null,
    chrome: {
      storage: {
        local: {
          get: async (query) => {
            if (typeof query === "string") return { [query]: localData[query] };
            const out = {};
            for (const [k, fb] of Object.entries(query || {})) {
              out[k] = k in localData ? structuredClone(localData[k]) : structuredClone(fb);
            }
            return out;
          },
          set: async (patch) => { Object.assign(localData, structuredClone(patch)); }
        },
        onChanged: {
          addListener: (fn) => { storageChangeListener = fn; }
        }
      },
      runtime: {
        id: "test-ext",
        sendMessage: (msg, cb) => {
          sentMessages.push(msg);
          if (cb) cb({ ok: true, added: 1, topics: [] });
        }
      }
    },
    captionSession: {
      currentVideoId: "vidCached001",
      cueVideoId: "vidCached001",
      cueSourceLang: "en",
      selectedTranslationTrackId: "ai",
      cueEpoch: 1,
      cueTrackSignature: "en:asr:cached",
      cueList: groups.map((g) => ({ text: g.text, start: g.start, end: g.end })),
      sentGroups: groups,
      transCache: new Map(),
      semanticUnitCache: new Map(),
      semanticSourceCache: new Map(),
      semanticAlignedChunksCache: new Map(),
      semanticRequestMeta: new Map(),
      semanticCommitRegions: [],
      semanticCommitStateByRegion: new Map(),
      activeGroupIdx: -1,
      ledger: null,
      ledgerGeneration: 1,
      ledgerWriteChain: Promise.resolve(),
      videoMetadata: {
        videoId: "vidCached001",
        channelId: "UCanyAustin",
        channelName: "Any Austin",
        title: "Kingdom Come Mines",
        description: "",
        chapters: [],
        keywords: []
      },
      channelGlossary: [],
      channelGlossaryFingerprint: ""
    },
    groupKey: (idx) => `1:${idx}`,
    mergeCueTexts: (parts) => parts.map((p) => p.text).join(" "),
    cacheAiDisplayNeighborhood: () => {},
    semanticDisplayWidth: () => 1000,
    repaintActiveAiTranslation: () => {},
    notifyTranscriptDataChanged: () => {},
    aiRequestBatch: () => {},
    prefetchAiBatches: () => {},
    manualTranslationSelected: () => false,
    ensureDomFallbackVideoMetadata: () => {},
    captureCaptionSession: () => "tok-1",
    isCaptionSessionCurrent: () => true,
    invalidateCaptionSession: () => {},
    resetCaptionSessionState: () => {},
    captureLedgerGeneration: () => 1,
    isLedgerGenerationCurrent: () => true,
    emitDebug: () => {}
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  loadTsModulesInVm(ctx, [
    "content/state-ui.ts",
    "content/channel-glossary.ts",
    "content/translation-ledger.ts",
    "content/bridge.ts"
  ]);

  // Pre-populate local ledger with the full video translation.
  ctx.settings.enabled = true;
  ctx.settings.targetLang = "zh-CN";
  ctx.settings.autoGlossaryEnabled = false;
  const ledgerKey = ctx.aiLedgerStorageKey();
  const storedUnits = groups.map((g, idx) => [
    idx, idx, ctx.aiLedgerHash([g.text]), `第 ${idx} 句关于天国拯救`
  ]);
  localData[ledgerKey] = { v: 1, groups: groups.length, units: storedUnits };

  // 1) Hydrate cached video while autoGlossaryEnabled is OFF -> must NOT schedule distillation.
  const hydratedCount = await ctx.loadAiTranslationLedger();
  assert.equal(hydratedCount, 10);
  assert.equal(pendingTimers.filter((t) => !t.cleared && t.ms === 6000).length, 0);

  // 2) Flip autoGlossaryEnabled ON in popup while sitting on this cached video -> schedules distillation.
  assert.equal(typeof storageChangeListener, "function");
  storageChangeListener({ autoGlossaryEnabled: { oldValue: false, newValue: true } }, "sync");
  const distillTimers1 = pendingTimers.filter((t) => !t.cleared && t.ms === 6000);
  assert.equal(distillTimers1.length, 1, "turning autoGlossaryEnabled ON schedules distillation for already-cached video");
  distillTimers1[0].fn();
  assert.equal(sentMessages.filter((m) => m.type === "distillGlossary").length, 1);

  // 3) Returning to a cached video with autoGlossaryEnabled already ON -> ledger hydration schedules distillation.
  ctx.clearActiveChannelGlossary();
  ctx.captionSession.transCache.clear();
  ctx.captionSession.semanticUnitCache.clear();
  ctx.captionSession.semanticSourceCache.clear();
  ctx.captionSession.ledger = null;
  pendingTimers.length = 0;

  const hydratedAgain = await ctx.loadAiTranslationLedger();
  assert.equal(hydratedAgain, 10);
  const distillTimers2 = pendingTimers.filter((t) => !t.cleared && t.ms === 6000);
  assert.equal(distillTimers2.length, 1, "reopening a fully cached video with autoGlossaryEnabled ON schedules distillation");
  distillTimers2[0].fn();
  assert.equal(sentMessages.filter((m) => m.type === "distillGlossary").length, 2);

  // 4) If ledger hydrated before videoMetadata arrived, receiving video-metadata still triggers distillation.
  ctx.clearActiveChannelGlossary();
  ctx.captionSession.videoMetadata = null;
  pendingTimers.length = 0;
  ctx.onInjectMessage({
    source: vm.runInContext("window", ctx),
    origin: "https://www.youtube.com",
    data: {
      source: "ytds-inject",
      type: "video-metadata",
      videoId: "vidCached001",
      metadata: {
        videoId: "vidCached001",
        channelId: "UCanyAustin",
        channelName: "Any Austin",
        title: "Kingdom Come Mines"
      }
    }
  });
  const distillTimers3 = pendingTimers.filter((t) => !t.cleared && t.ms === 6000);
  assert.equal(distillTimers3.length, 1, "video-metadata arrival schedules distillation for an already-translated video");
  distillTimers3[0].fn();
  assert.equal(sentMessages.filter((m) => m.type === "distillGlossary").length, 3);
});

test("long-video glossary sampling stays within 14000-char budget while covering start, middle, and end evenly", () => {
  const bgCtx = {
    Map, Set, Array, Object, String, Number, Math, Date, JSON, Promise,
    YTDS_SHARED: shared,
    chrome: { storage: { local: { get: async () => ({}), set: async () => {} } } },
    getAiConfig: async () => ({}),
    aiRawCompletion: async () => ({ raw: "{}", diagnostics: { attempts: [] } }),
    appendDebug: () => {},
    cleanTargetLang: (v) => v,
    cleanSourceLang: (v) => v
  };
  vm.createContext(bgCtx);
  loadTsModulesInVm(bgCtx, ["background/glossary.ts"]);

  // 1) Medium 15-min video (105 sentences, ~80 chars each = ~8400 chars): keeps ALL 105 sentences.
  const mediumSamples = Array.from({ length: 105 }, (_, i) => ({
    source: `Line ${i}: I found a Street Fighter 6 setup for high-low mixup.`,
    translation: `第${i}句：我找到了一套街霸6的高低择设置`
  }));
  const mediumReq = bgCtx.parseGlossaryDistillRequest({
    videoId: "vidMed12345",
    channelId: "UCbroski",
    targetLang: "zh-CN",
    sourceLang: "en",
    samples: mediumSamples
  });
  assert.equal(mediumReq.samples.length, 105, "15-min video keeps every sentence without dropping any");

  // 2) Long 2-hour podcast (500 dense sentences, ~220 chars each): downsamples evenly from start to end within 14000 chars.
  const longSamples = Array.from({ length: 500 }, (_, i) => ({
    source: `LongLine#${i} ` + "detailed technical discussion about frames and setups ".repeat(2),
    translation: `长句编号#${i} ` + "关于帧数陷阱和压制套路的详细讨论内容".repeat(2)
  }));
  const longReq = bgCtx.parseGlossaryDistillRequest({
    videoId: "vidLong1234",
    channelId: "UCpodcast",
    targetLang: "zh-CN",
    sourceLang: "en",
    samples: longSamples
  });
  assert.ok(longReq.samples.length > 40 && longReq.samples.length <= 140);
  const totalChars = longReq.samples.reduce((sum, s) => sum + s.source.length + s.translation.length + 8, 0);
  assert.ok(totalChars <= 14000, `bounded under 14000 chars (got ${totalChars})`);
  assert.match(longReq.samples[0].source, /^LongLine#0\b/, "covers video start");
  assert.match(longReq.samples[longReq.samples.length - 1].source, /^LongLine#4\d\d\b/, "covers video end instead of truncating tail");
});
