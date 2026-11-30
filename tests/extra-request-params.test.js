"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { loadShared } = require("./helpers");

const shared = loadShared();
const root = path.resolve(__dirname, "..");
const stateSource = fs.readFileSync(path.join(root, "background/state.js"), "utf8");

test("extra request profiles are scoped by normalized Base URL and model", () => {
  assert.equal(
    shared.aiRequestProfileScope("https://gateway.example/v1/", " model-a "),
    '["https://gateway.example/v1","model-a"]'
  );
  assert.notEqual(
    shared.aiRequestProfileScope("https://gateway.example/v1", "model-a"),
    shared.aiRequestProfileScope("https://gateway.example/v1", "model-b")
  );
});

test("extra request JSON is canonicalized without losing nested provider options", () => {
  const parsed = shared.parseAiExtraBody(
    '{"top_p":0.8,"enable_thinking":false,"provider":{"route":["fast",2]}}'
  );
  assert.equal(parsed.ok, true);
  assert.equal(
    parsed.canonical,
    '{"enable_thinking":false,"provider":{"route":["fast",2]},"top_p":0.8}'
  );
  assert.deepEqual(JSON.parse(parsed.canonical), {
    enable_thinking: false,
    provider: { route: ["fast", 2] },
    top_p: 0.8
  });
});

test("extra request JSON rejects invalid roots, unsafe keys and core protocol fields", () => {
  assert.equal(shared.parseAiExtraBody("not json").error, "invalidJson");
  assert.equal(shared.parseAiExtraBody("[]").error, "rootObject");
  assert.equal(shared.parseAiExtraBody('{"model":"other"}').error, "reservedKey");
  assert.equal(shared.parseAiExtraBody('{"messages":[]}').error, "reservedKey");
  assert.equal(
    shared.parseAiExtraBody('{"provider":{"__proto__":{"polluted":true}}}').error,
    "forbiddenKey"
  );
});

test("compatible requests merge provider options while preserving the subtitle transport", () => {
  const messages = [{ role: "user", content: "translate" }];
  const body = shared.aiChatCompletionBody({
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    model: "qwen-flash",
    extraBody: {
      enable_thinking: false,
      temperature: 0.05,
      stream_options: { include_usage: true }
    }
  }, messages, 777, 0.2, { jsonLines: true });

  assert.equal(body.enable_thinking, false);
  assert.equal(body.temperature, 0.05);
  assert.equal(JSON.stringify(body.stream_options), '{"include_usage":true}');
  assert.equal(body.model, "qwen-flash");
  assert.equal(body.max_tokens, 777);
  assert.equal(body.stream, true);
  assert.deepEqual(body.messages, messages);
});

test("invalid programmatic extra parameters cannot replace protected fields", () => {
  const messages = [{ role: "user", content: "safe" }];
  const body = shared.aiChatCompletionBody({
    baseUrl: "https://gateway.example/v1",
    model: "expected",
    extraBody: { model: "wrong", stream: false, temperature: 0.1 }
  }, messages, 321, 0.2, { jsonLines: true });

  assert.equal(body.model, "expected");
  assert.equal(body.stream, true);
  assert.equal(body.max_tokens, 321);
  assert.deepEqual(body.messages, messages);
  // The whole invalid object is rejected instead of partially applying a
  // configuration the user did not save.
  assert.equal(body.temperature, 0.2);
});

test("background configuration loads the profile for the exact API URL and model", async () => {
  const baseUrl = "https://dashscope.aliyuncs.com/compatible-mode/v1";
  const model = "qwen-flash";
  const scope = shared.aiRequestProfileScope(baseUrl, model);
  const context = {
    YTDS_SHARED: shared,
    chrome: { storage: {
      sync: { get: async () => ({ aiBaseUrl: baseUrl, aiModel: model }) },
      local: { get: async () => ({
        aiExtraBodyProfiles: { [scope]: '{"enable_thinking":false}' }
      }) }
    } }
  };
  vm.createContext(context);
  vm.runInContext(
    fs.readFileSync(path.join(root, "background/http.js"), "utf8"),
    context,
    { filename: "background/http.js" }
  );
  const config = await vm.runInContext("getAiConfig()", context);
  assert.equal(config.extraBodyCanonical, '{"enable_thinking":false}');
  assert.equal(config.extraBody.enable_thinking, false);
});

