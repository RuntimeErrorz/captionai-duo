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

function createClassList() {
  const classes = new Set();
  return {
    add: (...names) => names.forEach((name) => classes.add(name)),
    remove: (...names) => names.forEach((name) => classes.delete(name)),
    toggle: (name, force) => {
      const next = force === undefined ? !classes.has(name) : !!force;
      if (next) classes.add(name);
      else classes.delete(name);
      return next;
    },
    contains: (name) => classes.has(name),
    values: () => Array.from(classes).sort()
  };
}

function createFakeElement(tag) {
  return {
    tagName: String(tag || "DIV").toUpperCase(),
    id: "",
    className: "",
    textContent: "",
    style: {
      setProperty(k, v) { this[k] = v; }
    },
    classList: createClassList(),
    children: [],
    isConnected: true,
    clientWidth: 1100,
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    remove() { this.isConnected = false; },
    addEventListener() {},
    removeEventListener() {},
    querySelector() { return null; },
    getContext() {
      return { measureText: (text) => ({ width: String(text || "").length * 9 }), font: "" };
    }
  };
}

function createPlaybackHarness(options = {}) {
  const storageData = options.storageData || new Map();
  let storageDelay = options.storageDelay || false;
  let pendingStorageResolvers = [];
  const storage = {
    data: storageData,
    get: (keys) => {
      const compute = () => {
        const out = {};
        if (typeof keys === "string") {
          if (storageData.has(keys)) out[keys] = structuredClone(storageData.get(keys));
          return out;
        }
        for (const [k, fb] of Object.entries(keys || {})) {
          out[k] = storageData.has(k) ? structuredClone(storageData.get(k)) : fb;
        }
        return out;
      };
      if (!storageDelay || typeof keys !== "string") return Promise.resolve(compute());
      return new Promise((resolve) => {
        pendingStorageResolvers.push(() => resolve(compute()));
      });
    },
    set: async (values) => {
      for (const [k, v] of Object.entries(values)) storageData.set(k, structuredClone(v));
    },
    remove: async (keys) => { for (const k of [].concat(keys)) storageData.delete(k); }
  };

  let nextTimerId = 1;
  const timers = new Map();
  const paints = [];
  const video = {
    currentTime: options.initialTimeSec || 0,
    playbackRate: 1,
    isConnected: true,
    addEventListener() {},
    removeEventListener() {},
    requestVideoFrameCallback: () => 1,
    cancelVideoFrameCallback() {}
  };
  const player = createFakeElement("div");
  player.id = "movie_player";
  player.querySelector = (sel) => (sel === "video" ? video : null);

  const context = {
    window: {},
    document: {
      documentElement: createFakeElement("html"),
      fullscreenElement: null,
      readyState: "complete",
      createElement: createFakeElement,
      querySelector: (sel) => (sel === "#movie_player" ? player : (sel === "video" ? video : null))
    },
    location: { href: "https://www.youtube.com/watch?v=vidSync0001" },
    Map, Set, Math, Number, String, Array, Object, Promise, JSON, Date, Symbol, RegExp, Uint32Array,
    queueMicrotask, structuredClone,
    setTimeout: (fn, delay) => {
      const id = nextTimerId++;
      timers.set(id, { id, fn, delay });
      return id;
    },
    clearTimeout: (id) => { timers.delete(id); },
    setInterval: (fn, delay) => {
      const id = nextTimerId++;
      timers.set(id, { id, fn, delay, repeat: true });
      return id;
    },
    clearInterval: (id) => { timers.delete(id); },
    requestAnimationFrame: (fn) => { fn(); return 1; },
    cancelAnimationFrame() {},
    YTDS_SHARED: shared,
    chrome: {
      runtime: { id: "ext-id", sendMessage: () => {} },
      i18n: { getMessage: () => "" },
      storage: {
        sync: { get: (_k, cb) => cb && cb({}), set: () => {} },
        local: storage,
        onChanged: { addListener: () => {} }
      }
    },
    ...contentConstants(),
    emitDebug: () => {},
    setContentDebugContextProvider: () => {},
    syncPlayerToggle: () => {},
    stopPlayerToggle: () => {},
    applyStateToDom: () => {},
    manualTranslationSelected: () => false,
    manualTranslationTextAt: () => "",
    onNoCues: () => {},
    sendConfig: () => {}
  };
  context.window = context;
  vm.createContext(context);

  const files = [
    "content/state-ui.js",
    "content/cue-recovery.js",
    "content/session.js",
    "content/semantic-policy.js",
    "content/cue-playback.js",
    "content/display.js",
    "content/semantic-requests.js",
    "content/semantic-results.js",
    "content/semantic-lookahead.js",
    "content/semantic.js",
    "content/translation-ledger.js",
    "content/cue-indicator.js"
  ];
  for (const file of files) {
    vm.runInContext(read(file), context, { filename: file });
  }

  // Record every paint after setOriginal/setTranslation updates the real DOM nodes.
  const origSetOriginal = context.setOriginal;
  const origSetTranslation = context.setTranslation;
  context.setOriginal = (text) => {
    origSetOriginal(text);
    const transEl = vm.runInContext("transEl", context);
    const origEl = vm.runInContext("origEl", context);
    paints.push({
      fn: "orig",
      orig: origEl.textContent,
      trans: transEl.textContent,
      transClasses: transEl.classList.values()
    });
  };
  context.setTranslation = (text, forSource, displayState) => {
    origSetTranslation(text, forSource, displayState);
    const transEl = vm.runInContext("transEl", context);
    const origEl = vm.runInContext("origEl", context);
    paints.push({
      fn: "trans",
      orig: origEl.textContent,
      trans: transEl.textContent,
      displayState: displayState || "",
      transClasses: transEl.classList.values()
    });
  };

  return {
    context,
    video,
    timers,
    paints,
    storage,
    setStorageDelay: (value) => { storageDelay = value; },
    flushStorage: async () => {
      await new Promise((resolve) => setImmediate(resolve));
      const resolvers = pendingStorageResolvers.splice(0);
      for (const resolve of resolvers) resolve();
      await new Promise((resolve) => setImmediate(resolve));
    },
    fireTimerByDelay: (delay) => {
      for (const [id, entry] of Array.from(timers.entries())) {
        if (entry.delay === delay) {
          timers.delete(id);
          entry.fn();
          return true;
        }
      }
      return false;
    }
  };
}

