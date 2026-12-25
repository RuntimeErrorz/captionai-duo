// Final shared API assembler. Load shared/* modules before this file.
(() => {
  "use strict";
  if (globalThis.YTDS_SHARED) return;
  const internal = globalThis["__captionAiDuoSharedModulesV1__"];
  if (!internal) throw new Error("CaptionAI shared modules are missing");
  // "__" keys carry module-private helpers between shared/* files only.
  const api = Object.create(null);
  for (const [key, value] of Object.entries(internal)) {
    if (!key.startsWith("__")) api[key] = value;
  }
  Object.freeze(api);
  delete globalThis["__captionAiDuoSharedModulesV1__"];
  Object.defineProperty(globalThis, "YTDS_SHARED", {
    value: api, enumerable: false, configurable: false, writable: false
  });
})();
