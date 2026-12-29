// YouTube player-control toggle for the CaptionAI overlay.
import { syncCaptions } from "./cue-recovery.ts";
import { contentHooks } from "./dom-hooks.ts";
import { applyStateToDom } from "./lifecycle.ts";
import {
  extensionContextAlive,
  getPlayer,
  settings,
  stopForInvalidatedExtensionContext,
  t,
  videoIdFromLocation
} from "./state-ui.ts";

export const PLAYER_TOGGLE_ID = "ytds-player-toggle";
export const PLAYER_CONTROLS_SELECTOR = ".ytp-right-controls";

export let playerToggleButton: HTMLButtonElement | null = null;
let playerControlsObserver: MutationObserver | null = null;
let playerControlsObserverRoot: Node | null = null;
let playerToggleCheckPending = false;
let playerToggleFrameId: number | null = null;

export function playerToggleLabel(enabled: boolean): string {
  return enabled
    ? t("playerToggleDisable", "关闭 CaptionAI Duo")
    : t("playerToggleEnable", "开启 CaptionAI Duo");
}

export function paintPlayerToggle(): void {
  if (!playerToggleButton) return;
  const enabled = !!settings.enabled;
  const label = playerToggleLabel(enabled);
  playerToggleButton.setAttribute("aria-pressed", String(enabled));
  playerToggleButton.setAttribute("aria-label", label);
  playerToggleButton.title = label;
  playerToggleButton.classList.toggle("ytds-toggle-on", enabled);
  playerToggleButton.classList.toggle("ytds-toggle-off", !enabled);
}

function playerToggleControls(): Element | null {
  const player = getPlayer();
  return player && player.querySelector(PLAYER_CONTROLS_SELECTOR);
}

function createPlayerToggle(): HTMLButtonElement {
  const button = document.createElement("button");
  button.id = PLAYER_TOGGLE_ID;
  button.type = "button";
  button.className = "ytp-button ytds-toggle";
  button.setAttribute("aria-pressed", "false");

  const mark = document.createElement("span");
  mark.className = "ytds-toggle-mark";
  mark.setAttribute("aria-hidden", "true");
  const text = document.createElement("span");
  text.className = "ytds-toggle-text";
  text.textContent = "AI";
  text.setAttribute("aria-hidden", "true");
  mark.appendChild(text);
  button.appendChild(mark);

  button.addEventListener("click", onPlayerToggleClick);
  return button;
}

function insertPlayerToggle(controls: Element, button: HTMLButtonElement): void {
  const anchor = controls.children && controls.children[0];
  if (!anchor || anchor === button) {
    if (button.parentNode !== controls) controls.appendChild(button);
    return;
  }

  if (anchor.parentNode !== controls) {
    controls.appendChild(button);
    return;
  }

  try {
    controls.insertBefore(button, anchor);
  } catch (error) {
    if (!error || (error as { name?: string }).name !== "NotFoundError") throw error;
    controls.appendChild(button);
  }
}

export function ensurePlayerToggle(): HTMLButtonElement | null {
  if (typeof videoIdFromLocation === "function" && !videoIdFromLocation()) {
    if (playerToggleButton) {
      playerToggleButton.remove();
      playerToggleButton = null;
    }
    return null;
  }
  const controls = playerToggleControls();
  if (!controls) return null;
  if (playerToggleButton && playerToggleButton.isConnected &&
      playerToggleButton.parentNode === controls) {
    return playerToggleButton;
  }

  if (playerToggleButton && playerToggleButton.parentNode !== controls) {
    playerToggleButton.remove();
    playerToggleButton = null;
  }

  let created = false;
  if (!playerToggleButton) {
    const stale = controls.querySelector("#" + PLAYER_TOGGLE_ID);
    if (stale) stale.remove();
    playerToggleButton = createPlayerToggle();
    created = true;
  }

  if (playerToggleButton.parentNode !== controls) {
    insertPlayerToggle(controls, playerToggleButton);
  }

  if (created) paintPlayerToggle();
  return playerToggleButton;
}

export function onPlayerToggleClick(): void {
  if (!extensionContextAlive()) {
    if (typeof stopForInvalidatedExtensionContext === "function") {
      stopForInvalidatedExtensionContext();
    }
    return;
  }
  const previous = !!settings.enabled;
  const next = !previous;
  settings.enabled = next;
  paintPlayerToggle();
  if (typeof applyStateToDom === "function") applyStateToDom(true);
  if (typeof syncCaptions === "function") syncCaptions("player-toggle");

  const revert = (): void => {
    settings.enabled = previous;
    paintPlayerToggle();
    applyStateToDom(false);
    syncCaptions("player-toggle-save-failed");
  };

  try {
    chrome.storage.sync.set({ enabled: next }, () => {
      let failed = false;
      try { failed = !!(chrome.runtime && chrome.runtime.lastError); }
      catch (_e) { failed = true; }
      if (failed) revert();
    });
  } catch (_e) {
    revert();
  }
}

function scheduleEnsurePlayerToggle(): void {
  if (typeof requestAnimationFrame !== "function") {
    if (typeof extensionContextAlive === "function" && !extensionContextAlive()) {
      stopPlayerToggle();
      return;
    }
    ensurePlayerToggle();
    return;
  }
  if (playerToggleCheckPending) return;
  playerToggleCheckPending = true;
  playerToggleFrameId = requestAnimationFrame(() => {
    playerToggleCheckPending = false;
    playerToggleFrameId = null;
    if (typeof extensionContextAlive === "function" && !extensionContextAlive()) {
      stopPlayerToggle();
      return;
    }
    ensurePlayerToggle();
  });
}

export function observePlayerControls(): void {
  if (typeof MutationObserver !== "function") return;
  const root = document.body || document.documentElement;
  if (!root) return;
  if (playerControlsObserverRoot === root) return;
  if (playerControlsObserver) playerControlsObserver.disconnect();
  playerControlsObserverRoot = root;
  playerControlsObserver = new MutationObserver(() => {
    // O(1) fast path: skip DOM/URL work if button is connected or check is already queued.
    if (playerToggleCheckPending) return;
    if (playerToggleButton && playerToggleButton.isConnected && playerToggleButton.parentNode) {
      return;
    }
    scheduleEnsurePlayerToggle();
  });
  playerControlsObserver.observe(root, { childList: true, subtree: true });
}

export function syncPlayerToggle(): void {
  if (contentHooks.syncPlayerToggle) {
    contentHooks.syncPlayerToggle();
    return;
  }
  const button = ensurePlayerToggle();
  if (button) paintPlayerToggle();
}

export function initializePlayerToggle(): void {
  observePlayerControls();
  syncPlayerToggle();
}

export function stopPlayerToggle(): void {
  playerToggleCheckPending = false;
  if (playerToggleFrameId != null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(playerToggleFrameId);
  }
  playerToggleFrameId = null;
  if (playerControlsObserver) playerControlsObserver.disconnect();
  playerControlsObserver = null;
  playerControlsObserverRoot = null;
  if (playerToggleButton) playerToggleButton.remove();
  playerToggleButton = null;
}