test("untranslated cues paint ellipsis synchronously with original text across start, gaps, and transitions", async () => {
  const harness = createPlaybackHarness({ initialTimeSec: 0.2 });
  const { context, video, paints, timers } = harness;
  const session = vm.runInContext("captionSession", context);
  session.configNonce = 7;

  // Load two cues separated by a 2-second subtitle gap.
  context.onCues({
    videoId: "vidSync0001",
    nonce: 7,
    trackKind: "manual",
    sourceLang: "en",
    captionTrackId: "en.manual",
    cues: [
      { start: 0, dur: 1000, text: "First sentence." },
      { start: 3000, dur: 1000, text: "Second sentence." },
      { start: 4000, dur: 1000, text: "Third sentence." }
    ]
  });

  // Uncached ledger settles immediately on microtasks, painting original + "…" atomically.
  await harness.flushStorage();
  assert.equal(paints.at(-1).orig, "First sentence.");
  assert.equal(paints.at(-1).trans, "…");
  assert.equal(paints.at(-1).displayState, "pending");
  assert.ok(paints.at(-1).transClasses.includes("ytds-translation-pending"));
  assert.equal(Array.from(timers.values()).some((entry) => entry.delay === 400), false);

  // Move into a subtitle gap (clears both lines), then enter an uncached cue:
  // original and "…" must appear synchronously in the same tick without any 400ms timer.
  paints.length = 0;
  video.currentTime = 2.0;
  context.cueTick({ type: "timeupdate" });
  assert.equal(paints.at(-1).orig, "");
  assert.equal(paints.at(-1).trans, "");

  paints.length = 0;
  video.currentTime = 3.2;
  context.cueTick({ type: "timeupdate" });
  assert.equal(paints.length, 2);
  assert.equal(paints[0].fn, "orig");
  assert.equal(paints[1].fn, "trans");
  assert.equal(paints[1].orig, "Second sentence.");
  assert.equal(paints[1].trans, "…");
  assert.equal(paints[1].displayState, "pending");

  // Translate the second cue, then move continuously (no gap) into the untranslated third cue:
  // the third cue must replace the previous translation with "…" synchronously, not leave stale text.
  const secondGroup = session.activeGroupIdx;
  session.transCache.set(context.groupKey(secondGroup), "第二句。");
  context.repaintActiveAiTranslation();
  assert.equal(paints.at(-1).trans, "第二句。");
  assert.equal(paints.at(-1).transClasses.includes("ytds-translation-pending"), false);

  paints.length = 0;
  video.currentTime = 4.2;
  context.cueTick({ type: "timeupdate" });
  assert.equal(paints.at(-1).orig, "Third sentence.");
  assert.equal(paints.at(-1).trans, "…");
  assert.equal(paints.at(-1).displayState, "pending");
});

