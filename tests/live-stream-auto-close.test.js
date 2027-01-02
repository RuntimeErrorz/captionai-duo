"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { loadShared, loadTsModulesInVm } = require("./helpers");

const shared = loadShared();

function makeClassList(initial = "") {
  const values = new Set(String(initial || "").split(/\s+/).filter(Boolean));
  return {
    add(...names) { for (const n of names) if (n) values.add(n); },
    remove(...names) { for (const n of names) if (n) values.delete(n); },
    contains(name) { return values.has(name); },
    toggle(name, force) {
      const next = force === undefined ? !values.has(name) : !!force;
      if (next) values.add(name);
      else values.delete(name);
      return next;
    }
  };
}

function makeFakeElement(tagName = "div") {
  const attrs = new Map();
  const listeners = new Map();
  const el = {
    tagName: String(tagName).toUpperCase(),
    id: "",
    type: "",
    title: "",
    hidden: false,
    disabled: false,
    style: {},
    children: [],
    parentNode: null,
    isConnected: false,
    classList: makeClassList(),
    _className: "",
    textContent: "",
    get className() { return this._className; },
    set className(v) {
      this._className = String(v || "");
      this.classList = makeClassList(this._className);
    },
    get firstChild() { return this.children[0] || null; },
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      this.children.push(child);
      child.parentNode = this;
      child.isConnected = this.isConnected;
      return child;
    },
    insertBefore(child, before) {
      if (child.parentNode) child.parentNode.removeChild(child);
      const idx = this.children.indexOf(before);
      if (idx < 0) this.children.push(child);
      else this.children.splice(idx, 0, child);
      child.parentNode = this;
      child.isConnected = this.isConnected;
      return child;
    },
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) this.children.splice(idx, 1);
      child.parentNode = null;
      child.isConnected = false;
      return child;
    },
    replaceChildren(...nodes) {
      for (const old of this.children) { old.parentNode = null; old.isConnected = false; }
      this.children = [];
      for (const node of nodes) this.appendChild(node);
    },
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    },
    setAttribute(k, v) {
      attrs.set(String(k), String(v));
      if (k === "id") this.id = String(v);
    },
    removeAttribute(k) { attrs.delete(String(k)); },
    getAttribute(k) { return attrs.has(String(k)) ? attrs.get(String(k)) : null; },
    addEventListener(type, cb) { listeners.set(type, cb); },
    click() {
      const cb = listeners.get("click");
      if (cb) cb({ currentTarget: this, preventDefault() {} });
    },
    querySelector(selector) {
      const matches = (node) => {
        if (selector[0] === "#") return node.id === selector.slice(1);
        if (selector[0] === ".") return node.classList.contains(selector.slice(1));
        return node.tagName.toLowerCase() === selector.toLowerCase();
      };
      const visit = (node) => {
        for (const child of node.children) {
          if (matches(child)) return child;
          const nested = visit(child);
          if (nested) return nested;
        }
        return null;
      };
      return visit(this);
    }
  };
  return el;
}

