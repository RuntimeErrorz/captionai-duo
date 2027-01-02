"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { loadShared, loadTsModulesInVm } = require("./helpers");

function transferContext(seed = {}) {
  const sync = structuredClone(seed.sync || {});
  const local = structuredClone(seed.local || {});
  const writes = [];
  let nextId = 0;
  const context = vm.createContext({
    YTDS_SHARED: loadShared(),
    state: {
      targetLang: "zh-CN",
      aiBaseUrl: "https://api.deepseek.com",
      aiModel: "deepseek-v4-flash",
      aiExtraBodyRevision: 0,
      aiContextPast: 1,
      aiContextFuture: 1,
      aiPrefetchBatches: 2
    },
    chrome: {
      storage: {
        sync: {
          async get(defaults) {
            return defaults === null ? structuredClone(sync)
              : { ...defaults, ...structuredClone(sync) };
          },
          async set(patch) {
            writes.push(["sync.set", structuredClone(patch)]);
            Object.assign(sync, structuredClone(patch));
          },
          async remove(keys) {
            writes.push(["sync.remove", structuredClone(keys)]);
            for (const key of [].concat(keys)) delete sync[key];
          }
        },
        local: {
          async get(keys) {
            if (Array.isArray(keys)) {
              return Object.fromEntries(keys.filter((key) => key in local)
                .map((key) => [key, structuredClone(local[key])]));
            }
            return { ...keys, ...structuredClone(local) };
          },
          async set(patch) {
            writes.push(["local.set", structuredClone(patch)]);
            Object.assign(local, structuredClone(patch));
          },
          async remove(keys) {
            writes.push(["local.remove", structuredClone(keys)]);
            for (const key of [].concat(keys)) delete local[key];
          }
        }
      }
    },
    crypto: { randomUUID: () => `generated-${++nextId}` },
    t: (_key, fallback) => fallback,
    structuredClone,
    TextEncoder,
    URL,
    Date,
    Math,
    Set
  });
  loadTsModulesInVm(context, ["popup/ai-profiles.ts", "popup/config-transfer.ts"]);
  return { context, sync, local, writes };
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

const profileStore = {
  activeId: "gemini",
  profiles: [
    {
      id: "deepseek",
      name: "DeepSeek",
      targetLang: "zh-CN",
      baseUrl: "https://api.deepseek.com",
      model: "deepseek-v4-flash",
      thinking: "high",
      apiKey: "deepseek-secret",
      extraBody: "{}",
      contextPast: 1,
      contextFuture: 1,
      prefetchBatches: 2
    },
    {
      id: "gemini",
      name: "Gemini",
      targetLang: "ja",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      model: "gemini-flash",
      apiKey: "gemini-secret",
      extraBody: "{\"reasoning_effort\":\"low\"}",
      requestItems: 192,
      rateLimitRpm: 15,
      maxConcurrency: 3,
      contextPast: 3,
      contextFuture: 4,
      prefetchBatches: 5
    }
  ]
};

test("configuration backup round-trips settings, profiles, and API keys", () => {
  const { context } = transferContext();
  context.syncSeed = {
    ...loadShared().DEFAULTS,
    enabled: false,
    targetLang: "ja",
    rowGap: 17,
    aiExtraBodyRevision: 8,
    aiThinking: "max"
  };
  context.localSeed = {
    aiApiKeys: { deepseek: "deepseek-secret", "https://google.example": "gemini-secret" },
    aiExtraBodyProfiles: { "scope:one": "{\"temperature\":0.4}" },
    aiConfigProfileStoreV1: profileStore
  };
  const backup = vm.runInContext(
    "createConfigBackup(syncSeed, localSeed, Date.UTC(2026, 6, 23))", context
  );
  context.serialized = JSON.stringify(backup);
  const restored = vm.runInContext("parseConfigBackupText(serialized)", context);

  assert.equal(restored.format, "captionai-duo-settings");
  assert.equal(restored.version, 1);
  assert.equal(restored.settings.enabled, false);
  assert.equal(restored.settings.targetLang, "ja");
  assert.equal(restored.settings.aiRequestItems, 192);
  assert.equal(restored.settings.aiRateLimitRpm, 15);
  assert.equal(restored.settings.aiMaxConcurrency, 3);
  assert.equal("aiContextPast" in restored.settings, false);
  assert.equal("aiContextFuture" in restored.settings, false);
  assert.equal("aiPrefetchBatches" in restored.settings, false);
  assert.equal(restored.settings.rowGap, 17);
  assert.equal("aiThinking" in restored.settings, false);
  assert.equal(restored.local.aiApiKeys.deepseek, "deepseek-secret");
  assert.equal(restored.local.aiConfigProfileStoreV1.activeId, "gemini");
  assert.equal(
    restored.local.aiConfigProfileStoreV1.profiles[1].targetLang, "ja"
  );
  assert.equal("thinking" in restored.local.aiConfigProfileStoreV1.profiles[0], false);
  assert.equal("contextPast" in restored.local.aiConfigProfileStoreV1.profiles[1], false);
  assert.equal("contextFuture" in restored.local.aiConfigProfileStoreV1.profiles[1], false);
  assert.equal("prefetchBatches" in restored.local.aiConfigProfileStoreV1.profiles[1], false);
  assert.deepEqual(
    plain(restored.local.aiConfigProfileStoreV1.profiles.map((profile) => profile.apiKey)),
    ["deepseek-secret", "gemini-secret"]
  );
});

test("restore allow-lists storage fields and emits one newer configuration revision", async () => {
  const { context, sync, local, writes } = transferContext({
    sync: { aiExtraBodyRevision: 12, unrelatedSyncData: "keep" },
    local: { unrelatedLocalData: "keep" }
  });
  context.backup = vm.runInContext(`createConfigBackup({
    ...YTDS_SHARED.DEFAULTS,
    targetLang: "ko",
    aiExtraBodyRevision: 3
  }, {
    aiApiKeys: { deepseek: "restored-secret" },
    aiExtraBodyProfiles: {},
    aiConfigProfileStoreV1: ${JSON.stringify(profileStore)}
  }, Date.UTC(2026, 6, 23))`, context);
  context.backup.local.untrusted = { injected: true };
  context.backup.settings.untrusted = "injected";

  await vm.runInContext("restoreConfigBackup(backup)", context);

  assert.equal(sync.targetLang, "ja");
  assert.equal(sync.aiRequestItems, 192);
  assert.equal(sync.aiRateLimitRpm, 15);
  assert.equal(sync.aiMaxConcurrency, 3);
  assert.equal("aiContextPast" in sync, false);
  assert.equal("aiContextFuture" in sync, false);
  assert.equal("aiPrefetchBatches" in sync, false);
  assert.equal(sync.aiExtraBodyRevision, 13);
  assert.equal(sync.untrusted, undefined);
  assert.equal(sync.unrelatedSyncData, "keep");
  assert.equal(local.aiApiKeys.deepseek, "restored-secret");
  assert.equal(local.untrusted, undefined);
  assert.equal(local.unrelatedLocalData, "keep");
  assert.equal(writes.filter(([kind]) => kind === "sync.set").length, 1);
});

test("invalid backup is rejected before storage is changed", async () => {
  const { context, writes } = transferContext();
  context.invalid = {
    format: "some-other-extension",
    version: 1,
    settings: {},
    local: { aiConfigProfileStoreV1: profileStore }
  };
  await assert.rejects(
    vm.runInContext("restoreConfigBackup(invalid)", context),
    /unsupported-backup/
  );
  assert.deepEqual(writes, []);
});

test("popup onImportConfigFile applies profiles and sync settings without deadlocking the mutation queue", async () => {
  const shared = loadShared();
  const sync = { ...shared.DEFAULTS, aiExtraBodyRevision: 1 };
  const local = { aiApiKeys: {}, aiExtraBodyProfiles: {} };
  let bindCount = 0;
  let clearedSession = 0;
  const elements = {
    exportConfig: { disabled: false },
    importConfig: { disabled: false },
    reset: { disabled: false },
    configMsg: {
      textContent: "",
      hidden: true,
      classes: new Set(),
      classList: {
        add(...names) { for (const n of names) elements.configMsg.classes.add(n); },
        remove(...names) { for (const n of names) elements.configMsg.classes.delete(n); }
      }
    },
    aiApiKey: { value: "", type: "text" },
    aiExtraBody: { value: "", setAttribute() {} },
    toggleApiKey: { textContent: "" },
    aiProfileSelectButton: { disabled: false },
    aiProfileSelectLabel: { textContent: "" },
    aiProfileMenu: { hidden: true, innerHTML: "" }
  };
  const context = vm.createContext({
    YTDS_SHARED: shared,
    state: { ...shared.DEFAULTS },
    chrome: {
      storage: {
        sync: {
          async get(keys) {
            if (!keys) return structuredClone(sync);
            const out = {};
            for (const [k, fb] of Object.entries(keys)) {
              out[k] = k in sync ? structuredClone(sync[k]) : structuredClone(fb);
            }
            return out;
          },
          async set(patch) { Object.assign(sync, structuredClone(patch)); }
        },
        local: {
          async get(keys) {
            if (Array.isArray(keys)) {
              const out = {};
              for (const k of keys) if (k in local) out[k] = structuredClone(local[k]);
              return out;
            }
            const out = {};
            for (const [k, fb] of Object.entries(keys || {})) {
              out[k] = k in local ? structuredClone(local[k]) : structuredClone(fb);
            }
            return out;
          },
          async set(patch) { Object.assign(local, structuredClone(patch)); }
        }
      }
    },
    $: (id) => elements[id] || null,
    t: (_key, fallback) => fallback,
    confirm: () => true,
    bindUI: () => { bindCount++; },
    setAiProfileMenuOpen: () => {},
    paintAiConfigProfileManager: () => {},
    clearAiSessionStatus: async () => { clearedSession++; },
    refreshEngineStatus: async () => {},
    cancelPendingSyncPatch: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    crypto: { randomUUID: () => "generated-id" },
    Intl,
    TextEncoder,
    structuredClone,
    URL,
    Date,
    Math,
    Set,
    Promise
  });
  loadTsModulesInVm(context, ["popup/ai-profiles.ts", "popup/config-transfer.ts", "popup/tools.ts"]);

  const backupJson = JSON.stringify({
    format: "captionai-duo-settings",
    version: 1,
    exportedAt: "2026-12-29T17:54:31.389Z",
    settings: {
      ...shared.DEFAULTS,
      aiBaseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      aiModel: "gemini-3.5-flash-lite",
      aiPrefetchBatches: 1,
      aiRequestItems: 320,
      aiRateLimitRpm: 15,
      aiMaxConcurrency: 4,
      origSize: 29,
      transSize: 30
    },
    local: {
      aiApiKeys: {
        "custom:https://generativelanguage.googleapis.com/v1beta/openai": "test-gemini-key",
        deepseek: "test-deepseek-key"
      },
      aiExtraBodyProfiles: {
        '["https://generativelanguage.googleapis.com/v1beta/openai","gemini-3.5-flash-lite"]':
          '{"reasoning_effort":"minimal"}'
      },
      aiConfigProfileStoreV1: {
        activeId: "p-gemini",
        profiles: [
          {
            id: "p-gemini",
            name: "gemini-3.5-fl",
            targetLang: "zh-CN",
            baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
            model: "gemini-3.5-flash-lite",
            apiKey: "test-gemini-key",
            extraBody: '{"reasoning_effort":"minimal"}',
            contextPast: 1,
            contextFuture: 1,
            prefetchBatches: 1,
            requestItems: 320,
            rateLimitRpm: 15,
            maxConcurrency: 4
          },
          {
            id: "p-deepseek",
            name: "deepseek-flash",
            targetLang: "zh-CN",
            baseUrl: "https://api.deepseek.com",
            model: "deepseek-v4-flash",
            apiKey: "test-deepseek-key",
            extraBody: '{"thinking":{"type":"disabled"}}',
            contextPast: 1,
            contextFuture: 1,
            prefetchBatches: 5,
            requestItems: 320,
            rateLimitRpm: 0,
            maxConcurrency: 4
          }
        ]
      }
    }
  });

  const input = {
    value: "C:\\fakepath\\backup.json",
    files: [{ size: backupJson.length, text: async () => backupJson }]
  };
  await Promise.race([
    context.onImportConfigFile({ currentTarget: input }),
    new Promise((_, reject) => setTimeout(() => reject(new Error("onImportConfigFile deadlocked")), 1000))
  ]);

  assert.equal(elements.configMsg.classes.has("ok"), true, elements.configMsg.textContent);
  assert.equal(sync.aiBaseUrl, "https://generativelanguage.googleapis.com/v1beta/openai");
  assert.equal(sync.aiModel, "gemini-3.5-flash-lite");
  assert.equal(sync.aiRateLimitRpm, 15);
  assert.equal("aiPrefetchBatches" in sync, false);
  assert.equal(sync.origSize, 29);
  assert.equal(sync.transSize, 30);
  assert.equal(local.aiConfigProfileStoreV1.activeId, "p-gemini");
  assert.equal(local.aiConfigProfileStoreV1.profiles.length, 2);
  assert.equal(elements.aiApiKey.value, "test-gemini-key");
  assert.equal(elements.aiApiKey.type, "password");
  assert.deepEqual(JSON.parse(elements.aiExtraBody.value), { reasoning_effort: "minimal" });
  assert.equal(bindCount, 1);
  assert.equal(clearedSession, 1);
  assert.equal(elements.importConfig.disabled, false);

  // Subsequent serialized profile switches must not hang behind the import.
  await Promise.race([
    context.switchAiConfigProfile("p-deepseek"),
    new Promise((_, reject) => setTimeout(() => reject(new Error("post-import switch deadlocked")), 1000))
  ]);
  assert.equal(sync.aiBaseUrl, "https://api.deepseek.com");
  assert.equal(sync.aiModel, "deepseek-v4-flash");
  assert.equal(elements.aiApiKey.value, "test-deepseek-key");
});
