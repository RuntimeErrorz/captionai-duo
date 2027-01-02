// Injectable leaf DOM/diagnostic hooks used by the deterministic simulator.
// In production every slot stays undefined, so runtime calls execute directly.

export interface ContentRuntimeHooks {
  getPlayer?: () => Element | null;
  getVideo?: () => HTMLVideoElement | null;
  isPlayerFullscreen?: () => boolean;
  ensureOverlay?: () => HTMLElement | null;
  setOriginal?: (text: string) => void;
  setTranslation?: (text: string, forSource?: string, displayState?: string) => void;
  updateEmptyState?: () => void;
  applyStateToDom?: (sendConfiguration?: boolean) => void;
  styleOverlay?: () => void;
  syncPlayerToggle?: () => void;
  syncTranscriptSidebar?: () => void;
  semanticDisplayWidth?: () => number;
  emitDebug?: (
    original: (event: string, data?: Record<string, unknown>) => void,
    event: string,
    data?: Record<string, unknown>
  ) => void;
}

export const contentHooks: ContentRuntimeHooks = {};

export function setContentHooks(overrides: ContentRuntimeHooks | null | undefined): void {
  for (const key of Object.keys(contentHooks) as Array<keyof ContentRuntimeHooks>) {
    delete contentHooks[key];
  }
  if (overrides && typeof overrides === "object") {
    Object.assign(contentHooks, overrides);
  }
}