test("inject player-session detects active/upcoming live streams without false positives on archived VODs or stale SPA responses", () => {
  let moviePlayerResponse = null;
  let movieVideoData = null;
  let movieIsLiveClass = false;

  const moviePlayer = {
    getPlayerResponse: () => moviePlayerResponse,
    getVideoData: () => movieVideoData,
    classList: { contains: (cls) => cls === "ytp-live" && movieIsLiveClass }
  };

  const ctx = {
    URL,
    location: { href: "https://www.youtube.com/live/liveVid1234", pathname: "/live/liveVid1234" },
    window: { ytInitialPlayerResponse: null },
    document: {
      hidden: false,
      getElementById: (id) => (id === "movie_player" ? moviePlayer : null),
      querySelector: () => moviePlayer,
      addEventListener: () => {}
    }
  };
  loadTsModulesInVm(ctx, ["inject/player-session.ts"]);

  // 1. Active live stream via videoDetails.isLive
  moviePlayerResponse = {
    videoDetails: { videoId: "liveVid1234", isLive: true, isLiveContent: true }
  };
  const liveDet = ctx.detectLiveStream("liveVid1234");
  assert.equal(liveDet.known, true);
  assert.equal(liveDet.isLive, true);

  // 2. Stale SPA response from previous live video must NOT classify a new VOD as live
  const staleDet = ctx.detectLiveStream("normalVod99");
  assert.equal(staleDet.known, false);
  assert.equal(staleDet.isLive, false);

  // 3. Active live stream via liveBroadcastDetails.isLiveNow
  moviePlayerResponse = {
    videoDetails: { videoId: "liveVid2222", isLiveContent: true },
    microformat: {
      playerMicroformatRenderer: {
        liveBroadcastDetails: { isLiveNow: true }
      }
    }
  };
  const broadcastDet = ctx.detectLiveStream("liveVid2222");
  assert.equal(broadcastDet.known, true);
  assert.equal(broadcastDet.isLive, true);

  // 4. Upcoming / offline live waiting room (no captions)
  moviePlayerResponse = {
    videoDetails: { videoId: "upcomingVid1", isUpcoming: true },
    playabilityStatus: { status: "LIVE_STREAM_OFFLINE" }
  };
  const upcomingDet = ctx.detectLiveStream("upcomingVid1");
  assert.equal(upcomingDet.known, true);
  assert.equal(upcomingDet.isLive, true);

  // 5. Archived live VOD replay (isLiveContent: true, isLive: false, isLiveNow: false)
  //    MUST NOT be classified as live even on a /live/<id> URL!
  moviePlayerResponse = {
    videoDetails: { videoId: "archivedVod1", isLive: false, isLiveContent: true },
    microformat: {
      playerMicroformatRenderer: {
        liveBroadcastDetails: { isLiveNow: false, endTimestamp: "2026-01-01T00:00:00Z" }
      }
    }
  };
  const archivedDet = ctx.detectLiveStream("archivedVod1");
  assert.equal(archivedDet.known, true);
  assert.equal(archivedDet.isLive, false);

  // 6. Player videoData / .ytp-live fallback only applies when video_id matches
  moviePlayerResponse = null;
  movieVideoData = { video_id: "domLiveVid1", isLive: false };
  movieIsLiveClass = true;
  assert.equal(ctx.detectLiveStream("domLiveVid1").isLive, true);
  assert.equal(ctx.detectLiveStream("otherVod123").isLive, false);
});

test("inject detects captionless live stream from playerResponse and notifies content without arming timedtext watchdog", () => {
  const posts = [];
  const listeners = new Map();
  const timers = [];
  let currentHref = "https://www.youtube.com/watch?v=liveNoSub01";
  let currentPlayerResponse = {
    videoDetails: {
      videoId: "liveNoSub01",
      title: "24/7 Live Stream",
      author: "Live Channel",
      channelId: "UC12345678901234567890",
      isLive: true,
      isLiveContent: true
    }
  };

  const moviePlayer = {
    getPlayerResponse: () => currentPlayerResponse,
    getVideoData: () => ({ video_id: currentPlayerResponse.videoDetails.videoId, isLive: !!currentPlayerResponse.videoDetails.isLive }),
    classList: { contains: () => false }
  };

  const ctx = {
    URL,
    URLSearchParams,
    location: {
      get href() { return currentHref; },
      get pathname() { return new URL(currentHref).pathname; },
      origin: "https://www.youtube.com"
    },
    document: {
      hidden: false,
      getElementById: (id) => (id === "movie_player" ? moviePlayer : null),
      querySelector: () => moviePlayer,
      addEventListener: () => {},
      removeEventListener: () => {}
    },
    performance: { getEntriesByType: () => [] },
    XMLHttpRequest: class {
      open() {}
      send() {}
      addEventListener() {}
    },
    setTimeout: (fn, ms) => { timers.push({ fn, ms, cleared: false }); return timers.length; },
    clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].cleared = true; },
    setInterval: () => 1,
    clearInterval: () => {}
  };
  ctx.window = ctx;
  ctx.fetch = async () => ({ ok: true, status: 200, text: async () => "{}" });
  ctx.postMessage = (msg) => posts.push(msg);
  ctx.addEventListener = (type, fn) => listeners.set(type, fn);
  ctx.removeEventListener = () => {};

  loadTsModulesInVm(ctx, ["inject/index.ts"]);

  // Send config from content (no timedtext request ever occurs on a captionless live stream)
  ctx.__onMsg = listeners.get("message");
  vm.runInContext(`__onMsg({
    source: window,
    origin: location.origin,
    data: { source: "ytds-content", type: "config", videoId: "liveNoSub01", nonce: 7, captionTrackId: "auto", translationTrackId: "ai" }
  })`, ctx);

  const liveMsg = posts.find((p) => p.type === "live-stream" && p.isLive === true && p.videoId === "liveNoSub01");
  assert.ok(liveMsg, "inject must emit live-stream message for captionless live video");
  const nocuesMsg = posts.find((p) => p.type === "nocues" && p.videoId === "liveNoSub01" && p.nonce === 7);
  assert.ok(nocuesMsg, "inject must emit live nocues on config for captionless live video");
  assert.match(String(nocuesMsg.reason || ""), /^live-stream/);
  const activeWatchdogs = timers.filter((t) => !t.cleared && t.ms === 6000);
  assert.equal(activeWatchdogs.length, 0, "must not leave 6s timedtext watchdog armed on live stream");

  // Navigating to a normal VOD resets live state and publishes caption tracks normally.
  posts.length = 0;
  currentHref = "https://www.youtube.com/watch?v=normalVod02";
  currentPlayerResponse = {
    videoDetails: { videoId: "normalVod02", title: "Normal VOD", isLive: false, isLiveContent: false },
    captions: {
      playerCaptionsTracklistRenderer: {
        captionTracks: [{
          baseUrl: "https://www.youtube.com/api/timedtext?v=normalVod02&lang=en",
          languageCode: "en",
          name: { simpleText: "English" }
        }]
      }
    }
  };
  vm.runInContext(`__onMsg({
    source: window,
    origin: location.origin,
    data: { source: "ytds-content", type: "config", videoId: "normalVod02", nonce: 8, captionTrackId: "auto", translationTrackId: "ai" }
  })`, ctx);
  assert.equal(posts.some((p) => p.type === "live-stream"), false, "normal VOD must not emit live-stream");
  assert.equal(posts.some((p) => p.type === "caption-tracks" && p.videoId === "normalVod02" && p.tracks.length === 1), true);
});

