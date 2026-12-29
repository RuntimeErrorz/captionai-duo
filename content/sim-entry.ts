// Deterministic simulator entrypoint for the content runtime (without page
// lifecycle auto-boot). Exposes the read/control surface on globalThis.__sim.
import "./export.ts";
import { onCues } from "./cue-indicator.ts";
import { setContentHooks } from "./dom-hooks.ts";
import type { ContentRuntimeHooks } from "./dom-hooks.ts";
import { groupKey } from "./semantic.ts";
import { captionSession } from "./session.ts";
import { loadSettings, settings } from "./state-ui.ts";

(globalThis as Record<string, unknown>).__sim = {
  get session() { return captionSession; },
  get settings() { return settings; },
  loadSettings,
  onCues,
  groupKey,
  setHooks: (hooks: ContentRuntimeHooks | null | undefined) => setContentHooks(hooks)
};