test("saving extra parameters stores canonical JSON locally and bumps the sync revision", async () => {
  const local = { aiExtraBodyProfiles: {}, aiConfigProfileStoreV1: null };
  const syncKeys = [];
  const input = { value: "", setAttribute() {} };
  const msg = { textContent: "", hidden: true, classList: { toggle() {} } };
  const context = {
    YTDS_SHARED: shared,
    state: {
      targetLang: "zh-CN",
      aiBaseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      aiModel: "qwen-flash",
      aiExtraBodyRevision: 2
    },
    $: (id) => (id === "aiExtraBody" ? input : id === "aiExtraBodyMsg" ? msg : null),
    t: (_key, fallback) => fallback,
    setKey: (key, value) => { context.state[key] = value; syncKeys.push([key, value]); },
    chrome: {
      storage: {
        local: {
          async get(defaults) { return { ...defaults, ...structuredClone(local) }; },
          async set(patch) { Object.assign(local, structuredClone(patch)); }
        }
      }
    },
    URL, Date, Math
  };
  vm.createContext(context);
  vm.runInContext(
    fs.readFileSync(path.join(root, "popup/ai-profiles.js"), "utf8"),
    context,
    { filename: "popup/ai-profiles.js" }
  );
  const ok = await vm.runInContext(
    'persistCurrentAiExtraBody(\'{"temperature": 0.1, "enable_thinking": false}\')',
    context
  );
  assert.equal(ok, true);
  const scope = shared.aiRequestProfileScope(context.state.aiBaseUrl, context.state.aiModel);
  assert.equal(
    local.aiExtraBodyProfiles[scope],
    '{"enable_thinking":false,"temperature":0.1}'
  );
  assert.deepEqual(syncKeys, [["aiExtraBodyRevision", 3]]);
});

test("response cache identity follows the model-visible prompt, not transport metadata", () => {
  const storage = { get: async () => ({}), set: async () => {} };
  const context = {
    YTDS_SHARED: shared,
    chrome: {
      runtime: { getManifest: () => ({ version: "test" }) },
      storage: {
        session: storage,
        local: storage,
        onChanged: { addListener: () => {} }
      }
    }
  };
  vm.createContext(context);
  vm.runInContext(stateSource, context, { filename: "background/state.js" });
  const cacheId = vm.runInContext("aiResponseCacheId", context);
  const config = {
    endpoint: "https://api.deepseek.com/chat/completions",
    model: "deepseek-v4-flash",
    extraBodyCanonical: "{}",
    contextPast: 1,
    contextFuture: 1
  };
  const items = [{
    id: "0", cueId: "cue-a", text: "Hello", startMs: 0, endMs: 500,
    pauseAfterMs: 0, softAfter: false, hardAfter: false
  }];
  const contextBefore = [{ id: "c0", text: "Prior", temporal: "past" }];
  const contextAfter = [{ id: "c1", text: "Next", temporal: "future" }];
  const samePromptItems = [{
    ...items[0], cueId: "cue-b", startMs: 120, endMs: 800
  }];
  const samePromptContext = [
    { id: "c0", text: "  Prior  ", temporal: "future" }
  ];

  assert.equal(
    cacheId(config, items, "zh-CN", "en", contextBefore, contextAfter),
    cacheId(config, samePromptItems, "zh-CN", "en", samePromptContext, contextAfter)
  );
  assert.notEqual(
    cacheId(config, items, "zh-CN", "en", contextBefore, contextAfter),
    cacheId(config, [{ ...items[0], id: "1" }], "zh-CN", "en", contextBefore, contextAfter)
  );
  assert.notEqual(
    cacheId(config, items, "zh-CN", "en", contextBefore, contextAfter),
    cacheId(config, [{ ...items[0], text: "Goodbye" }], "zh-CN", "en", contextBefore, contextAfter)
  );
});