test("content runtime auto-closes overlay, sidebar, CC, recovery, and toggle on live pages while preserving global enabled for subsequent VODs", () => {
  let currentVideoId = "liveVidAuto1";
  let ccPressed = true;
  let ccClicks = 0;
  let overlayRemoved = 0;
  let overlayEnsured = 0;
  let sidebarRemoved = 0;
  let sidebarSynced = 0;
  let recoveryScheduled = 0;
  let configSent = 0;
  const syncWrites = [];

  const htmlEl = makeFakeElement("html");
  htmlEl.isConnected = true;
  htmlEl.classList.add("ytds-active");

  const player = makeFakeElement("div");
  player.isConnected = true;
  const rightControls = makeFakeElement("div");
  rightControls.className = "ytp-right-controls";
  const settingsBtn = makeFakeElement("button");
  settingsBtn.className = "ytp-button ytp-settings-button";
  rightControls.appendChild(settingsBtn);
  const ccBtn = makeFakeElement("button");
  ccBtn.className = "ytp-button ytp-subtitles-button";
  ccBtn.setAttribute("aria-pressed", "true");
  ccBtn.setAttribute("aria-disabled", "false");
  ccBtn.click = () => {
    ccClicks++;
    ccPressed = !ccPressed;
    ccBtn.setAttribute("aria-pressed", String(ccPressed));
  };
  rightControls.appendChild(ccBtn);
  player.appendChild(rightControls);

  const body = makeFakeElement("body");
  body.isConnected = true;
  body.appendChild(player);

  const ctx = {
    YTDS_SHARED: shared,
    settings: { enabled: true },
    INITIAL_CUE_RECOVERY_MS: 7000,
    captionSession: {
      currentVideoId,
      configNonce: 11,
      cueList: null,
      cueVideoId: "",
      activeCueIdx: -1,
      sentGroups: null,
      cueToGroup: null,
      cueToGroups: null,
      semanticBatchWindows: [],
      semanticGroupToBatch: [],
      cueTrackKind: "",
      cueSourceLang: "",
      cueTrackSignature: "",
      duplicateCueEvents: 0,
      lastDebugCueIdx: -1,
      availableCaptionTracks: [],
      preferredCaptionTrackId: "",
      selectedCaptionTrackId: "auto",
      selectedTranslationTrackId: "ai",
      translationCueList: null,
      videoMetadata: null,
      channelGlossary: [],
      channelGlossaryFingerprint: "",
      liveStreamUnsupported: false,
      weEnabledCC: true,
      cueRecoveryTimer: null,
      cueRecoveryDeferred: false,
      cueRecoveryAttempt: 0,
      captionEnableTimer: null,
      forceReloadTimers: [],
      forceReloadInProgress: false,
      navigationPollTimer: null
    },
    videoIdFromLocation: () => currentVideoId,
    extensionContextAlive: () => true,
    getPlayer: () => player,
    getVideo: () => null,
    t: (_k, fb) => fb,
    emitDebug: () => {},
    emitCaptionStateTransition: () => {},
    stopCueLoop: () => {},
    resetCaptionSessionState: () => {},
    clearActiveChannelGlossary: () => {},
    ensureOverlay: () => { overlayEnsured++; return makeFakeElement("div"); },
    removeOverlay: () => { overlayRemoved++; },
    setOriginal: () => { throw new Error("must not paint overlay text on auto-closed live page"); },
    setTranslation: () => { throw new Error("must not paint error banner on auto-closed live page"); },
    removeTranscriptSidebar: () => { sidebarRemoved++; },
    syncTranscriptSidebar: () => { sidebarSynced++; },
    notifyTranscriptDataChanged: () => {},
    nextConfigNonce: () => 12,
    setTimeout: () => { recoveryScheduled++; return 1; },
    clearTimeout: () => {},
    document: {
      hidden: false,
      readyState: "complete",
      body,
      documentElement: htmlEl,
      createElement: (tag) => makeFakeElement(tag),
      querySelector: (sel) => player.querySelector(sel),
      addEventListener: () => {},
      removeEventListener: () => {}
    },
    window: {
      postMessage: (payload) => { if (payload && payload.type === "config") configSent++; },
      addEventListener: () => {},
      removeEventListener: () => {}
    },
    location: { origin: "https://www.youtube.com", pathname: "/watch" },
    chrome: {
      runtime: { lastError: null },
      storage: {
        sync: {
          set: (patch, cb) => { syncWrites.push(patch); if (cb) cb(); }
        }
      }
    },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    }
  };

  loadTsModulesInVm(ctx, [
    "content/cue-recovery.ts",
    "content/player-toggle.ts",
    "content/bridge.ts",
    "content/lifecycle.ts"
  ]);

  ctx.initializePlayerToggle();
  const toggleBtn = ctx.playerToggleButton;
  assert.equal(toggleBtn.getAttribute("aria-pressed"), "true");

  // Live stream detected from inject (no timedtext needed!)
  ctx.handleInjectPayload({
    source: "ytds-inject",
    type: "live-stream",
    videoId: "liveVidAuto1",
    isLive: true,
    reason: "live-stream-player"
  });

  assert.equal(ctx.captionSession.liveStreamUnsupported, true);
  assert.equal(ctx.settings.enabled, true, "must NOT clobber global settings.enabled for other tabs");
  assert.equal(htmlEl.classList.contains("ytds-active"), false, "must remove ytds-active on live page");
  assert.ok(overlayRemoved >= 1, "must remove subtitle overlay");
  assert.ok(sidebarRemoved >= 1, "must remove transcript sidebar");
  assert.equal(ccClicks, 1, "must restore native CC when we had enabled it");
  assert.equal(ccPressed, false);
  assert.equal(toggleBtn.getAttribute("aria-pressed"), "false");
  assert.equal(toggleBtn.getAttribute("aria-disabled"), "true");
  assert.equal(toggleBtn.classList.contains("ytds-toggle-live-disabled"), true);

  // Clicking the player toggle on a live page must be a no-op (no global storage write).
  toggleBtn.click();
  assert.equal(ctx.settings.enabled, true);
  assert.equal(syncWrites.length, 0);

  // Re-entry paths must stay closed on the live video.
  const prevEnsured = overlayEnsured;
  const prevScheduled = recoveryScheduled;
  ctx.applyStateToDom(true);
  ctx.onNav(); // same-video nav
  ctx.syncCaptions("test");
  ctx.scheduleCueRecovery();
  ctx.forceCaptionReload("test");
  assert.equal(overlayEnsured, prevEnsured, "must not re-create overlay while on live page");
  assert.equal(recoveryScheduled, prevScheduled, "must not schedule cue recovery on live page");
  assert.equal(htmlEl.classList.contains("ytds-active"), false);
  assert.equal(ctx.captionTrackResponse().liveStream, true);

  // Navigating to a normal VOD resets liveStreamUnsupported and automatically resumes!
  currentVideoId = "normalVod999";
  ctx.onNav();
  assert.equal(ctx.captionSession.liveStreamUnsupported, false);
  assert.equal(htmlEl.classList.contains("ytds-active"), true);
  assert.ok(overlayEnsured > prevEnsured, "normal VOD must mount overlay again");
  assert.ok(configSent >= 1, "normal VOD must request captions from inject");
  assert.equal(toggleBtn.getAttribute("aria-pressed"), "true");
  assert.equal(toggleBtn.classList.contains("ytds-toggle-live-disabled"), false);
});

