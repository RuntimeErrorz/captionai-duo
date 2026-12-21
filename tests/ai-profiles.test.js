"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { loadShared } = require("./helpers");

const root = path.resolve(__dirname, "..");
const source = fs.readFileSync(path.join(root, "popup/ai-profiles.js"), "utf8");

function profileContext(localSeed = {}) {
  const local = structuredClone(localSeed);
  const syncWrites = [];
  const context = vm.createContext({
    YTDS_SHARED: loadShared(),
    state: {
      targetLang: "zh-CN",
      aiBaseUrl: "https://api.deepseek.com",
      aiModel: "deepseek-v4-flash",
      aiExtraBodyRevision: 4,
      aiContextPast: 1,
      aiContextFuture: 1,
      aiPrefetchBatches: 2
    },
    chrome: {
      storage: {
        local: {
          async get(defaults) { return { ...defaults, ...structuredClone(local) }; },
          async set(patch) { Object.assign(local, structuredClone(patch)); },
          async remove(keys) { for (const key of keys) delete local[key]; }
        },
        sync: {
          async set(patch) { syncWrites.push(structuredClone(patch)); }
        }
      }
    },
    crypto: { randomUUID: () => "generated-id" },
    t: (_key, fallback) => fallback,
    structuredClone,
    URL,
    Date,
    Math
  });
  vm.runInContext(source, context, { filename: "popup/ai-profiles.js" });
  return { context, local, syncWrites };
}

test("configuration profiles normalize every model setting", () => {
  const { context } = profileContext();
  const profile = vm.runInContext(`normalizeAiConfigProfile({
    id: "gemini-free",
    targetLang: "ja",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/",
    model: "gemini-3.1-flash-lite-preview",
    thinking: "max",
    apiKey: "gemini-secret",
    extraBody: '{"reasoning_effort":"low"}',
    contextPast: 3,
    contextFuture: 4,
    prefetchBatches: 5
  }, 0)`, context);
  assert.equal(profile.name, "Gemini");
  assert.equal(profile.targetLang, "ja");
  assert.equal(profile.baseUrl, "https://generativelanguage.googleapis.com/v1beta/openai");
  assert.equal("thinking" in profile, false);
  assert.equal(profile.apiKey, "gemini-secret");
  assert.equal(profile.extraBody, '{"reasoning_effort":"low"}');
  assert.equal(profile.contextPast, 3);
  assert.equal(profile.contextFuture, 4);
  assert.equal(profile.prefetchBatches, 5);
});

test("switching a profile materializes secrets locally and emits one unified revision", async () => {
  const { context, local, syncWrites } = profileContext({
    aiApiKeys: { deepseek: "old-key" },
    aiExtraBodyProfiles: {}
  });
  context.profile = {
    id: "gemini-free",
    name: "Gemini free",
    targetLang: "ko",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    model: "gemini-3.1-flash-lite-preview",
    apiKey: "gemini-secret",
    extraBody: '{"reasoning_effort":"low"}',
    contextPast: 3,
    contextFuture: 4,
    prefetchBatches: 5
  };
  await vm.runInContext("materializeAiConfigProfile(profile, true)", context);

  const credentialScope = loadShared().aiCredentialScope(context.profile.baseUrl);
  const requestScope = loadShared().aiRequestProfileScope(
    context.profile.baseUrl, context.profile.model
  );
  assert.equal(local.aiApiKeys[credentialScope], "gemini-secret");
  assert.equal(local.aiExtraBodyProfiles[requestScope], '{"reasoning_effort":"low"}');
  assert.equal(syncWrites.length, 1);
  assert.deepEqual(Object.keys(syncWrites[0]).sort(), [
    "aiBaseUrl", "aiContextFuture", "aiContextPast", "aiExtraBodyRevision", "aiMaxConcurrency",
    "aiModel", "aiPrefetchBatches", "aiRateLimitRpm", "aiRequestItems", "targetLang"
  ]);
  assert.equal(syncWrites[0].aiExtraBodyRevision, 5);
  assert.equal(syncWrites[0].targetLang, "ko");
  assert.equal(syncWrites[0].aiContextPast, 3);
  assert.equal(syncWrites[0].aiContextFuture, 4);
  assert.equal(syncWrites[0].aiPrefetchBatches, 5);
  assert.equal(JSON.stringify(syncWrites[0]).includes("gemini-secret"), false);
});

