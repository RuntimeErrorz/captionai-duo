// Profile selector dropdown, drag-to-reorder menu, and profile action wiring.

import { $, popupState, t } from "./state.ts";
import type { AiConfigProfile } from "./state.ts";
import {
  activeAiConfigProfile,
  createAiConfigProfile,
  deleteActiveAiConfigProfile,
  finishAiConfigProfileRename,
  paintAiProfileRenameMode,
  persistAiConfigProfileStore,
  reorderAiConfigProfiles,
  startAiConfigProfileRename,
  switchAiConfigProfile
} from "./ai-profiles.ts";

function createAiProfileOption(profile: AiConfigProfile): HTMLButtonElement {
  const option = document.createElement("button");
  option.type = "button";
  option.className = "ai-profile-option";
  option.dataset.profileId = profile.id;
  option.setAttribute("role", "option");
  option.setAttribute("aria-selected", String(profile.id === popupState.aiConfigProfileStore.activeId));
  option.tabIndex = -1;
  option.textContent = profile.name;
  return option;
}

export function setAiProfileMenuOpen(open: boolean, focusSelected = false): void {
  const trigger = $("aiProfileSelectButton");
  const menu = $("aiProfileMenu");
  popupState.aiProfileMenuOpen = Boolean(open);
  if (!popupState.aiProfileMenuOpen) cancelAiProfileDrag();
  if (trigger) trigger.setAttribute("aria-expanded", String(popupState.aiProfileMenuOpen));
  if (menu) menu.hidden = !popupState.aiProfileMenuOpen;
  if (popupState.aiProfileMenuOpen && focusSelected && menu) {
    const selected = Array.from(menu.children).find(
      (option) => (option as HTMLElement).dataset.profileId === popupState.aiConfigProfileStore.activeId
    ) as HTMLElement | undefined;
    if (selected) selected.focus();
  }
}

export function paintAiConfigProfileManager(): void {
  const select = $("aiProfileSelect");
  if (!select || !popupState.aiConfigProfileReady) return;
  const active = activeAiConfigProfile();
  const activeName = active ? active.name : "";
  const valEl = $("aiProfileSelectValue");
  if (valEl) valEl.textContent = activeName;
  const trigger = $("aiProfileSelectButton");
  if (trigger) {
    const baseLabel = t("aiProfileLabel", "配置方案");
    trigger.setAttribute("aria-label", activeName ? `${baseLabel}: ${activeName}` : baseLabel);
  }
  const menu = $("aiProfileMenu");
  if (menu) {
    menu.replaceChildren(...popupState.aiConfigProfileStore.profiles.map(createAiProfileOption));
  }
  const deleteBtn = $<HTMLButtonElement>("deleteAiProfile");
  if (deleteBtn) deleteBtn.disabled = popupState.aiConfigProfileStore.profiles.length <= 1;
  paintAiProfileRenameMode();
}

function cancelAiProfileDragTimer(): void {
  if (popupState.aiProfileDrag && popupState.aiProfileDrag.timer) {
    clearTimeout(popupState.aiProfileDrag.timer);
  }
  if (popupState.aiProfileDrag) popupState.aiProfileDrag.timer = null;
}

function cancelAiProfileDrag(): void {
  cancelAiProfileDragTimer();
  if (popupState.aiProfileDrag && popupState.aiProfileDrag.item) {
    popupState.aiProfileDrag.item.classList.remove("dragging");
  }
  popupState.aiProfileDrag = null;
  popupState.aiProfileSuppressClick = false;
}

function finishAiProfileDrag(event: PointerEvent): void {
  if (!popupState.aiProfileDrag || event.pointerId !== popupState.aiProfileDrag.pointerId) return;
  cancelAiProfileDragTimer();
  const wasActive = popupState.aiProfileDrag.active;
  const item = popupState.aiProfileDrag.item;
  item.classList.remove("dragging");
  popupState.aiProfileDrag = null;
  if (wasActive) {
    void persistAiConfigProfileStore();
    setTimeout(() => { popupState.aiProfileSuppressClick = false; }, 0);
  }
}

