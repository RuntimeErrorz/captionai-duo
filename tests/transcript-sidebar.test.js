"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { loadShared, loadTsModulesInVm } = require("./helpers");

const shared = loadShared();

function makeMockElement(tagName) {
  const attrs = new Map();
  const listeners = new Map();
  const classes = new Set();
  const el = {
    tagName: String(tagName || "div").toUpperCase(),
    id: "",
    type: "",
    value: "",
    placeholder: "",
    title: "",
    hidden: false,
    disabled: false,
    dataset: {},
    style: {},
    children: [],
    parentNode: null,
    isConnected: false,
    offsetTop: 0,
    clientHeight: 400,
    scrollTop: 0,
    _textContent: "",
    get textContent() {
      if (this.children.length) {
        return this.children.map((c) => c.textContent).join("");
      }
      return this._textContent;
    },
    set textContent(v) {
      this._textContent = String(v == null ? "" : v);
      this.children = [];
    },
    get firstChild() {
      return this.children[0] || null;
    },
    classList: {
      add(...names) { for (const n of names) if (n) classes.add(n); },
      remove(...names) { for (const n of names) classes.delete(n); },
      toggle(name, force) {
        const next = force === undefined ? !classes.has(name) : !!force;
        if (next) classes.add(name); else classes.delete(name);
        return next;
      },
      contains(name) { return classes.has(name); }
    },
    set className(v) {
      classes.clear();
      for (const n of String(v || "").split(/\s+/).filter(Boolean)) classes.add(n);
    },
    get className() {
      return Array.from(classes).join(" ");
    },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    appendChild(child) {
      if (child && child._isFragment) {
        for (const sub of child.children.slice()) this.appendChild(sub);
        child.children = [];
        return child;
      }
      if (child.parentNode && child.parentNode !== this) {
        const idx = child.parentNode.children.indexOf(child);
        if (idx >= 0) child.parentNode.children.splice(idx, 1);
      }
      child.parentNode = this;
      this.children.push(child);
      setConnected(child, this.isConnected);
      return child;
    },
    insertBefore(child, ref) {
      if (child.parentNode) {
        const oldIdx = child.parentNode.children.indexOf(child);
        if (oldIdx >= 0) child.parentNode.children.splice(oldIdx, 1);
      }
      const idx = ref ? this.children.indexOf(ref) : -1;
      child.parentNode = this;
      if (idx >= 0) this.children.splice(idx, 0, child);
      else this.children.push(child);
      setConnected(child, this.isConnected);
      return child;
    },
    replaceChildren(...nodes) {
      for (const old of this.children) { old.parentNode = null; setConnected(old, false); }
      this.children = [];
      for (const node of nodes) this.appendChild(node);
    },
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        child.parentNode = null;
        setConnected(child, false);
      }
      return child;
    },
    contains(target) {
      if (!target) return false;
      if (target === this) return true;
      for (const ch of this.children) {
        if (ch === target || (typeof ch.contains === "function" && ch.contains(target))) return true;
      }
      return false;
    },
    remove() {
      if (this.parentNode) {
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
        this.parentNode = null;
      }
      setConnected(this, false);
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent(evt) {
      const list = listeners.get(evt.type) || [];
      for (const fn of list) fn(evt);
    },
    click() {
      this.dispatchEvent({ type: "click", stopPropagation() {}, preventDefault() {} });
    },
    focus() {},
    select() {},
    scrollTo(opts) {
      if (opts && typeof opts.top === "number") this.scrollTop = opts.top;
    },
    querySelectorAll(cls) {
      const want = cls.startsWith(".") ? cls.slice(1) : cls;
      const out = [];
      const walk = (node) => {
        if (!node || !node.children) return;
        for (const ch of node.children) {
          if (ch.classList && ch.classList.contains(want)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    }
  };
  return el;
}

function setConnected(node, connected) {
  if (!node || typeof node !== "object") return;
  node.isConnected = connected;
  if (Array.isArray(node.children)) {
    for (const ch of node.children) setConnected(ch, connected);
  }
}

test("shared transcript helpers format timestamps, locate active sentences, search bilingually, and build Markdown", () => {
  assert.equal(shared.formatTranscriptTime(0), "00:00");
  assert.equal(shared.formatTranscriptTime(84500), "01:24");
  assert.equal(shared.formatTranscriptTime(3665000), "1:01:05");
  assert.equal(shared.formatTranscriptTime(-10), "00:00");
  assert.equal(shared.formatTranscriptTime(NaN), "00:00");

  const entries = [
    {
      id: "semantic-0-1", startMs: 0, endMs: 4000, firstGroup: 0, lastGroup: 1,
      source: "Welcome to the UFC octagon breakdown.",
      translation: "欢迎来到 UFC 八角笼赛后解析。",
      translated: true
    },
    {
      id: "semantic-2-3", startMs: 65000, endMs: 71000, firstGroup: 2, lastGroup: 3,
      source: "Look at the grappling exchange against the cage.",
      translation: "看看笼边这次缠斗对抗。",
      translated: true
    },
    {
      id: "raw-4-4", startMs: 130000, endMs: 136000, firstGroup: 4, lastGroup: 4,
      source: "Untranslated closing thoughts on cardio.",
      translation: "",
      translated: false
    }
  ];

  // Exact group index takes precedence over timestamp; fallback uses binary search.
  assert.equal(shared.activeTranscriptIndex(entries, 1000, 2), 1);
  assert.equal(shared.activeTranscriptIndex(entries, 68000, -1), 1);
  assert.equal(shared.activeTranscriptIndex(entries, 10000, -1), 0);

  // Bilingual search across English, Chinese, and mixed multi-term queries.
  assert.equal(shared.filterTranscriptEntries(entries, "octagon").length, 1);
  assert.equal(shared.filterTranscriptEntries(entries, "缠斗").length, 1);
  assert.equal(shared.filterTranscriptEntries(entries, "UFC 八角笼").length, 1);
  assert.equal(shared.filterTranscriptEntries(entries, "cardio").length, 1);
  assert.equal(shared.filterTranscriptEntries(entries, "[unmatched.*").length, 0);

  const md = shared.buildTranscriptMarkdown(entries, {
    title: "Fight Night Breakdown",
    videoId: "dQw4w9WgXcQ",
    channelName: "Combat Lab",
    chapters: [
      { startMs: 0, title: "Intro" },
      { startMs: 65000, title: "Cage Grappling" }
    ],
    order: "trans-top"
  });
  assert.match(md, /^# Fight Night Breakdown/m);
  assert.match(md, /- Channel: Combat Lab/);
  assert.match(md, /## 00:00 Intro/);
  assert.match(md, /## 01:05 Cage Grappling/);
  assert.match(md, /- \*\*\[01:05\]\(https:\/\/www\.youtube\.com\/watch\?v=dQw4w9WgXcQ&t=65s\)\*\* 看看笼边这次缠斗对抗。/);
  assert.match(md, /  > Look at the grappling exchange against the cage\./);
  assert.match(md, /- \*\*\[02:10\]\(https:\/\/www\.youtube\.com\/watch\?v=dQw4w9WgXcQ&t=130s\)\*\* Untranslated closing thoughts on cardio\./);
});

test("interactive transcript sidebar reads local ledger with zero API calls, highlights, seeks, searches, and copies Markdown", async () => {
  const secondaryInner = makeMockElement("div");
  secondaryInner.id = "secondary-inner";
  setConnected(secondaryInner, true);

  const video = { currentTime: 0 };
  let runtimeMessagesSent = 0;
  let copiedText = "";
  const localData = { ytdsTranscriptSidebarOpen: true };

  const doc = {
    body: secondaryInner,
    documentElement: secondaryInner,
    createElement: (tag) => makeMockElement(tag),
    createTextNode: (text) => ({ _isText: true, textContent: String(text) }),
    createDocumentFragment: () => ({
      _isFragment: true,
      children: [],
      appendChild(ch) { this.children.push(ch); return ch; }
    }),
    getElementById: (id) => (secondaryInner.children.find((c) => c.id === id) || null),
    querySelector: (sel) => (sel.includes("#secondary-inner") ? secondaryInner : null)
  };

  const context = {
    Map, Set, Math, Number, String, Array, Object, Promise, JSON, Date,
    setTimeout, clearTimeout,
    YTDS_SHARED: shared,
    document: doc,
    location: { href: "https://www.youtube.com/watch?v=abcdefghijk", pathname: "/watch" },
    navigator: {
      clipboard: {
        writeText: async (text) => { copiedText = text; }
      }
    },
    chrome: {
      runtime: { id: "ext-test" },
      storage: {
        local: {
          get: (defaults, cb) => cb({ ...defaults, ...localData }),
          set: (patch) => Object.assign(localData, patch)
        }
      }
    },
    settings: { enabled: true, targetLang: "zh-CN", order: "trans-top" },
    captionSession: {
      currentVideoId: "abcdefghijk",
      cueVideoId: "abcdefghijk",
      cueSourceLang: "en",
      selectedTranslationTrackId: "ai",
      cueList: [
        { start: 0, end: 2500, dur: 2500, text: "First sentence part one" },
        { start: 2500, end: 5000, dur: 2500, text: "part two." },
        { start: 12000, end: 15000, dur: 3000, text: "Pending future line." }
      ],
      sentGroups: [
        { startIdx: 0, endIdx: 0, start: 0, end: 2500, text: "First sentence part one", hardAfter: false, softAfter: false },
        { startIdx: 1, endIdx: 1, start: 2500, end: 5000, text: "part two.", hardAfter: true, softAfter: true },
        { startIdx: 2, endIdx: 2, start: 12000, end: 15000, text: "Pending future line.", hardAfter: true, softAfter: true }
      ],
      transCache: new Map([
        ["abcdefghijk g0", "第一句完整翻译。"],
        ["abcdefghijk g1", "第一句完整翻译。"]
      ]),
      semanticUnitCache: new Map([
        ["abcdefghijk g0", "semantic-0-1"],
        ["abcdefghijk g1", "semantic-0-1"]
      ]),
      semanticSourceCache: new Map([
        ["abcdefghijk g0", "First sentence part one part two."],
        ["abcdefghijk g1", "First sentence part one part two."]
      ]),
      videoMetadata: {
        videoId: "abcdefghijk",
        channelId: "UC1234567890abcdef",
        channelName: "Tech Talks",
        title: "Architecture Deep Dive",
        description: "",
        chapters: [{ startMs: 0, title: "Opening" }]
      }
    },
    groupKey: (g) => `abcdefghijk g${g}`,
    mergeCueTexts: (parts) => parts.map((p) => p.text).join(" "),
    manualTranslationSelected: () => false,
    manualTranslationTextAt: () => "",
    videoTitle: () => "Architecture Deep Dive",
    extensionContextAlive: () => true,
    getVideo: () => video,
    videoIdFromLocation: () => "abcdefghijk",
    sendRuntimeMessage: () => { runtimeMessagesSent++; return true; },
    t: (_k, fb) => fb
  };

  vm.createContext(context);
  loadTsModulesInVm(context, ["content/transcript-sidebar.ts"]);

  const entries = context.buildSessionTranscriptEntries();
  assert.equal(entries.length, 2, "committed multi-atom semantic unit collapses into one row plus untranslated tail");
  assert.equal(entries[0].id, "semantic-0-1");
  assert.equal(entries[0].startMs, 0);
  assert.equal(entries[0].endMs, 5000);
  assert.equal(entries[0].translation, "第一句完整翻译。");
  assert.equal(entries[0].translated, true);
  assert.equal(entries[1].translated, false);
  assert.equal(entries[1].source, "Pending future line.");

  const root = context.ensureTranscriptSidebar();
  assert.ok(root, "sidebar mounted into #secondary-inner");
  assert.equal(secondaryInner.children[0], root);
  assert.equal(runtimeMessagesSent, 0, "sidebar must incur zero extra API / runtime calls");

  // Highlight active row on playback tick.
  context.syncTranscriptPlayback(1200, 0);
  let rows = root.querySelectorAll(".ytds-ts-item");
  assert.equal(rows.length, 2);
  assert.equal(rows[0].classList.contains("ytds-ts-active"), true);
  assert.equal(rows[1].classList.contains("ytds-ts-active"), false);

  // Clicking any sentence seeks the video to its exact timestamp.
  rows[1].click();
  assert.equal(video.currentTime, 12);
  assert.equal(rows[1].classList.contains("ytds-ts-active"), true);

  // Full-video bilingual search filters rows and highlights with <mark>.
  const searchInput = root.querySelectorAll(".ytds-ts-search")[0];
  searchInput.value = "完整翻译";
  searchInput.dispatchEvent({ type: "input" });
  rows = root.querySelectorAll(".ytds-ts-item");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].querySelectorAll(".ytds-ts-hl").length, 1);

  // One-click Markdown copy exports filtered entries with clickable YouTube links.
  const copied = await context.copyTranscriptMarkdown();
  assert.equal(copied, true);
  assert.match(copiedText, /# Architecture Deep Dive/);
  assert.match(copiedText, /Filter: `完整翻译`/);
  assert.match(copiedText, /https:\/\/www\.youtube\.com\/watch\?v=abcdefghijk&t=0s/);
  assert.match(copiedText, /第一句完整翻译。/);
  assert.equal(runtimeMessagesSent, 0);

  // Collapse toggles state & persists preference.
  const headerBtn = root.querySelectorAll(".ytds-ts-header")[0];
  headerBtn.click();
  assert.equal(localData.ytdsTranscriptSidebarOpen, false);
  assert.equal(headerBtn.getAttribute("aria-expanded"), "false");

  // Clean teardown removes the DOM node.
  context.removeTranscriptSidebar();
  assert.equal(secondaryInner.children.length, 0);
});

test("sidebar skips hidden #secondary-inner duplicates and mounts into the visible right column", () => {
  const hiddenWrap = makeMockElement("div");
  hiddenWrap.hidden = true;
  const hiddenSecondary = makeMockElement("div");
  hiddenSecondary.id = "secondary-inner";
  hiddenSecondary.closest = (sel) => (sel === "[hidden]" ? hiddenWrap : null);
  hiddenSecondary.getBoundingClientRect = () => ({ width: 0, height: 0 });
  setConnected(hiddenSecondary, true);

  const visibleSecondary = makeMockElement("div");
  visibleSecondary.id = "secondary-inner";
  visibleSecondary.closest = () => null;
  visibleSecondary.getBoundingClientRect = () => ({ width: 402, height: 800 });
  setConnected(visibleSecondary, true);

  const doc = {
    body: visibleSecondary,
    documentElement: visibleSecondary,
    createElement: (tag) => makeMockElement(tag),
    createTextNode: (text) => ({ _isText: true, textContent: String(text) }),
    createDocumentFragment: () => ({
      _isFragment: true,
      children: [],
      appendChild(ch) { this.children.push(ch); return ch; }
    }),
    getElementById: () => null,
    querySelector: (sel) => (sel.includes("secondary") ? hiddenSecondary : null),
    querySelectorAll: (sel) => (sel.includes("secondary") ? [hiddenSecondary, visibleSecondary] : [])
  };

  const context = {
    Map, Set, Math, Number, String, Array, Object, Promise, JSON, Date,
    setTimeout, clearTimeout,
    YTDS_SHARED: shared,
    document: doc,
    location: { href: "https://www.youtube.com/watch?v=abcdefghijk", pathname: "/watch" },
    chrome: {
      runtime: { id: "ext-test" },
      storage: {
        local: {
          get: (defaults, cb) => cb({ ...defaults }),
          set: () => {}
        }
      }
    },
    settings: { enabled: true, targetLang: "zh-CN", order: "trans-top" },
    captionSession: {
      currentVideoId: "abcdefghijk",
      cueVideoId: "abcdefghijk",
      cueSourceLang: "en",
      selectedTranslationTrackId: "ai",
      cueList: [],
      sentGroups: [],
      transCache: new Map(),
      semanticUnitCache: new Map(),
      semanticSourceCache: new Map(),
      videoMetadata: null
    },
    groupKey: (g) => `abcdefghijk g${g}`,
    mergeCueTexts: () => "",
    manualTranslationSelected: () => false,
    manualTranslationTextAt: () => "",
    videoTitle: () => "",
    extensionContextAlive: () => true,
    getVideo: () => ({ currentTime: 0 }),
    videoIdFromLocation: () => "abcdefghijk",
    t: (_k, fb) => fb
  };
  vm.createContext(context);
  loadTsModulesInVm(context, ["content/transcript-sidebar.ts"]);

  const root = context.ensureTranscriptSidebar();
  assert.ok(root);
  assert.equal(hiddenSecondary.children.length, 0, "must not mount into a hidden duplicate container");
  assert.equal(visibleSecondary.children[0], root, "must mount at the top of the visible right column");
  assert.equal(root.classList.contains("ytds-ts-open"), true, "sidebar opens by default before user collapses it");
});

test("selecting a word or acronym in the transcript sidebar locks it immediately and triggers AI topic classification", async () => {
  const secondaryInner = makeMockElement("div");
  secondaryInner.id = "secondary-inner";
  secondaryInner.getBoundingClientRect = () => ({ width: 400, height: 800 });
  setConnected(secondaryInner, true);

  const localData = { ytdsTranscriptSidebarOpen: true };
  const sentRuntime = [];
  let refreshArgs = null;

  const doc = {
    body: secondaryInner,
    documentElement: secondaryInner,
    createElement: (tag) => makeMockElement(tag),
    createTextNode: (text) => ({ _isText: true, textContent: String(text) }),
    createDocumentFragment: () => ({
      _isFragment: true,
      children: [],
      appendChild(ch) { this.children.push(ch); return ch; }
    }),
    getElementById: () => null,
    querySelector: (sel) => (sel.includes("secondary") ? secondaryInner : null),
    querySelectorAll: (sel) => (sel.includes("secondary") ? [secondaryInner] : [])
  };

  const context = {
    Map, Set, Math, Number, String, Array, Object, Promise, JSON, Date,
    setTimeout, clearTimeout,
    YTDS_SHARED: shared,
    document: doc,
    location: { href: "https://www.youtube.com/watch?v=abcdefghijk", pathname: "/watch" },
    chrome: {
      runtime: { id: "ext-test" },
      storage: {
        local: {
          get: (defaults, cb) => {
            const out = {};
            for (const [k, fb] of Object.entries(defaults || {})) {
              out[k] = k in localData ? structuredClone(localData[k]) : structuredClone(fb);
            }
            if (typeof cb === "function") { cb(out); return undefined; }
            return Promise.resolve(out);
          },
          set: (patch) => {
            Object.assign(localData, structuredClone(patch));
            return Promise.resolve();
          }
        }
      }
    },
    settings: { enabled: true, targetLang: "zh-CN", order: "trans-top" },
    captionSession: {
      currentVideoId: "abcdefghijk",
      cueVideoId: "abcdefghijk",
      cueSourceLang: "en",
      selectedTranslationTrackId: "ai",
      cueList: [{ start: 0, end: 4000, dur: 4000, text: "Streaming ASR over JSONL saves RPD." }],
      sentGroups: [{ startIdx: 0, endIdx: 0, start: 0, end: 4000, text: "Streaming ASR over JSONL saves RPD.", hardAfter: true }],
      transCache: new Map([["abcdefghijk g0", "流式语音识别通过行协议节省每日请求数。"]]),
      semanticUnitCache: new Map([["abcdefghijk g0", "semantic-0-0"]]),
      semanticSourceCache: new Map([["abcdefghijk g0", "Streaming ASR over JSONL saves RPD."]]),
      channelGlossary: [],
      videoMetadata: {
        videoId: "abcdefghijk",
        channelId: "UCtechDemo001",
        channelName: "Systems Engineering",
        title: "Streaming Subtitles",
        description: "",
        chapters: []
      }
    },
    groupKey: (g) => `abcdefghijk g${g}`,
    mergeCueTexts: (parts) => parts.map((p) => p.text).join(" "),
    manualTranslationSelected: () => false,
    manualTranslationTextAt: () => "",
    ensureDomFallbackVideoMetadata: () => {},
    refreshActiveChannelGlossary: async (cid, reason, opts) => { refreshArgs = { cid, reason, opts }; },
    videoTitle: () => "Streaming Subtitles",
    extensionContextAlive: () => true,
    getVideo: () => ({ currentTime: 0 }),
    videoIdFromLocation: () => "abcdefghijk",
    sendRuntimeMessage: (msg, cb) => {
      sentRuntime.push(msg);
      if (msg.type === "classifyLockedTerm" && typeof cb === "function") {
        cb({ ok: true, scope: "topic", topics: ["LLM"] }, null);
      }
      return true;
    },
    t: (_k, fb) => fb
  };

  vm.createContext(context);
  loadTsModulesInVm(context, ["content/transcript-sidebar.ts"]);

  const root = context.ensureTranscriptSidebar();
  assert.ok(root);

  // Selection cleanup strips surrounding punctuation.
  assert.equal(context.cleanSelectedTranscriptTerm(' "JSONL", '), "JSONL");
  assert.equal(context.cleanSelectedTranscriptTerm("  single leg takedown. "), "single leg takedown");

  // 1) One-click "Keep original" locks RPD => RPD without typing or restarting.
  assert.equal(context.openTranscriptTermLock("(RPD)."), true);
  const keepBtn = root.querySelectorAll(".ytds-ts-term-keep")[0];
  keepBtn.click();
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(localData.aiChannelGlossariesV1.UCtechDemo001.entries[0].source, "RPD");
  assert.equal(localData.aiChannelGlossariesV1.UCtechDemo001.entries[0].target, "RPD");
  assert.equal(localData.aiChannelGlossariesV1.UCtechDemo001.entries[0].origin, "manual");
  assert.equal(localData.aiChannelGlossaryRevision.source, "sidebar-manual");
  assert.deepEqual(JSON.parse(JSON.stringify(refreshArgs)), {
    cid: "UCtechDemo001",
    reason: "sidebar-manual",
    opts: { allowRestart: false }
  });

  // 2) Custom phrase translation locks phrase => target cleanly and dispatches AI topic classification.
  assert.equal(context.openTranscriptTermLock("single leg takedown"), true);
  const ok = await context.lockSelectedTranscriptTerm("single leg takedown", "单腿抱摔");
  assert.equal(ok, true);
  assert.equal(localData.aiChannelGlossariesV1.UCtechDemo001.entries.length, 2);
  assert.equal(sentRuntime.length, 2);
  assert.equal(sentRuntime[0].type, "classifyLockedTerm");
  assert.equal(sentRuntime[0].source, "RPD");
  assert.equal(sentRuntime[0].target, "RPD");
  assert.equal(sentRuntime[1].source, "single leg takedown");
  assert.equal(sentRuntime[1].target, "单腿抱摔");
  assert.match(root.querySelectorAll(".ytds-ts-status")[0].textContent, /LLM/);
});

function makeSimpleSidebarContext(opts = {}) {
  const secondaryInner = makeMockElement("div");
  secondaryInner.id = "secondary-inner";
  secondaryInner.getBoundingClientRect = () => ({ width: 400, height: 800 });
  setConnected(secondaryInner, true);

  const localData = { ytdsTranscriptSidebarOpen: true };
  const doc = {
    body: secondaryInner,
    documentElement: secondaryInner,
    createElement: (tag) => makeMockElement(tag),
    createTextNode: (text) => ({ _isText: true, textContent: String(text) }),
    createDocumentFragment: () => ({
      _isFragment: true,
      children: [],
      appendChild(ch) { this.children.push(ch); return ch; }
    }),
    getElementById: () => null,
    querySelector: (sel) => (sel.includes("secondary") ? secondaryInner : null),
    querySelectorAll: (sel) => (sel.includes("secondary") ? [secondaryInner] : [])
  };
  const win = { addEventListener() {}, removeEventListener() {}, getSelection: () => null };
  const context = {
    Map, Set, Math, Number, String, Array, Object, Promise, JSON, Date,
    setTimeout, clearTimeout,
    YTDS_SHARED: shared,
    document: doc,
    window: win,
    location: { href: "https://www.youtube.com/watch?v=abcdefghijk", pathname: "/watch" },
    chrome: {
      runtime: { id: "ext-test" },
      storage: {
        local: {
          get: (defaults, cb) => {
            const out = {};
            for (const [k, fb] of Object.entries(defaults || {})) {
              out[k] = k in localData ? structuredClone(localData[k]) : structuredClone(fb);
            }
            if (typeof cb === "function") { cb(out); return undefined; }
            return Promise.resolve(out);
          },
          set: (patch) => { Object.assign(localData, structuredClone(patch)); return Promise.resolve(); }
        }
      }
    },
    settings: { enabled: true, targetLang: "zh-CN", order: "trans-top" },
    captionSession: {
      currentVideoId: "abcdefghijk",
      cueVideoId: "abcdefghijk",
      cueSourceLang: "en",
      selectedTranslationTrackId: "ai",
      cueList: [],
      sentGroups: [],
      transCache: new Map(),
      semanticUnitCache: new Map(),
      semanticSourceCache: new Map(),
      channelGlossary: [],
      videoMetadata: { videoId: "abcdefghijk", channelId: "UC1", channelName: "Ch", title: "T", description: "", chapters: [] }
    },
    groupKey: (g) => `abcdefghijk g${g}`,
    mergeCueTexts: (parts) => parts.map((p) => p.text).join(" "),
    manualTranslationSelected: () => false,
    manualTranslationTextAt: () => "",
    videoTitle: () => "T",
    extensionContextAlive: () => true,
    getVideo: () => opts.video || { currentTime: 0, paused: true, play() {} },
    videoIdFromLocation: () => "abcdefghijk",
    t: (_k, fb) => fb
  };
  vm.createContext(context);
  return { context, doc, win };
}

test("transcript sidebar reuses unchanged row DOM nodes and defers destructive repaints during active text selection", async () => {
  let selectionInsideList = false;
  const { context, doc, win } = makeSimpleSidebarContext({
    video: { currentTime: 0.5, paused: false, play() {} }
  });
  context.captionSession.cueList = [
    { start: 0, end: 2000, dur: 2000, text: "Hello world." },
    { start: 2000, end: 4000, dur: 2000, text: "Second sentence." }
  ];
  context.captionSession.sentGroups = [
    { startIdx: 0, endIdx: 0, start: 0, end: 2000, text: "Hello world.", hardAfter: true },
    { startIdx: 1, endIdx: 1, start: 2000, end: 4000, text: "Second sentence.", hardAfter: true }
  ];
  loadTsModulesInVm(context, ["content/transcript-sidebar.ts"]);

  const root = context.ensureTranscriptSidebar();
  await Promise.resolve();
  const listEl = root.querySelectorAll(".ytds-ts-list")[0];
  doc.getSelection = () => (selectionInsideList ? {
    isCollapsed: false,
    toString: () => "Hello",
    anchorNode: listEl.children[0],
    focusNode: listEl.children[0]
  } : { isCollapsed: true, toString: () => "", anchorNode: null, focusNode: null });
  win.getSelection = doc.getSelection;

  context.notifyTranscriptDataChanged(true);
  context.syncTranscriptPlayback(500, 0);
  const firstRowRef = listEl.querySelectorAll(".ytds-ts-item")[0];
  const secondRowRef = listEl.querySelectorAll(".ytds-ts-item")[1];
  assert.equal(firstRowRef.dataset.entryId, "raw-0-0");
  assert.equal(firstRowRef.classList.contains("ytds-ts-active"), true);

  // While user holds a text selection inside listEl, repaint is deferred so selection isn't wiped!
  selectionInsideList = true;
  context.captionSession.transCache.set("abcdefghijk g0", "你好世界。");
  context.captionSession.semanticUnitCache.set("abcdefghijk g0", "semantic-0-0");
  context.captionSession.semanticSourceCache.set("abcdefghijk g0", "Hello world.");
  context.notifyTranscriptDataChanged(true);
  assert.equal(listEl.querySelectorAll(".ytds-ts-item")[0], firstRowRef);
  assert.equal(firstRowRef.dataset.entryId, "raw-0-0");

  // Once selection clears, repaint runs: row 1 ("raw-1-1") reuses the exact same DOM node,
  // and active row seamlessly re-resolves from raw-0-0 to semantic-0-0!
  selectionInsideList = false;
  context.notifyTranscriptDataChanged(true);
  const rowsAfter = listEl.querySelectorAll(".ytds-ts-item");
  assert.equal(rowsAfter[0].dataset.entryId, "semantic-0-0");
  assert.equal(rowsAfter[0].classList.contains("ytds-ts-active"), true);
  assert.equal(rowsAfter[1], secondRowRef);
});

test("transcript sidebar virtualizes long transcripts (>300 entries) into a bounded DOM window", async () => {
  const { context } = makeSimpleSidebarContext({
    video: { currentTime: 0, paused: true, play() {} }
  });
  for (let i = 0; i < 360; i++) {
    const start = i * 3000;
    const end = (i + 1) * 3000;
    context.captionSession.cueList.push({ start, end, dur: 3000, text: `Line ${i} source text.` });
    context.captionSession.sentGroups.push({ startIdx: i, endIdx: i, start, end, text: `Line ${i} source text.`, hardAfter: true });
    context.captionSession.transCache.set(`abcdefghijk g${i}`, `第 ${i} 句译文。`);
    context.captionSession.semanticUnitCache.set(`abcdefghijk g${i}`, `semantic-${i}-${i}`);
    context.captionSession.semanticSourceCache.set(`abcdefghijk g${i}`, `Line ${i} source text.`);
  }
  loadTsModulesInVm(context, ["content/transcript-sidebar.ts"]);

  const root = context.ensureTranscriptSidebar();
  await Promise.resolve();
  const listEl = root.querySelectorAll(".ytds-ts-list")[0];
  listEl.clientHeight = 400;
  listEl.scrollTop = 6000;
  context.notifyTranscriptDataChanged(true);

  const renderedRows = listEl.querySelectorAll(".ytds-ts-item");
  assert.ok(renderedRows.length > 0 && renderedRows.length < 120,
    `expected bounded virtualized window, got ${renderedRows.length} rows`);
  const spacers = listEl.querySelectorAll(".ytds-ts-spacer");
  assert.equal(spacers.length, 2);
});
