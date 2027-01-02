"use strict";

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");

const SHARED_FILES = Object.freeze([
  "shared/types.ts",
  "shared/youtube-url.ts",
  "shared/diagnostics.ts",
  "shared/core.ts",
  "shared/cues.ts",
  "shared/commit-state.ts",
  "shared/schedule.ts",
  "shared/jsonl.ts",
  "shared/translation.ts",
  "shared/translation-jsonl.ts",
  "shared/alignment.ts",
  "shared/display.ts",
  "shared/stream.ts",
  "shared/video-metadata.ts",
  "shared/glossary.ts",
  "shared/context-metadata.ts",
  "shared/transcript.ts",
  "shared/index.ts"
]);

const CONTENT_FILES = Object.freeze([
  "content/types.ts",
  "content/dom-hooks.ts",
  "content/session-state.ts",
  "content/overlay.ts",
  "content/state-ui.ts",
  "content/watch-host.ts",
  "content/cue-recovery.ts",
  "content/player-toggle.ts",
  "content/diagnostics.ts",
  "content/session.ts",
  "content/channel-glossary.ts",
  "content/semantic-policy.ts",
  "content/cue-playback.ts",
  "content/display.ts",
  "content/semantic-requests.ts",
  "content/semantic-results.ts",
  "content/semantic-lookahead.ts",
  "content/semantic-progress.ts",
  "content/semantic.ts",
  "content/semantic-retranslate.ts",
  "content/translation-ledger.ts",
  "content/transcript-data.ts",
  "content/transcript-sidebar-dom.ts",
  "content/transcript-sidebar.ts",
  "content/cue-indicator.ts",
  "content/export.ts",
  "content/bridge.ts",
  "content/lifecycle.ts",
  "content/index.ts",
  "content/sim-entry.ts"
]);

const BACKGROUND_FILES = Object.freeze([
  "background/types.ts",
  "background/diagnostics-store.ts",
  "background/token-usage.ts",
  "background/ledger.ts",
  "background/state.ts",
  "background/network.ts",
  "background/rate-limit.ts",
  "background/provider-adapters.ts",
  "background/sse.ts",
  "background/http.ts",
  "background/jsonl-observer.ts",
  "background/translation.ts",
  "background/glossary.ts",
  "background/messages.ts",
  "background/index.ts",
  "background/sim-entry.ts"
]);

const POPUP_FILES = Object.freeze([
  "popup/state.ts",
  "popup/ai-profiles.ts",
  "popup/profile-menu.ts",
  "popup/config-transfer.ts",
  "popup/ai-controls.ts",
  "popup/channel-glossary.ts",
  "popup/tools.ts",
  "popup/index.ts"
]);

// The MAIN world shares the page's JS realm; it bundles only youtube-url from shared/.
const MAIN_SHARED_FILES = Object.freeze([
  "shared/youtube-url.ts"
]);

const MAIN_FILES = Object.freeze([
  "inject/player-adapter.ts",
  "inject/caption-tracks.ts",
  "inject/video-metadata.ts",
  "inject/track-transport.ts",
  "inject/translation-track.ts",
  "inject/network-hooks.ts",
  "inject/player-session.ts",
  "inject/source-track.ts",
  "inject/index.ts"
]);

const RUNTIME_FILES = Object.freeze([
  ...SHARED_FILES,
  ...MAIN_FILES,
  ...CONTENT_FILES,
  ...BACKGROUND_FILES,
  ...POPUP_FILES
]);

const cjsCache = new Map();