function wireAiProfileDrag(menu: HTMLElement): void {
  menu.addEventListener("pointerdown", (event: PointerEvent) => {
    const targetEl = event.target as HTMLElement | null;
    const item = targetEl && targetEl.closest ? (targetEl.closest(".ai-profile-option") as HTMLElement | null) : null;
    if (!item || event.button !== 0) return;
    cancelAiProfileDragTimer();
    popupState.aiProfileDrag = {
      active: false,
      item,
      pointerId: event.pointerId,
      profileId: item.dataset.profileId || "",
      startX: event.clientX,
      startY: event.clientY,
      timer: null
    };
    popupState.aiProfileDrag.timer = setTimeout(() => {
      if (!popupState.aiProfileDrag || popupState.aiProfileDrag.item !== item) return;
      const captureTarget = typeof menu.setPointerCapture === "function"
        ? menu : (typeof item.setPointerCapture === "function" ? item : null);
      if (captureTarget) {
        try {
          captureTarget.setPointerCapture(event.pointerId);
        } catch (_e) {
          cancelAiProfileDrag();
          return;
        }
      }
      popupState.aiProfileDrag.active = true;
      popupState.aiProfileSuppressClick = true;
      item.classList.add("dragging");
    }, 350);
  });
  menu.addEventListener("pointermove", (event: PointerEvent) => {
    const drag = popupState.aiProfileDrag;
    if (!drag || event.pointerId !== drag.pointerId) return;
    if (!drag.active) {
      if (Math.hypot(
        event.clientX - drag.startX,
        event.clientY - drag.startY
      ) > 7) {
        cancelAiProfileDragTimer();
      }
      return;
    }
    event.preventDefault();
    const hovered = document.elementFromPoint(event.clientX, event.clientY) as HTMLElement | null;
    const target = hovered && hovered.closest ? (hovered.closest(".ai-profile-option") as HTMLElement | null) : null;
    if (!target || target === drag.item || !menu.contains(target)) return;
    if (!reorderAiConfigProfiles(drag.profileId, target.dataset.profileId || "")) return;
    for (const profile of popupState.aiConfigProfileStore.profiles) {
      const option = Array.from(menu.children).find(
        (entry) => (entry as HTMLElement).dataset.profileId === profile.id
      );
      if (option) menu.appendChild(option);
    }
  });
  const releaseTarget: EventTarget = typeof window !== "undefined" && typeof window.addEventListener === "function"
    ? window : menu;
  releaseTarget.addEventListener("pointerup", finishAiProfileDrag as EventListener);
  releaseTarget.addEventListener("pointercancel", finishAiProfileDrag as EventListener);
  menu.addEventListener("lostpointercapture", () => {
    const drag = popupState.aiProfileDrag;
    if (!drag) return;
    if (drag.active) finishAiProfileDrag({ pointerId: drag.pointerId } as PointerEvent);
    else cancelAiProfileDrag();
  });
}

export function wireAiConfigProfileManager(): void {
  const select = $("aiProfileSelect");
  const trigger = $("aiProfileSelectButton");
  const menu = $("aiProfileMenu");
  if (!select || !trigger || !menu) return;
  trigger.addEventListener("click", () => setAiProfileMenuOpen(!popupState.aiProfileMenuOpen, true));
  trigger.addEventListener("keydown", (event: KeyboardEvent) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    setAiProfileMenuOpen(true, true);
  });
  menu.addEventListener("click", (event: MouseEvent) => {
    const targetEl = event.target as HTMLElement | null;
    const option = targetEl && targetEl.closest ? (targetEl.closest(".ai-profile-option") as HTMLElement | null) : null;
    if (!option || popupState.aiProfileSuppressClick) return;
    setAiProfileMenuOpen(false);
    void switchAiConfigProfile(option.dataset.profileId || "");
  });
  menu.addEventListener("keydown", (event: KeyboardEvent) => {
    const options = Array.from(menu.querySelectorAll(".ai-profile-option")) as HTMLElement[];
    const index = options.indexOf(document.activeElement as HTMLElement);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!options.length) return;
      const step = event.key === "ArrowDown" ? 1 : -1;
      const nextIndex = index < 0
        ? (step > 0 ? 0 : options.length - 1)
        : (index + step + options.length) % options.length;
      options[nextIndex].focus();
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      const active = document.activeElement as HTMLElement | null;
      if (active && typeof active.click === "function") active.click();
      trigger.focus();
    } else if (event.key === "Escape") {
      event.preventDefault();
      setAiProfileMenuOpen(false);
      trigger.focus();
    } else if (event.key === "Tab") {
      setAiProfileMenuOpen(false);
    }
  });
  document.addEventListener("pointerdown", (event: PointerEvent) => {
    if (popupState.aiProfileMenuOpen && !select.contains(event.target as Node | null)) {
      setAiProfileMenuOpen(false);
    }
  });
  wireAiProfileDrag(menu);
  $("newAiProfile")?.addEventListener("click", () => { void createAiConfigProfile(); });
  $("renameAiProfile")?.addEventListener("click", () => {
    if (popupState.aiProfileRenameActive) void finishAiConfigProfileRename(true);
    else startAiConfigProfileRename();
  });
  $("cancelRenameAiProfile")?.addEventListener("click", () => {
    void finishAiConfigProfileRename(false);
  });
  $("aiProfileNameEditor")?.addEventListener("keydown", (event: KeyboardEvent) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter") {
      event.preventDefault();
      void finishAiConfigProfileRename(true);
    } else if (event.key === "Escape") {
      event.preventDefault();
      void finishAiConfigProfileRename(false);
    }
  });
  $("deleteAiProfile")?.addEventListener("click", () => { void deleteActiveAiConfigProfile(); });
}
