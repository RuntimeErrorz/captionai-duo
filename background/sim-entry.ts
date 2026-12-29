// Simulation entry for tests/sim/world.js: boots the real service worker
// modules and exposes a read-only view for invariant checks.

import "./index.ts";
import { aiActiveByTab, aiControllers, exportDebugLogs } from "./state.ts";

(globalThis as Record<string, unknown>).__sim = {
  get aiControllers() { return aiControllers; },
  get aiActiveByTab() { return aiActiveByTab; },
  exportDebugLogs
};