function normalizeRel(file) {
  return String(file || "").replace(/\\/g, "/").replace(/^\.\//, "");
}

function transformFileToCjs(relFile, customSource) {
  const rel = normalizeRel(relFile);
  if (customSource == null && cjsCache.has(rel)) return cjsCache.get(rel);
  const fullPath = path.join(ROOT, rel);
  const source = customSource != null ? String(customSource) : fs.readFileSync(fullPath, "utf8");
  const result = esbuild.transformSync(source, {
    loader: rel.endsWith(".ts") ? "ts" : "js",
    format: "cjs",
    target: "es2022",
    sourcefile: rel
  });
  if (customSource == null) cjsCache.set(rel, result.code);
  return result.code;
}

function readSourceFiles(files) {
  return files.map((file) => fs.readFileSync(path.join(ROOT, normalizeRel(file)), "utf8")).join("\n");
}

let sharedBundleCode = null;
function loadShared() {
  if (!sharedBundleCode) {
    const built = esbuild.buildSync({
      entryPoints: [path.join(ROOT, "shared/index.ts")],
      bundle: true,
      write: false,
      format: "cjs",
      target: "es2022",
      platform: "neutral"
    });
    sharedBundleCode = built.outputFiles[0].text;
  }
  const mod = { exports: {} };
  const context = {
    URL,
    URLSearchParams,
    module: mod,
    exports: mod.exports
  };
  vm.createContext(context);
  vm.runInContext(sharedBundleCode, context, { filename: "shared/index.ts" });
  return Object.freeze(mod.exports);
}

const CONTENT_HOOK_NAMES = new Set([
  "getPlayer",
  "getVideo",
  "isPlayerFullscreen",
  "ensureOverlay",
  "setOriginal",
  "setTranslation",
  "updateEmptyState",
  "applyStateToDom",
  "styleOverlay",
  "syncPlayerToggle",
  "syncTranscriptSidebar",
  "semanticDisplayWidth"
]);

const UI_DOM_KEYS = new Set([
  "settingsLoaded",
  "extensionContextInvalidated",
  "overlay",
  "panelEl",
  "origEl",
  "transEl"
]);

const POPUP_STATE_KEYS = new Set([
  "activeLine",
  "activeWorkspace",
  "exportVariant",
  "aiConfigProfileStore",
  "aiConfigProfileReady",
  "aiDomHydrating",
  "aiConfigProfilePersist",
  "aiExtraBodySavePending",
  "aiExtraBodySaveTimer",
  "aiExtraBodyQueuedValue",
  "aiExtraBodySaveGeneration",
  "aiProfileMutationChain",
  "aiProfileRenameActive",
  "aiProfileMenuOpen",
  "aiProfileDrag",
  "aiProfileSuppressClick",
  "cachedAiApiKeys",
  "cachedAiExtraBodyProfiles"
]);

// Load one or more TypeScript runtime modules inside an isolated VM context.
// - Modules listed in `files` (and any `shared/*.ts` imports) execute inside the
//   same VM context with real circular-safe CJS linking.
// - Imports from sibling modules NOT listed in `files` resolve via a Proxy that
//   reads/writes mocked bindings directly on `context`, so existing single-file
//   unit tests keep testing each module in isolation.
// - Exported symbols from loaded modules are bound onto `context` with live
//   getters/setters so tests can inspect state and override hooks seamlessly.
function loadTsModulesInVm(context, files, options = {}) {
  if (!vm.isContext(context)) vm.createContext(context);
  const fileList = (Array.isArray(files) ? files : [files]).map(normalizeRel);
  const sourceOverrides = options.sources || {};
  const loadedSet = new Set(fileList);
  if (loadedSet.has("background/state.ts")) {
    loadedSet.add("background/diagnostics-store.ts");
    loadedSet.add("background/token-usage.ts");
  }
  if (loadedSet.has("background/http.ts")) {
    loadedSet.add("background/provider-adapters.ts");
    loadedSet.add("background/sse.ts");
  }
  if (loadedSet.has("background/translation.ts")) {
    loadedSet.add("background/jsonl-observer.ts");
  }
  if (loadedSet.has("content/session.ts")) loadedSet.add("content/session-state.ts");
  if (loadedSet.has("content/state-ui.ts")) loadedSet.add("content/overlay.ts");
  if (loadedSet.has("content/player-toggle.ts")) loadedSet.add("content/watch-host.ts");
  if (loadedSet.has("content/semantic.ts")) loadedSet.add("content/semantic-progress.ts");
  if (loadedSet.has("content/export.ts")) loadedSet.add("content/transcript-data.ts");
  if (loadedSet.has("content/transcript-sidebar.ts")) {
    loadedSet.add("content/transcript-data.ts");
    loadedSet.add("content/transcript-sidebar-dom.ts");
    loadedSet.add("content/semantic-retranslate.ts");
    loadedSet.add("content/watch-host.ts");
  }
  if (loadedSet.has("popup/index.ts")) {
    for (const f of POPUP_FILES) loadedSet.add(f);
  }
  if (loadedSet.has("inject/caption-tracks.ts") ||
      loadedSet.has("inject/video-metadata.ts") ||
      loadedSet.has("inject/player-session.ts")) {
    loadedSet.add("inject/player-adapter.ts");
  }
  if (loadedSet.has("inject/index.ts")) {
    for (const f of MAIN_FILES) loadedSet.add(f);
  }
  const allowImplicitDeps = options.bundleDeps === true;

  let loaderState = context.__tsVmLoader;
  if (!loaderState) {
    loaderState = {
      modules: new Map(),
      proxies: new Map(),
      overrides: new Map(),
      loadedFiles: new Set(),
      hookRegistry: null
    };
    Object.defineProperty(context, "__tsVmLoader", {
      value: loaderState,
      enumerable: false,
      configurable: true
    });
  }
  for (const f of fileList) loaderState.loadedFiles.add(f);

  const ensureHookRegistry = () => {
    if (!loaderState.hookRegistry && loaderState.modules.has("content/dom-hooks.ts")) {
      loaderState.hookRegistry = loaderState.modules.get("content/dom-hooks.ts").exports.contentHooks;
    }
    return loaderState.hookRegistry;
  };

  const makeModuleProxy = (relPath, mod) => new Proxy({}, {
    get(_target, prop) {
      if (prop === "__esModule") return true;
      if (typeof prop === "string") {
        if (loaderState.overrides.has(prop)) return loaderState.overrides.get(prop);
        if (relPath.startsWith("shared/") && context.YTDS_SHARED &&
            Object.prototype.hasOwnProperty.call(context.YTDS_SHARED, prop)) {
          return context.YTDS_SHARED[prop];
        }
      }
      return Reflect.get(mod.exports, prop);
    },
    set(_target, prop, value) {
      return Reflect.set(mod.exports, prop, value);
    },
    has(_target, prop) {
      return prop in mod.exports;
    },
    ownKeys() {
      return Reflect.ownKeys(mod.exports);
    },
    getOwnPropertyDescriptor(_target, prop) {
      const desc = Reflect.getOwnPropertyDescriptor(mod.exports, prop);
      return desc ? { ...desc, configurable: true } : undefined;
    }
  });

  const makeMockSiblingProxy = (relPath) => new Proxy({}, {
    get(_target, prop) {
      if (prop === "__esModule") return true;
      if (typeof prop !== "string") return undefined;
      if (prop === "contentHooks") return ensureHookRegistry() || {};
      if (prop === "uiDom") {
        return new Proxy({}, {
          get(_t, key) { return typeof key === "string" ? context[key] : undefined; },
          set(_t, key, value) { if (typeof key === "string") context[key] = value; return true; }
        });
      }
      if (prop === "popupState") {
        return new Proxy({}, {
          get(_t, key) {
            if (key === "settings") return "state" in context ? context.state : context.settings;
            return typeof key === "string" ? context[key] : undefined;
          },
          set(_t, key, value) {
            if (key === "settings") {
              if ("state" in context) context.state = value;
              else context.settings = value;
              return true;
            }
            if (typeof key === "string") context[key] = value;
            return true;
          }
        });
      }
      if (relPath.startsWith("shared/") && context.YTDS_SHARED &&
          Object.prototype.hasOwnProperty.call(context.YTDS_SHARED, prop)) {
        return context.YTDS_SHARED[prop];
      }
      if (loaderState.overrides.has(prop)) return loaderState.overrides.get(prop);
      if (prop in context) return context[prop];
      return undefined;
    }
  });

  const resolveRelative = (fromRel, specifier) => {
    const dir = path.posix.dirname(fromRel);
    let resolved = path.posix.normalize(path.posix.join(dir, specifier));
    if (resolved.startsWith("./")) resolved = resolved.slice(2);
    if (!resolved.endsWith(".ts") && !resolved.endsWith(".js")) {
      if (fs.existsSync(path.join(ROOT, resolved + ".ts"))) resolved += ".ts";
    }
    return resolved;
  };

  const evaluateModule = (relPath) => {
    if (loaderState.proxies.has(relPath)) return loaderState.proxies.get(relPath);
    const mod = { exports: {} };
    const proxy = makeModuleProxy(relPath, mod);
    loaderState.modules.set(relPath, mod);
    loaderState.proxies.set(relPath, proxy);

    const customSrc = Object.prototype.hasOwnProperty.call(sourceOverrides, relPath)
      ? sourceOverrides[relPath] : null;
    const code = transformFileToCjs(relPath, customSrc);
    const localRequire = (specifier) => {
      const targetRel = resolveRelative(relPath, specifier);
      if (loaderState.proxies.has(targetRel)) return loaderState.proxies.get(targetRel);
      const isShared = targetRel.startsWith("shared/");
      const isTypesOrHooks = targetRel.endsWith("/types.ts") ||
        targetRel === "content/dom-hooks.ts" || targetRel === "popup/state.ts";
      if (isShared || isTypesOrHooks || allowImplicitDeps ||
          loadedSet.has(targetRel) || loaderState.loadedFiles.has(targetRel)) {
        return evaluateModule(targetRel);
      }
      return makeMockSiblingProxy(targetRel);
    };

    const wrapper = vm.runInContext(
      `(function(exports, require, module) {\n${code}\n})`,
      context,
      { filename: relPath }
    );
    wrapper(mod.exports, localRequire, mod);

    if (relPath === "content/dom-hooks.ts") {
      loaderState.hookRegistry = mod.exports.contentHooks;
    }

    // Bind every exported symbol onto `context` with live getters/setters so
    // tests can invoke functions, inspect state, and override mocks cleanly.
    const bindExport = (key) => {
      if (key === "__esModule" || key === "default") return;
      const desc = Object.getOwnPropertyDescriptor(context, key);
      if (desc && desc.configurable === false) return;
      // If the test pre-seeded a mock function on `context` before loading a
      // helper module (like `popup/state.ts` providing `t` or `$`), preserve it.
      if (relPath === "popup/state.ts" && desc && "value" in desc && typeof desc.value === "function") {
        loaderState.overrides.set(key, desc.value);
      }
      // Preserve pre-seeded state objects (like context.settings / context.state)
      // when a test intentionally initialized them before loading a module.
      if (key === "settings" && desc && "value" in desc && desc.value && typeof desc.value === "object") {
        Object.assign(mod.exports.settings, desc.value);
      }
      if (key === "captionSession" && desc && "value" in desc && desc.value && typeof desc.value === "object") {
        Object.assign(mod.exports.captionSession, desc.value);
      }
      Object.defineProperty(context, key, {
        configurable: true,
        enumerable: true,
        get() {
          if (loaderState.overrides.has(key)) return loaderState.overrides.get(key);
          return mod.exports[key];
        },
        set(value) {
          if (key === "settings" && value && typeof value === "object" &&
              mod.exports.settings && typeof mod.exports.settings === "object") {
            for (const existing of Object.keys(mod.exports.settings)) {
              if (!(existing in value)) delete mod.exports.settings[existing];
            }
            Object.assign(mod.exports.settings, value);
            return;
          }
          const hooks = ensureHookRegistry();
          if (hooks && CONTENT_HOOK_NAMES.has(key)) {
            if (typeof value === "function") {
              const guarded = (...args) => {
                const prev = hooks[key];
                hooks[key] = undefined;
                try { return value(...args); }
                finally { if (hooks[key] === undefined) hooks[key] = prev; }
              };
              loaderState.overrides.set(key, guarded);
              hooks[key] = guarded;
            } else {
              loaderState.overrides.set(key, value);
              hooks[key] = undefined;
            }
          } else if (hooks && key === "emitDebug") {
            if (typeof value === "function") {
              const guarded = (event, data) => {
                const prev = hooks.emitDebug;
                hooks.emitDebug = undefined;
                try { return value(event, data); }
                finally { if (hooks.emitDebug === undefined) hooks.emitDebug = prev; }
              };
              loaderState.overrides.set(key, guarded);
              hooks.emitDebug = (_orig, event, data) => guarded(event, data);
            } else {
              loaderState.overrides.set(key, value);
              hooks.emitDebug = undefined;
            }
          } else {
            loaderState.overrides.set(key, value);
          }
        }
      });
    };

    if (!relPath.startsWith("shared/") || loadedSet.has(relPath)) {
      for (const key of Object.keys(mod.exports)) bindExport(key);
    }

    if (relPath === "content/state-ui.ts" && mod.exports.uiDom) {
      const uiDom = mod.exports.uiDom;
      for (const domKey of UI_DOM_KEYS) {
        const existing = Object.getOwnPropertyDescriptor(context, domKey);
        if (existing && "value" in existing && existing.value !== undefined) {
          uiDom[domKey] = existing.value;
        }
        Object.defineProperty(context, domKey, {
          configurable: true,
          enumerable: true,
          get() { return uiDom[domKey]; },
          set(v) { uiDom[domKey] = v; }
        });
      }
    }

    if (relPath === "popup/state.ts" && mod.exports.popupState) {
      const ps = mod.exports.popupState;
      const existingState = Object.getOwnPropertyDescriptor(context, "state");
      if (existingState && "value" in existingState && existingState.value && typeof existingState.value === "object") {
        ps.settings = existingState.value;
      }
      Object.defineProperty(context, "state", {
        configurable: true,
        enumerable: true,
        get() { return ps.settings; },
        set(v) { ps.settings = v; }
      });
      for (const stateKey of POPUP_STATE_KEYS) {
        const existing = Object.getOwnPropertyDescriptor(context, stateKey);
        if (existing && "value" in existing && existing.value !== undefined) {
          ps[stateKey] = existing.value;
        }
        Object.defineProperty(context, stateKey, {
          configurable: true,
          enumerable: true,
          get() { return ps[stateKey]; },
          set(v) { ps[stateKey] = v; }
        });
      }
    }

    return proxy;
  };

  let lastExports = null;
  for (const relPath of fileList) {
    lastExports = evaluateModule(relPath);
  }
  return lastExports;
}

// The shipped content constants (every top-level AI_* / SEMANTIC_* const in
// content/state-ui.ts), so test harnesses never carry a drifting copy.
let contentConstantsCache = null;
function contentConstants() {
  if (!contentConstantsCache) {
    const lines = fs.readFileSync(path.join(ROOT, "content/state-ui.ts"), "utf8")
      .split("\n")
      .filter((line) => /^export const (AI_|SEMANTIC_)\w+ = [^;]*;/.test(line))
      .map((line) => line.replace(/^export /, ""));
    const names = lines.map((line) => line.match(/^const (\w+)/)[1]);
    const context = { Object };
    vm.createContext(context);
    contentConstantsCache = Object.freeze(vm.runInContext(
      lines.join("\n") + `\n({ ${names.join(", ")} })`, context));
  }
  return { ...contentConstantsCache };
}

module.exports = {
  SHARED_FILES,
  MAIN_SHARED_FILES,
  MAIN_FILES,
  CONTENT_FILES,
  BACKGROUND_FILES,
  POPUP_FILES,
  RUNTIME_FILES,
  readSourceFiles,
  loadShared,
  loadTsModulesInVm,
  contentConstants
};
