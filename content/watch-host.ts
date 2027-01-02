// Unified Watch-Page DOM Host Controller.
// Consolidates document.body MutationObservers from player-toggle and
// transcript-sidebar into one coalesced RAF observer that disconnects when
// navigating off watch pages or while all registered surfaces are mounted.

import {
  extensionContextAlive,
  videoIdFromLocation
} from "./state-ui.ts";

export interface WatchHostMount {
  id: string;
  needsMount: () => boolean;
  mount: () => void;
  onStop?: () => void;
}

const registeredMounts = new Map<string, WatchHostMount>();
let hostObserver: MutationObserver | null = null;
let hostObserverRoot: Node | null = null;
let hostFrameId: number | null = null;
let hostCheckPending = false;
let hostNavListening = false;

function hasWatchVideo(): boolean {
  try {
    return typeof videoIdFromLocation === "function" ? !!videoIdFromLocation() : true;
  } catch (_e) {
    return false;
  }
}

function anyMountPending(): boolean {
  for (const entry of registeredMounts.values()) {
    try {
      if (entry.needsMount()) return true;
    } catch (_e) { /* ignore */ }
  }
  return false;
}

function disconnectHostObserver(): void {
  if (hostObserver) {
    hostObserver.disconnect();
    hostObserver = null;
  }
  hostObserverRoot = null;
}

function runHostMounts(): void {
  if (typeof extensionContextAlive === "function" && !extensionContextAlive()) {
    stopWatchHost();
    return;
  }
  for (const entry of Array.from(registeredMounts.values())) {
    try { entry.mount(); } catch (_e) { /* ignore */ }
  }
  syncWatchHostObserver();
}

function scheduleWatchHostCheck(): void {
  if (hostCheckPending) return;
  if (typeof requestAnimationFrame !== "function") {
    runHostMounts();
    return;
  }
  hostCheckPending = true;
  hostFrameId = requestAnimationFrame(() => {
    hostCheckPending = false;
    hostFrameId = null;
    runHostMounts();
  });
}

export function syncWatchHostObserver(): void {
  if (!registeredMounts.size || !hasWatchVideo()) {
    disconnectHostObserver();
    return;
  }
  if (typeof MutationObserver !== "function") return;
  const root = (typeof document === "object" && document && (document.body || document.documentElement)) || null;
  if (!root) return;
  if (hostObserver && hostObserverRoot === root) return;
  disconnectHostObserver();
  hostObserverRoot = root;
  hostObserver = new MutationObserver(() => {
    if (hostCheckPending) return;
    if (!hasWatchVideo()) {
      disconnectHostObserver();
      return;
    }
    if (!anyMountPending()) return;
    scheduleWatchHostCheck();
  });
  hostObserver.observe(root, { childList: true, subtree: true });
}

const onHostNavigate = (): void => {
  if (typeof extensionContextAlive === "function" && !extensionContextAlive()) {
    stopWatchHost();
    return;
  }
  scheduleWatchHostCheck();
};

export function registerWatchHostMount(mount: WatchHostMount): void {
  if (!mount || !mount.id) return;
  registeredMounts.set(mount.id, mount);
  if (!hostNavListening && typeof window === "object" && window &&
      typeof window.addEventListener === "function") {
    window.addEventListener("yt-navigate-finish", onHostNavigate, true);
    hostNavListening = true;
  }
  syncWatchHostObserver();
}

export function unregisterWatchHostMount(id: string): void {
  registeredMounts.delete(id);
  if (!registeredMounts.size) stopWatchHost();
}

export function notifyWatchHostChanged(): void {
  syncWatchHostObserver();
}

export function stopWatchHost(): void {
  hostCheckPending = false;
  if (hostFrameId != null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(hostFrameId);
  }
  hostFrameId = null;
  disconnectHostObserver();
  if (hostNavListening && typeof window === "object" && window &&
      typeof window.removeEventListener === "function") {
    window.removeEventListener("yt-navigate-finish", onHostNavigate, true);
    hostNavListening = false;
  }
}

export function watchHostObserverActive(): boolean {
  return !!hostObserver;
}