test("transcript sidebar unmounts and refuses to remount when liveStreamUnsupported is active", () => {
  const secondaryInner = makeFakeElement("div");
  secondaryInner.id = "secondary-inner";
  secondaryInner.isConnected = true;
  const body = makeFakeElement("body");
  body.isConnected = true;
  body.appendChild(secondaryInner);

  const ctx = {
    YTDS_SHARED: shared,
    settings: { enabled: true, order: "trans-top" },
    captionSession: {
      currentVideoId: "liveSidebar1",
      liveStreamUnsupported: false,
      cueList: null,
      sentGroups: null,
      videoMetadata: null,
      channelGlossary: [],
      transCache: new Map(),
      semanticUnitCache: new Map(),
      semanticSourceCache: new Map()
    },
    videoIdFromLocation: () => "liveSidebar1",
    extensionContextAlive: () => true,
    getVideo: () => null,
    t: (_k, fb) => fb,
    onCaptionSessionEvent: () => () => {},
    location: { pathname: "/watch", href: "https://www.youtube.com/watch?v=liveSidebar1" },
    document: {
      body,
      documentElement: makeFakeElement("html"),
      getElementById: (id) => (id === "secondary-inner" ? secondaryInner : secondaryInner.querySelector("#" + id)),
      querySelector: (sel) => (sel.includes("secondary-inner") ? secondaryInner : null),
      createElement: (tag) => makeFakeElement(tag),
      createElementNS: (_ns, tag) => makeFakeElement(tag),
      createDocumentFragment: () => makeFakeElement("fragment")
    },
    window: { addEventListener: () => {}, removeEventListener: () => {} },
    chrome: {
      runtime: { lastError: null },
      storage: { local: { get: (_d, cb) => cb({}), set: () => {} } }
    },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    }
  };

  loadTsModulesInVm(ctx, ["content/transcript-sidebar.ts"]);

  ctx.syncTranscriptSidebar();
  assert.ok(secondaryInner.querySelector("#ytds-transcript-sidebar"), "sidebar mounts on normal watch page");

  ctx.captionSession.liveStreamUnsupported = true;
  ctx.syncTranscriptSidebar();
  assert.equal(secondaryInner.querySelector("#ytds-transcript-sidebar"), null, "sidebar unmounts on live page");

  ctx.notifyTranscriptDataChanged(true);
  ctx.ensureTranscriptSidebar();
  assert.equal(secondaryInner.querySelector("#ytds-transcript-sidebar"), null, "sidebar refuses to remount on live page");
});