test("profile renaming edits and persists the active profile inline", async () => {
  const { context, local } = profileContext();
  let focused = false;
  let selected = false;
  const nodes = {
    aiProfileSelect: { hidden: false },
    aiProfileNameEditor: {
      hidden: true,
      value: "",
      focus() { focused = true; },
      select() { selected = true; }
    },
    newAiProfile: { hidden: false },
    renameAiProfile: { hidden: false, textContent: "" },
    cancelRenameAiProfile: { hidden: true },
    deleteAiProfile: { hidden: false },
    aiProfileSelectValue: { textContent: "" },
    aiProfileMenu: {
      children: [],
      replaceChildren(...children) { this.children = children; }
    }
  };
  context.$ = (id) => nodes[id] || null;
  context.document = {
    createElement() {
      return {
        dataset: {},
        setAttribute() {}
      };
    }
  };
  context.prompt = () => { throw new Error("native prompt must not be used"); };
  vm.runInContext(`aiConfigProfileStore = {
    activeId: "first",
    profiles: [{
      id: "first",
      name: "Original",
      targetLang: "zh-CN",
      baseUrl: "https://api.deepseek.com",
      model: "deepseek-v4-flash",
      apiKey: "",
      extraBody: "{}",
      contextPast: 1,
      contextFuture: 1,
      prefetchBatches: 1
    }]
  }; aiConfigProfileReady = true`, context);

  vm.runInContext("startAiConfigProfileRename()", context);
  assert.equal(nodes.aiProfileSelect.hidden, true);
  assert.equal(nodes.aiProfileNameEditor.hidden, false);
  assert.equal(nodes.newAiProfile.hidden, true);
  assert.equal(nodes.cancelRenameAiProfile.hidden, false);
  assert.equal(nodes.deleteAiProfile.hidden, true);
  assert.equal(nodes.renameAiProfile.textContent, "保存");
  assert.equal(nodes.aiProfileNameEditor.value, "Original");
  assert.equal(focused, true);
  assert.equal(selected, true);

  nodes.aiProfileNameEditor.value = "Renamed";
  await vm.runInContext("finishAiConfigProfileRename(true)", context);

  assert.equal(local.aiConfigProfileStoreV1.profiles[0].name, "Renamed");
  assert.equal(nodes.aiProfileSelect.hidden, false);
  assert.equal(nodes.aiProfileNameEditor.hidden, true);
  assert.equal(nodes.renameAiProfile.textContent, "重命名");
});

test("profile order changes locally without switching the active profile", async () => {
  const { context, local, syncWrites } = profileContext();
  vm.runInContext(`aiConfigProfileStore = {
    activeId: "second",
    profiles: [
      { id: "first", name: "First" },
      { id: "second", name: "Second" },
      { id: "third", name: "Third" }
    ]
  }`, context);

  assert.equal(vm.runInContext('reorderAiConfigProfiles("third", "first")', context), true);
  await vm.runInContext("persistAiConfigProfileStore()", context);

  assert.deepEqual(
    structuredClone(local.aiConfigProfileStoreV1.profiles.map((profile) => profile.id)),
    ["third", "first", "second"]
  );
  assert.equal(local.aiConfigProfileStoreV1.activeId, "second");
  assert.equal(syncWrites.length, 0);
});

test("model configuration Basic/Advanced sub-tabs toggle panels and ARIA state", () => {
  const listeners = {};
  const makeTab = (id, aiTab) => {
    const classes = new Set();
    const attrs = { "aria-selected": "false" };
    return {
      id,
      dataset: { aiTab },
      focused: false,
      focus() { this.focused = true; },
      closest(sel) { return sel === ".tab" ? this : null; },
      classList: {
        toggle(name, force) { if (force) classes.add(name); else classes.delete(name); },
        contains(name) { return classes.has(name); }
      },
      setAttribute(k, v) { attrs[k] = String(v); },
      getAttribute(k) { return attrs[k]; }
    };
  };
  const basicTab = makeTab("aiTabBasic", "basic");
  const advancedTab = makeTab("aiTabAdvanced", "advanced");
  const tabButtons = [basicTab, advancedTab];
  const nodes = {
    aiConfigBasic: { hidden: false },
    aiConfigAdvanced: { hidden: true },
    aiConfigTabs: {
      addEventListener(type, fn) { listeners[type] = fn; },
      querySelectorAll(sel) { return sel === ".tab" ? tabButtons : []; }
    }
  };
  const context = {
    YTDS_SHARED: loadShared(),
    state: {},
    chrome: {},
    document: {
      activeElement: basicTab,
      querySelectorAll(sel) { return sel === "#aiConfigTabs .tab" ? tabButtons : []; }
    },
    $: (id) => nodes[id] || null
  };
  vm.createContext(context);
  vm.runInContext(
    fs.readFileSync(path.join(__dirname, "..", "popup", "ai-controls.js"), "utf8"),
    context,
    { filename: "popup/ai-controls.js" }
  );

  vm.runInContext("wireAiConfigTabs()", context);
  assert.equal(nodes.aiConfigBasic.hidden, false);
  assert.equal(nodes.aiConfigAdvanced.hidden, true);
  assert.equal(basicTab.getAttribute("aria-selected"), "true");
  assert.equal(advancedTab.getAttribute("aria-selected"), "false");

  listeners.click({ target: advancedTab });
  assert.equal(nodes.aiConfigBasic.hidden, true);
  assert.equal(nodes.aiConfigAdvanced.hidden, false);
  assert.equal(basicTab.classList.contains("on"), false);
  assert.equal(advancedTab.classList.contains("on"), true);
  assert.equal(advancedTab.getAttribute("aria-selected"), "true");

  context.document.activeElement = advancedTab;
  let prevented = false;
  listeners.keydown({ key: "ArrowLeft", preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(basicTab.focused, true);
  assert.equal(nodes.aiConfigBasic.hidden, false);
  assert.equal(nodes.aiConfigAdvanced.hidden, true);
});