test("reopening a cached video hydrates the ledger before first paint so ellipsis never flashes", async () => {
  const sharedStorage = new Map();
  const cues = [
    { start: 0, dur: 1000, text: "Hello world." },
    { start: 1000, dur: 1000, text: "Second line." }
  ];

  // First session: populate and flush the per-video ledger.
  const first = createPlaybackHarness({ storageData: sharedStorage, initialTimeSec: 0.2 });
  const firstSession = vm.runInContext("captionSession", first.context);
  firstSession.configNonce = 1;
  first.context.onCues({
    videoId: "vidSync0001", nonce: 1, trackKind: "manual", sourceLang: "en",
    captionTrackId: "en.manual", cues
  });
  await first.flushStorage();
  const ids = firstSession.sentGroups.map((_g, idx) => idx);
  const source = first.context.mergeCueTexts(firstSession.sentGroups);
  first.context.recordAiLedgerUnits([{ members: ids, source, translation: "你好世界。第二行。" }]);
  await first.context.flushAiLedger();

  // Second session (reopen): storage resolves asynchronously before the 80ms grace cap.
  const second = createPlaybackHarness({
    storageData: sharedStorage, storageDelay: true, initialTimeSec: 0.2
  });
  const secondSession = vm.runInContext("captionSession", second.context);
  secondSession.configNonce = 2;
  second.context.onCues({
    videoId: "vidSync0001", nonce: 2, trackKind: "manual", sourceLang: "en",
    captionTrackId: "en.manual", cues
  });

  // During the brief storage read, neither original nor "…" has flashed yet.
  const nonEmptyBeforeLedger = second.paints.filter((p) => p.orig || p.trans);
  assert.deepEqual(nonEmptyBeforeLedger, []);

  // Once storage resolves, the very first visible paint has both original and cached translation.
  await second.flushStorage();
  const nonEmptyAfterLedger = second.paints.filter((p) => p.orig || p.trans);
  assert.ok(nonEmptyAfterLedger.length >= 1);
  assert.equal(nonEmptyAfterLedger.some((p) => p.trans === "…"), false);
  assert.equal(nonEmptyAfterLedger.at(-1).orig, "Hello world. Second line.");
  assert.equal(nonEmptyAfterLedger.at(-1).trans, "你好世界 第二行");

  // Third session (slow storage > 80ms): grace timer paints original + "…", then ledger replaces it.
  const slow = createPlaybackHarness({
    storageData: sharedStorage, storageDelay: true, initialTimeSec: 0.2
  });
  const slowSession = vm.runInContext("captionSession", slow.context);
  slowSession.configNonce = 3;
  slow.context.onCues({
    videoId: "vidSync0001", nonce: 3, trackKind: "manual", sourceLang: "en",
    captionTrackId: "en.manual", cues
  });
  assert.equal(slow.paints.filter((p) => p.orig || p.trans).length, 0);
  assert.equal(slow.fireTimerByDelay(80), true);
  assert.equal(slow.paints.at(-1).orig, "Hello world.");
  assert.equal(slow.paints.at(-1).trans, "…");
  assert.equal(slow.paints.at(-1).displayState, "pending");

  await slow.flushStorage();
  assert.equal(slow.paints.at(-1).trans, "你好世界 第二行");
  assert.equal(slow.paints.at(-1).displayState, "");

  // Fourth session: resetting session mid-grace cancels the grace timer and drops late storage results.
  const cancelled = createPlaybackHarness({
    storageData: sharedStorage, storageDelay: true, initialTimeSec: 0.2
  });
  const cancelledSession = vm.runInContext("captionSession", cancelled.context);
  cancelledSession.configNonce = 4;
  cancelled.context.onCues({
    videoId: "vidSync0001", nonce: 4, trackKind: "manual", sourceLang: "en",
    captionTrackId: "en.manual", cues
  });
  cancelled.context.resetCaptionSessionState("navigation");
  assert.equal(cancelled.fireTimerByDelay(80), false);
  await cancelled.flushStorage();
  assert.equal(cancelled.paints.filter((p) => p.orig || p.trans).length, 0);
});