test("popup shows live-stream auto-closed state and slows polling instead of endless loading", async () => {
  const nodes = {
    captionTrackSelect: {
      disabled: false,
      options: [],
      value: "",
      replaceChildren(...children) { this.options = children; }
    },
    translationTrackSelect: {
      disabled: false,
      options: [],
      value: "",
      replaceChildren(...children) { this.options = children; }
    },
    captionTrackHint: {
      hidden: false,
      textContent: "",
      classList: { add: () => {}, remove: () => {} }
    }
  };
  const timers = [];
  const context = {
    YTDS_SHARED: { DEFAULTS: {} },
    setTimeout: (cb, ms) => { timers.push({ cb, ms }); return timers.length; },
    clearTimeout: () => {},
    chrome: {
      i18n: { getMessage: () => "", getUILanguage: () => "zh-CN" },
      runtime: { lastError: null },
      storage: {
        onChanged: { addListener: () => {} },
        sync: { get: () => {} },
        local: { get: () => {} }
      },
      tabs: {
        query: (_q, cb) => cb([{ id: 31 }]),
        sendMessage: (_tabId, _msg, cb) => cb({
          ok: true,
          videoId: "liveVidAuto1",
          tracks: [],
          selectedTrackId: "auto",
          selectedTranslationTrackId: "ai",
          liveStream: true
        })
      }
    },
    document: {
      addEventListener: () => {},
      querySelectorAll: () => [],
      getElementById: (id) => nodes[id] || null,
      createElement: () => ({ value: "", textContent: "", disabled: false, selected: false })
    },
    window: { addEventListener: () => {} }
  };
  loadTsModulesInVm(context, ["popup/index.ts"]);

  context.startCaptionTrackRefresh();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(nodes.captionTrackSelect.disabled, true);
  assert.equal(nodes.translationTrackSelect.disabled, true);
  assert.equal(nodes.captionTrackSelect.options[0].textContent, "直播无字幕");
  assert.equal(nodes.captionTrackHint.hidden, false);
  assert.equal(nodes.captionTrackHint.textContent, "直播页面无字幕，已自动关闭");
  assert.equal(timers[0].ms, 2500, "live stream popup polling must slow to idle interval");

  context.stopCaptionTrackRefresh();
});
