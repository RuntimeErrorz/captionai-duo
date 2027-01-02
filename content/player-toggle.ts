// YouTube player-control toggle for the CaptionAI overlay.
import { scheduleCueRecovery, syncCaptions } from "./cue-recovery.ts";
import { contentHooks } from "./dom-hooks.ts";
import { applyStateToDom } from "./lifecycle.ts";
import { captionSession } from "./session.ts";
import {
  extensionContextAlive,
  getPlayer,
  INITIAL_CUE_RECOVERY_MS,
  settings,
  stopForInvalidatedExtensionContext,
  t,
  videoIdFromLocation
} from "./state-ui.ts";
import {
  notifyWatchHostChanged,
  registerWatchHostMount,
  unregisterWatchHostMount
} from "./watch-host.ts";

export const PLAYER_TOGGLE_ID = "ytds-player-toggle";
export const PLAYER_CONTROLS_SELECTOR = ".ytp-right-controls";

export let playerToggleButton: HTMLButtonElement | null = null;

function isLiveStreamAutoClosed(): boolean {
  return !!(typeof captionSession === "object" && captionSession && captionSession.liveStreamUnsupported);
}

export function playerToggleLabel(enabled: boolean): string {
  if (isLiveStreamAutoClosed()) {
    return t("playerToggleLiveDisabled", "直播页面无字幕，已自动关闭 CaptionAI Duo");
  }
  return enabled
    ? t("playerToggleDisable", "关闭 CaptionAI Duo")
    : t("playerToggleEnable", "开启 CaptionAI Duo");
}

export function paintPlayerToggle(): void {
  if (!playerToggleButton) return;
  const liveClosed = isLiveStreamAutoClosed();
  const enabled = !liveClosed && !!settings.enabled;
  const label = playerToggleLabel(enabled);
  playerToggleButton.setAttribute("aria-pressed", String(enabled));
  if (liveClosed) {
    playerToggleButton.setAttribute("aria-disabled", "true");
  } else if (typeof playerToggleButton.removeAttribute === "function") {
    playerToggleButton.removeAttribute("aria-disabled");
  } else {
    playerToggleButton.setAttribute("aria-disabled", "false");
  }
  playerToggleButton.setAttribute("aria-label", label);
  playerToggleButton.title = label;
  playerToggleButton.classList.toggle("ytds-toggle-on", enabled);
  playerToggleButton.classList.toggle("ytds-toggle-off", !enabled);
  playerToggleButton.classList.toggle("ytds-toggle-live-disabled", liveClosed);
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
  if (isLiveStreamAutoClosed()) {
    paintPlayerToggle();
    return;
  }
  const previous = !!settings.enabled;
  const next = !previous;
  settings.enabled = next;
  paintPlayerToggle();
  if (typeof applyStateToDom === "function") applyStateToDom(true);
  if (typeof syncCaptions === "function") syncCaptions("player-toggle");
  if (next && typeof scheduleCueRecovery === "function") {
    scheduleCueRecovery(typeof INITIAL_CUE_RECOVERY_MS === "number" ? INITIAL_CUE_RECOVERY_MS : 1800);
  }

  const revert = (): void => {
    settings.enabled = previous;
    paintPlayerToggle();
    applyStateToDom(previous);
    syncCaptions("player-toggle-save-failed");
    if (previous && typeof scheduleCueRecovery === "function") {
      scheduleCueRecovery(typeof INITIAL_CUE_RECOVERY_MS === "number" ? INITIAL_CUE_RECOVERY_MS : 1800);
    }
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

export function observePlayerControls(): void {
  registerWatchHostMount({
    id: "player-toggle",
    needsMount: () => {
      const controls = playerToggleControls();
      return !controls || !playerToggleButton || !playerToggleButton.isConnected ||
        playerToggleButton.parentNode !== controls;
    },
    mount: () => { ensurePlayerToggle(); }
  });
}

export function syncPlayerToggle(): void {
  if (contentHooks.syncPlayerToggle) {
    contentHooks.syncPlayerToggle();
    return;
  }
  const button = ensurePlayerToggle();
  if (button) paintPlayerToggle();
  notifyWatchHostChanged();
}

export function initializePlayerToggle(): void {
  observePlayerControls();
  syncPlayerToggle();
}

export function stopPlayerToggle(): void {
  unregisterWatchHostMount("player-toggle");
  if (playerToggleButton) playerToggleButton.remove();
  playerToggleButton = null;
}