test("retryable errors display a retrying indicator with attempt progress until exhausted", async () => {
  const harness = createPlaybackHarness({ initialTimeSec: 0.2 });
  const { context, paints, timers } = harness;
  const session = vm.runInContext("captionSession", context);
  session.configNonce = 5;
  context.onCues({
    videoId: "vidSync0001",
    nonce: 5,
    trackKind: "manual",
    sourceLang: "en",
    captionTrackId: "en.manual",
    cues: [{ start: 0, dur: 2000, text: "Retry this line." }]
  });
  await harness.flushStorage();

  const regionIndex = session.semanticGroupToCommitRegion[session.activeGroupIdx];
  const makeRequest = () => ({
    regionIndex,
    requestStart: 0,
    requestEnd: session.sentGroups.length - 1,
    reqVid: session.cueVideoId,
    reqEpoch: session.cueEpoch,
    requestId: "commit:0:1:0-3",
    urgent: true,
    itemCount: session.sentGroups.length,
    maxRequestItems: 320,
    sessionToken: context.captureCaptionSession()
  });

  // First retryable failure: schedules retry 1/3 and renders retrying visual state.
  context.handleAiBatchResult(
    makeRequest(),
    { ok: false, errorCode: "AI_TIMEOUT", error: "request timed out", timeout: true },
    null
  );
  let last = paints.at(-1);
  assert.equal(last.displayState, "error-retrying");
  assert.ok(last.transClasses.includes("ytds-translation-error"));
  assert.ok(last.transClasses.includes("ytds-translation-retrying"));
  assert.match(last.trans, /AI_TIMEOUT/);
  assert.match(last.trans, /Retrying \(1\/3\)/);

  // Exhaust remaining cold retries (attempts 2/3, 3/3, then exhausted).
  for (let attempt = 2; attempt <= 3; attempt++) {
    session.semanticRequestHolds.clear();
    session.transInflight.clear();
    context.handleAiBatchResult(
      makeRequest(),
      { ok: false, errorCode: "AI_TIMEOUT", error: "request timed out", timeout: true },
      null
    );
    last = paints.at(-1);
    assert.equal(last.displayState, "error-retrying");
    assert.match(last.trans, new RegExp(`Retrying \\(${attempt}/3\\)`));
  }

  // Final failure exhausts retries: stops retrying animation and drops "Retrying" suffix.
  session.semanticRequestHolds.clear();
  session.transInflight.clear();
  timers.clear();
  context.handleAiBatchResult(
    makeRequest(),
    { ok: false, errorCode: "AI_TIMEOUT", error: "request timed out", timeout: true },
    null
  );
  last = paints.at(-1);
  assert.equal(last.displayState, "error");
  assert.ok(last.transClasses.includes("ytds-translation-error"));
  assert.equal(last.transClasses.includes("ytds-translation-retrying"), false);
  assert.match(last.trans, /AI_TIMEOUT/);
  assert.doesNotMatch(last.trans, /Retrying/);
});
