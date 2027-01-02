// Interactive, zero-extra-token bilingual transcript sidebar mounted in
// YouTube's right column (#secondary-inner). Reads strictly from local
// captionSession caches & ledger: incremental keyed DOM patching, windowed
// virtualization for long videos, live highlight + user-intent-aware auto-scroll,
// click-to-seek, full-video bilingual search, select-to-lock terminology with
// instant matching-line re-translation, per-row re-translation, and Markdown copy.

import { isSameLanguage } from "../shared/core.ts";
import {
  activeTranscriptIndex,
  buildTranscriptMarkdown,
  filterTranscriptEntries,
  tokenizeTranscriptQuery
} from "../shared/transcript.ts";
import type { TranscriptEntry, VideoChapter } from "../shared/types.ts";
import { contentHooks } from "./dom-hooks.ts";
import { videoTitle } from "./export.ts";
import { setAiTranslateToEnd } from "./semantic-lookahead.ts";
import {
  findEntriesMatchingTerm,
  retranslateSemanticEntries
} from "./semantic-retranslate.ts";
import { captionSession, onCaptionSessionEvent } from "./session.ts";
import {
  extensionContextAlive,
  getPlayer,
  getVideo,
  settings,
  t,
  videoIdFromLocation
} from "./state-ui.ts";
import {
  buildSessionTranscriptEntries,
  cleanSelectedTranscriptTerm,
  copyTextToClipboard,
  findSecondaryContainer,
  persistSidebarGlossaryTerm,
  readOrigSelectionInContainer,
  requestAiTopicForLockedTerm
} from "./transcript-data.ts";
import {
  attachSidebarHeightSync,
  buildChapterNode,
  buildSidebarDom,
  buildSpacerEl,
  buildVirtualOffsets,
  findVisibleScrollAnchor,
  indexAtOffset,
  measureVirtualRows,
  populateSidebarRow,
  syncSidebarHeightToPlayer,
  transcriptRowSignature
} from "./transcript-sidebar-dom.ts";
import type { SidebarDom } from "./transcript-sidebar-dom.ts";
import {
  notifyWatchHostChanged,
  registerWatchHostMount,
  unregisterWatchHostMount
} from "./watch-host.ts";

export { buildSessionTranscriptEntries, cleanSelectedTranscriptTerm };

export const TRANSCRIPT_SIDEBAR_ID = "ytds-transcript-sidebar";
export const TRANSCRIPT_SIDEBAR_OPEN_KEY = "ytdsTranscriptSidebarOpen";
export const SIDEBAR_VIRTUALIZE_THRESHOLD = 300;
const VIRTUAL_TRANSLATED_ROW_PX = 112;
const VIRTUAL_UNTRANSLATED_ROW_PX = 58;
const VIRTUAL_ROW_GAP_PX = 2;
const VIRTUAL_OVERSCAN_ROWS = 20;
const USER_SCROLL_INTENT_WINDOW_MS = 1000;

interface RenderedRowRecord {
  el: HTMLElement;
  sig: string;
  entry: TranscriptEntry;
}

let sidebarDom: SidebarDom | null = null;
let sidebarOpen = true;
let sidebarPrefLoaded = false;
let followPlayback = true;
let searchQuery = "";
let selectedTermSource = "";
let programmaticScrolling = false;
let programmaticScrollTimer: ReturnType<typeof setTimeout> | null = null;
let userScrollIntent = false;
let userScrollIntentAt = 0;
let allEntries: TranscriptEntry[] = [];
let visibleEntries: TranscriptEntry[] = [];
let entryById = new Map<string, TranscriptEntry>();
let rowById = new Map<string, HTMLElement>();
let rowRecordsById = new Map<string, RenderedRowRecord>();
let rowHeightsById = new Map<string, number>();
let estimatedTranslatedPx = VIRTUAL_TRANSLATED_ROW_PX;
let estimatedUntranslatedPx = VIRTUAL_UNTRANSLATED_ROW_PX;
let estimatedTranslatedLocked = false;
let estimatedUntranslatedLocked = false;
let retranslatingIds = new Set<string>();
let activeEntryId = "";
let lastPlaybackTimeMs = -1;
let lastPlaybackGroupIdx = -1;
let dataRenderTimer: ReturnType<typeof setTimeout> | null = null;
let copyFeedbackTimer: ReturnType<typeof setTimeout> | null = null;
let pendingStatusAction: (() => void) | null = null;
let pendingDeferredRender = false;
let virtualWindowStart = -1;
let virtualWindowEnd = -1;
let virtualScrollFrame: number | null = null;
let detachHeightSync: (() => void) | null = null;
let unsubSessionEvents: (() => void) | null = null;

function isWatchPage(): boolean {
  if (typeof location !== "object" || !location) return false;
  const pathname = String(location.pathname || "");
  if (pathname.startsWith("/shorts/")) return false;
  return !!videoIdFromLocation();
}

function canMountTranscriptSidebar(): boolean {
  return !!(settings.enabled && isWatchPage() && !captionSession.liveStreamUnsupported);
}

function loadSidebarOpenPref(): void {
  if (sidebarPrefLoaded) return;
  sidebarPrefLoaded = true;
  if (!extensionContextAlive() || typeof chrome === "undefined" || !chrome.storage || !chrome.storage.local) return;
  try {
    chrome.storage.local.get({ [TRANSCRIPT_SIDEBAR_OPEN_KEY]: true }, (got) => {
      try {
        if (chrome.runtime && chrome.runtime.lastError) return;
        sidebarOpen = got && typeof got[TRANSCRIPT_SIDEBAR_OPEN_KEY] === "boolean"
          ? Boolean(got[TRANSCRIPT_SIDEBAR_OPEN_KEY]) : true;
        applySidebarOpenState();
        if (sidebarOpen) renderTranscriptList();
      } catch (_e) { /* ignore */ }
    });
  } catch (_e) { /* ignore */ }
}

function saveSidebarOpenPref(open: boolean): void {
  if (!extensionContextAlive() || typeof chrome === "undefined" || !chrome.storage || !chrome.storage.local) return;
  try {
    chrome.storage.local.set({ [TRANSCRIPT_SIDEBAR_OPEN_KEY]: !!open });
  } catch (_e) { /* ignore */ }
}

function updateBadgeAndControls(): void {
  if (!sidebarDom) return;
  const total = allEntries.length;
  const translated = allEntries.reduce((n, item) => n + (item.translated ? 1 : 0), 0);
  if (captionSession.translateToEnd && total > 0 && translated >= total) {
    if (typeof setAiTranslateToEnd === "function") setAiTranslateToEnd(false);
    else captionSession.translateToEnd = false;
    showSidebarStatus(t("transcriptTranslateAllDone", "已翻译完全部字幕"));
  }
  if (searchQuery.trim()) {
    sidebarDom.badgeEl.textContent = `${visibleEntries.length}/${total}`;
  } else if (total > 0 && translated > 0 && translated < total) {
    sidebarDom.badgeEl.textContent = `${translated}/${total}`;
  } else if (total > 0) {
    sidebarDom.badgeEl.textContent = String(total);
  } else {
    sidebarDom.badgeEl.textContent = "0";
  }
  const canTranslateAll = total > 0 &&
    String(captionSession.selectedTranslationTrackId || "ai") === "ai" &&
    !isSameLanguage(captionSession.cueSourceLang, settings.targetLang);
  const translateAllOn = !!captionSession.translateToEnd;
  sidebarDom.translateAllBtn.hidden = !canTranslateAll;
  sidebarDom.translateAllBtn.classList.toggle("ytds-ts-btn-on", translateAllOn);
  sidebarDom.translateAllBtn.setAttribute("aria-pressed", String(translateAllOn));
  sidebarDom.searchClearBtn.hidden = !searchQuery;
  sidebarDom.followBtn.classList.toggle("ytds-ts-btn-on", followPlayback);
  sidebarDom.followBtn.setAttribute("aria-pressed", String(followPlayback));
  sidebarDom.jumpCurrentBtn.hidden = !sidebarOpen || followPlayback || !activeEntryId || !!searchQuery.trim();
}

function applySidebarOpenState(): void {
  if (!sidebarDom) return;
  sidebarDom.root.classList.toggle("ytds-ts-open", sidebarOpen);
  sidebarDom.headerBtn.setAttribute("aria-expanded", String(sidebarOpen));
  sidebarDom.chevronBtn.setAttribute("aria-expanded", String(sidebarOpen));
  sidebarDom.bodyEl.hidden = !sidebarOpen;
  if (sidebarOpen) syncSidebarHeightToPlayer(sidebarDom, typeof getPlayer === "function" ? getPlayer() : null);
  updateBadgeAndControls();
}

function markProgrammaticScroll(): void {
  programmaticScrolling = true;
  userScrollIntent = false;
  userScrollIntentAt = 0;
  if (programmaticScrollTimer) clearTimeout(programmaticScrollTimer);
  programmaticScrollTimer = setTimeout(() => {
    programmaticScrollTimer = null;
    programmaticScrolling = false;
  }, 800);
}

function measureRenderedRows(): void {
  const { transAvg, rawAvg } = measureVirtualRows(rowById, entryById, rowHeightsById, VIRTUAL_ROW_GAP_PX);
  if (!estimatedTranslatedLocked && transAvg != null) {
    estimatedTranslatedPx = transAvg;
    estimatedTranslatedLocked = true;
  }
  if (!estimatedUntranslatedLocked && rawAvg != null) {
    estimatedUntranslatedPx = rawAvg;
    estimatedUntranslatedLocked = true;
  }
}

function scrollToEntryId(id: string): void {
  if (!sidebarDom || !sidebarOpen || !id) return;
  const list = sidebarDom.listEl;
  const listHeight = list.clientHeight;
  if (!listHeight) return;
  const isVirtualized = visibleEntries.length > SIDEBAR_VIRTUALIZE_THRESHOLD;
  let row = rowById.get(id);
  let jumpedAcrossWindow = false;
  let idx = -1;
  if (isVirtualized) {
    idx = visibleEntries.findIndex((e) => e.id === id);
    if (idx < 0) return;
    if (!row || idx < virtualWindowStart + 4 || idx > virtualWindowEnd - 5) {
      jumpedAcrossWindow = !row;
      renderVirtualizedWindow(true, idx);
      row = rowById.get(id);
    }
  }
  let targetTop = -1;
  if (row) {
    const rowTop = Number(row.offsetTop) || 0;
    if (rowTop > 0 || idx === 0 || !isVirtualized) {
      targetTop = Math.max(0, rowTop - Math.round(listHeight * 0.28));
    }
  }
  if (targetTop < 0 && isVirtualized && idx >= 0) {
    const offsets = buildVirtualOffsets(
      visibleEntries, rowHeightsById, estimatedTranslatedPx, estimatedUntranslatedPx
    );
    targetTop = Math.max(0, Math.round(offsets[idx] - listHeight * 0.28));
  }
  if (targetTop < 0) return;
  if (Math.abs((Number(list.scrollTop) || 0) - targetTop) < 2) return;
  markProgrammaticScroll();
  if (jumpedAcrossWindow || typeof list.scrollTo !== "function") {
    list.scrollTop = targetTop;
  } else {
    list.scrollTo({ top: targetTop, behavior: "smooth" });
  }
}

export function seekTranscriptToMs(startMs: number): boolean {
  const video = getVideo();
  if (!video) return false;
  const seconds = Math.max(0, Number(startMs) || 0) / 1000;
  video.currentTime = seconds;
  return true;
}

function showSidebarStatus(
  text: string,
  isError = false,
  action?: { label: string; onClick: () => void; durationMs?: number } | null
): void {
  if (!sidebarDom) return;
  sidebarDom.copyStatusEl.textContent = text;
  sidebarDom.copyStatusEl.classList.toggle("ytds-ts-status-err", isError);
  pendingStatusAction = action && typeof action.onClick === "function" ? action.onClick : null;
  if (action && action.label && pendingStatusAction) {
    sidebarDom.statusActionBtn.textContent = action.label;
    sidebarDom.statusActionBtn.hidden = false;
  } else {
    sidebarDom.statusActionBtn.hidden = true;
    sidebarDom.statusActionBtn.textContent = "";
  }
  const setStatusVisible = (visible: boolean) => {
    if (!sidebarDom) return;
    sidebarDom.statusRowEl.hidden = !visible;
    sidebarDom.copyStatusEl.hidden = !visible;
    if (!visible) sidebarDom.statusActionBtn.hidden = true;
  };
  setStatusVisible(!!text);
  if (copyFeedbackTimer) clearTimeout(copyFeedbackTimer);
  if (text) {
    const ttl = action ? Math.max(2200, Number(action.durationMs) || 8500) : 2200;
    copyFeedbackTimer = setTimeout(() => {
      copyFeedbackTimer = null;
      pendingStatusAction = null;
      setStatusVisible(false);
    }, ttl);
  }
}

function closeTermBar(): void {
  selectedTermSource = "";
  if (!sidebarDom) return;
  sidebarDom.termBarEl.hidden = true;
  sidebarDom.termSourceEl.textContent = "";
  sidebarDom.termTargetInput.value = "";
}

export function openTranscriptTermLock(rawSource: string): boolean {
  const source = cleanSelectedTranscriptTerm(rawSource);
  if (!source || !sidebarDom) return false;
  selectedTermSource = source;
  sidebarDom.termSourceEl.textContent = source;
  sidebarDom.termSourceEl.title = source;
  const existing = Array.isArray(captionSession.channelGlossary)
    ? captionSession.channelGlossary.find((e) => e && e.source.toLowerCase() === source.toLowerCase())
    : undefined;
  sidebarDom.termTargetInput.value = existing ? existing.target : "";
  sidebarDom.termBarEl.hidden = false;
  return true;
}

export async function retranslateTranscriptEntries(
  entries: TranscriptEntry[],
  reason = "sidebar-retranslate"
): Promise<boolean> {
  const targets = (Array.isArray(entries) ? entries : []).filter(
    (e) => e && e.firstGroup >= 0 && e.lastGroup >= e.firstGroup
  );
  if (!targets.length) return false;
  for (const e of targets) retranslatingIds.add(e.id);
  renderTranscriptList();
  showSidebarStatus(
    t("transcriptRetranslating", `正在重译 ${targets.length} 句…`, [String(targets.length)]),
    false
  );
  try {
    const res = await retranslateSemanticEntries(
      targets.map((e) => ({ firstGroup: e.firstGroup, lastGroup: e.lastGroup })),
      reason
    );
    if (res.ok) {
      showSidebarStatus(
        t("transcriptRetranslated", `已重译 ${res.updatedUnits} 句`, [String(res.updatedUnits)]),
        false
      );
      return true;
    }
    showSidebarStatus(t("transcriptRetranslateFailed", "重译失败，请稍后重试"), true);
    return false;
  } finally {
    for (const e of targets) retranslatingIds.delete(e.id);
    renderTranscriptList();
  }
}

export async function lockSelectedTranscriptTerm(
  sourceValue?: string,
  targetValue?: string
): Promise<boolean> {
  const source = sourceValue != null ? sourceValue : selectedTermSource;
  const target = targetValue != null
    ? targetValue
    : (sidebarDom ? sidebarDom.termTargetInput.value : "");
  const lockVideoId = String(captionSession.currentVideoId || "");
  const outcome = await persistSidebarGlossaryTerm(source, target);
  if (lockVideoId && String(captionSession.currentVideoId || "") !== lockVideoId) return false;
  if (!outcome.ok) {
    if (outcome.reason === "nochannel") {
      showSidebarStatus(t("transcriptTermNoChannel", "未检测到频道信息"), true);
    } else if (outcome.reason === "storage") {
      showSidebarStatus(t("transcriptTermLockFailed", "保存术语失败"), true);
    }
    return false;
  }
  closeTermBar();
  const matched = findEntriesMatchingTerm(allEntries, outcome.source);
  const retranslateAction = matched.length > 0 ? {
    label: t("transcriptRetranslateMatches", `立即重译命中句 (${matched.length})`, [String(matched.length)]),
    onClick: () => { void retranslateTranscriptEntries(matched, "term-lock"); },
    durationMs: 9000
  } : null;

  showSidebarStatus(
    t("transcriptTermLocked", `已锁入术语：${outcome.source} → ${outcome.target}`, [outcome.source, outcome.target]),
    false,
    retranslateAction
  );
  requestAiTopicForLockedTerm(outcome.source, outcome.target, outcome.channelId, (topics) => {
    if (lockVideoId && String(captionSession.currentVideoId || "") !== lockVideoId) return;
    const label = topics.join(" / ");
    showSidebarStatus(
      t("transcriptTermLockedTopic", `已归入主题「${label}」：${outcome.source} → ${outcome.target}`, [label, outcome.source, outcome.target]),
      false,
      retranslateAction
    );
  });
  return true;
}

export async function copyTranscriptMarkdown(): Promise<boolean> {
  const target = searchQuery.trim() ? visibleEntries : allEntries;
  if (!target.length) {
    showSidebarStatus(t("transcriptCopyFailed", "复制失败"), true);
    return false;
  }
  const meta = captionSession.videoMetadata;
  const md = buildTranscriptMarkdown(target, {
    title: (meta && meta.title) || (typeof videoTitle === "function" ? videoTitle() : ""),
    videoId: captionSession.cueVideoId || captionSession.currentVideoId || "",
    channelName: (meta && meta.channelName) || "",
    chapters: (meta && meta.chapters) || [],
    order: settings.order,
    query: searchQuery.trim()
  });
  const ok = await copyTextToClipboard(md);
  showSidebarStatus(
    ok ? t("transcriptCopied", "已复制 Markdown") : t("transcriptCopyFailed", "复制失败"),
    !ok
  );
  return ok;
}

function hasActiveSelectionInList(): boolean {
  if (!sidebarDom || typeof window === "undefined" || typeof window.getSelection !== "function") return false;
  try {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.toString().trim()) return false;
    const list = sidebarDom.listEl;
    if (typeof list.contains !== "function") return false;
    return (!!sel.anchorNode && list.contains(sel.anchorNode)) ||
      (!!sel.focusNode && list.contains(sel.focusNode));
  } catch (_e) {
    return false;
  }
}

function flushDeferredRenderIfSafe(): void {
  if (!pendingDeferredRender || hasActiveSelectionInList()) return;
  pendingDeferredRender = false;
  renderTranscriptList();
}

function handleRowClick(row: HTMLElement): void {
  if (typeof window !== "undefined" && typeof window.getSelection === "function") {
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().trim()) return;
  }
  const id = row && row.dataset ? String(row.dataset.entryId || "") : "";
  const entry = id ? entryById.get(id) : null;
  if (!entry) return;
  seekTranscriptToMs(entry.startMs);
  setActiveRow(entry.id, false);
}

function handleTimeClick(id: string, e: Event): void {
  e.stopPropagation();
  const entry = id ? entryById.get(id) : null;
  if (!entry) return;
  seekTranscriptToMs(entry.startMs);
  setActiveRow(entry.id, false);
}

function handleRetranslateClick(id: string, e: Event): void {
  e.stopPropagation();
  const entry = id ? entryById.get(id) : null;
  if (!entry || retranslatingIds.has(entry.id)) return;
  void retranslateTranscriptEntries([entry], "sidebar-row");
}

function buildOrPatchRow(
  entry: TranscriptEntry,
  terms: string[],
  transTop: boolean,
  queryKey: string
): HTMLElement {
  const busy = retranslatingIds.has(entry.id);
  const sig = transcriptRowSignature(entry, transTop, busy, queryKey);
  const existing = rowRecordsById.get(entry.id);
  if (existing && existing.sig === sig) {
    existing.entry = entry;
    existing.el.classList.toggle("ytds-ts-active", entry.id === activeEntryId);
    return existing.el;
  }
  const row = existing ? existing.el : document.createElement("div");
  if (!existing) {
    row.className = "ytds-ts-item";
    row.setAttribute("role", "listitem");
    row.addEventListener("click", () => handleRowClick(row));
  }
  populateSidebarRow(row, entry, {
    terms, transTop, active: entry.id === activeEntryId, busy,
    onTimeClick: handleTimeClick, onRetranslateClick: handleRetranslateClick
  });
  rowRecordsById.set(entry.id, { el: row, sig, entry });
  return row;
}

function renderVirtualizedWindow(force = false, targetIndexOverride?: number): void {
  if (!sidebarDom || !sidebarOpen) return;
  const total = visibleEntries.length;
  if (total <= SIDEBAR_VIRTUALIZE_THRESHOLD) return;
  measureRenderedRows();
  const list = sidebarDom.listEl;
  const viewHeight = Math.max(240, Number(list.clientHeight) || 400);
  const prevScrollTop = Math.max(0, Number(list.scrollTop) || 0);
  const prevScrollHeight = Number(list.scrollHeight) || 0;
  const atBottom = targetIndexOverride == null && !followPlayback &&
    prevScrollHeight > viewHeight + 8 && prevScrollTop >= prevScrollHeight - viewHeight - 8;
  const anchor = targetIndexOverride == null && !atBottom
    ? findVisibleScrollAnchor(rowById, prevScrollTop, viewHeight) : null;
  const offsets = buildVirtualOffsets(
    visibleEntries, rowHeightsById, estimatedTranslatedPx, estimatedUntranslatedPx
  );
  const totalHeight = offsets[total];
  const minEstPx = Math.max(32, Math.min(estimatedTranslatedPx, estimatedUntranslatedPx));
  const visibleCount = Math.max(6, Math.ceil(viewHeight / minEstPx));
  const firstVisible = targetIndexOverride != null && targetIndexOverride >= 0 && targetIndexOverride < total
    ? targetIndexOverride
    : atBottom
      ? Math.max(0, total - visibleCount)
      : indexAtOffset(offsets, total, prevScrollTop);
  const start = Math.max(0, firstVisible - VIRTUAL_OVERSCAN_ROWS);
  const end = Math.min(total, firstVisible + visibleCount + VIRTUAL_OVERSCAN_ROWS);
  if (!force && !atBottom && start === virtualWindowStart && end === virtualWindowEnd) return;
  virtualWindowStart = start;
  virtualWindowEnd = end;

  const terms = tokenizeTranscriptQuery(searchQuery);
  const transTop = settings.order !== "orig-top";
  const queryKey = searchQuery.trim();
  const frag = document.createDocumentFragment();
  if (start > 0) frag.appendChild(buildSpacerEl(offsets[start]));
  const nextRowById = new Map<string, HTMLElement>();
  for (let i = start; i < end; i++) {
    const entry = visibleEntries[i];
    const row = buildOrPatchRow(entry, terms, transTop, queryKey);
    nextRowById.set(entry.id, row);
    frag.appendChild(row);
  }
  const bottomHeight = Math.max(0, Math.round(totalHeight - offsets[end]));
  if (end < total && bottomHeight > 0) frag.appendChild(buildSpacerEl(bottomHeight));
  rowById = nextRowById;
  list.replaceChildren(frag);
  measureRenderedRows();
  if (targetIndexOverride == null) {
    if (atBottom) {
      const nextScrollHeight = Number(list.scrollHeight) || 0;
      if (nextScrollHeight > viewHeight) list.scrollTop = Math.max(0, nextScrollHeight - viewHeight);
    } else if (anchor && nextRowById.has(anchor.id)) {
      const anchorTop = Number(nextRowById.get(anchor.id)!.offsetTop) || 0;
      const targetTop = Math.max(0, Math.round(anchorTop - anchor.delta));
      if (anchorTop > 0 && Math.abs((Number(list.scrollTop) || 0) - targetTop) > 1) list.scrollTop = targetTop;
    } else if (Math.abs((Number(list.scrollTop) || 0) - prevScrollTop) > 1) {
      list.scrollTop = prevScrollTop;
    }
  }
}

function createSidebarDom(): SidebarDom {
  return buildSidebarDom({
    sidebarId: TRANSCRIPT_SIDEBAR_ID,
    onToggleOpen: () => {
      sidebarOpen = !sidebarOpen;
      saveSidebarOpenPref(sidebarOpen);
      applySidebarOpenState();
      if (sidebarOpen) {
        renderTranscriptList();
        if (activeEntryId && followPlayback) scrollToEntryId(activeEntryId);
      }
    },
    onToggleTranslateAll: () => {
      const total = allEntries.length;
      const translated = allEntries.reduce((n, item) => n + (item.translated ? 1 : 0), 0);
      if (total > 0 && translated >= total) {
        showSidebarStatus(t("transcriptTranslateAllDone", "已翻译完全部字幕"));
        return;
      }
      const next = !captionSession.translateToEnd;
      if (typeof setAiTranslateToEnd === "function") setAiTranslateToEnd(next);
      else captionSession.translateToEnd = next;
      updateBadgeAndControls();
    },
    onStatusAction: () => {
      const fn = pendingStatusAction;
      pendingStatusAction = null;
      if (sidebarDom) sidebarDom.statusActionBtn.hidden = true;
      if (fn) fn();
    },
    onSearchInput: (value) => {
      searchQuery = value;
      renderTranscriptList();
    },
    onSearchClear: () => {
      searchQuery = "";
      renderTranscriptList();
    },
    onToggleFollow: () => {
      followPlayback = !followPlayback;
      updateBadgeAndControls();
      if (followPlayback && activeEntryId) scrollToEntryId(activeEntryId);
    },
    onJumpCurrent: () => {
      followPlayback = true;
      updateBadgeAndControls();
      if (activeEntryId) scrollToEntryId(activeEntryId);
    },
    onCopyMd: () => { void copyTranscriptMarkdown(); },
    onTermKeep: () => {
      if (selectedTermSource) void lockSelectedTranscriptTerm(selectedTermSource, selectedTermSource);
    },
    onTermSave: () => { void lockSelectedTranscriptTerm(); },
    onTermClose: () => { closeTermBar(); },
    onListMouseUp: (listEl) => {
      const picked = readOrigSelectionInContainer(listEl);
      if (picked) openTranscriptTermLock(picked);
      else flushDeferredRenderIfSafe();
    },
    onListDblClick: (listEl, termTargetInput) => {
      const picked = readOrigSelectionInContainer(listEl);
      if (picked) {
        openTranscriptTermLock(picked);
        termTargetInput.focus();
      }
    },
    onUserScrollIntent: () => {
      userScrollIntent = true;
      userScrollIntentAt = Date.now();
    },
    onScrollEnd: () => { programmaticScrolling = false; },
    onListScroll: () => {
      const recentUserIntent = userScrollIntent ||
        (userScrollIntentAt > 0 && Date.now() - userScrollIntentAt <= USER_SCROLL_INTENT_WINDOW_MS);
      if (visibleEntries.length > SIDEBAR_VIRTUALIZE_THRESHOLD && (!programmaticScrolling || recentUserIntent)) {
        if (typeof requestAnimationFrame === "function") {
          if (virtualScrollFrame == null) {
            virtualScrollFrame = requestAnimationFrame(() => {
              virtualScrollFrame = null;
              renderVirtualizedWindow(false);
            });
          }
        } else {
          renderVirtualizedWindow(false);
        }
      }
      if (!followPlayback) return;
      if (!recentUserIntent) return;
      userScrollIntent = false;
      userScrollIntentAt = 0;
      programmaticScrolling = false;
      followPlayback = false;
      updateBadgeAndControls();
    }
  });
}

export function renderTranscriptList(): void {
  allEntries = buildSessionTranscriptEntries();
  entryById = new Map();
  for (const entry of allEntries) entryById.set(entry.id, entry);
  if (activeEntryId && !entryById.has(activeEntryId) && lastPlaybackTimeMs >= 0 && allEntries.length) {
    const idx = activeTranscriptIndex(allEntries, lastPlaybackTimeMs, lastPlaybackGroupIdx);
    activeEntryId = idx >= 0 ? allEntries[idx].id : "";
  }
  visibleEntries = filterTranscriptEntries(allEntries, searchQuery);
  if (!sidebarDom) return;
  updateBadgeAndControls();
  if (!sidebarOpen) return;
  syncSidebarHeightToPlayer(sidebarDom, typeof getPlayer === "function" ? getPlayer() : null);

  if (hasActiveSelectionInList()) {
    pendingDeferredRender = true;
    return;
  }
  pendingDeferredRender = false;

  for (const id of Array.from(rowRecordsById.keys())) {
    if (!entryById.has(id)) rowRecordsById.delete(id);
  }

  if (!visibleEntries.length) {
    rowById = new Map();
    virtualWindowStart = -1;
    virtualWindowEnd = -1;
    sidebarDom.listEl.replaceChildren();
    sidebarDom.emptyEl.hidden = false;
    sidebarDom.emptyEl.textContent = allEntries.length
      ? t("transcriptNoMatch", "没有匹配的字幕")
      : t("transcriptLoading", "正在加载字幕…");
    return;
  }
  sidebarDom.emptyEl.hidden = true;

  if (visibleEntries.length > SIDEBAR_VIRTUALIZE_THRESHOLD) {
    const activeIdx = followPlayback && activeEntryId && !searchQuery.trim()
      ? visibleEntries.findIndex((e) => e.id === activeEntryId) : -1;
    renderVirtualizedWindow(true, activeIdx >= 0 ? activeIdx : undefined);
    if (activeIdx >= 0 && !userScrollIntent) scrollToEntryId(activeEntryId);
    return;
  }

  virtualWindowStart = -1;
  virtualWindowEnd = -1;
  const list = sidebarDom.listEl;
  const terms = tokenizeTranscriptQuery(searchQuery);
  const queryKey = searchQuery.trim();
  const transTop = settings.order !== "orig-top";
  const chapters: VideoChapter[] = !terms.length && captionSession.videoMetadata &&
    Array.isArray(captionSession.videoMetadata.chapters)
    ? captionSession.videoMetadata.chapters.slice().sort((a, b) => a.startMs - b.startMs)
    : [];

  const nextRowById = new Map<string, HTMLElement>();
  const frag = document.createDocumentFragment();
  let nextChapterIdx = 0;

  for (const entry of visibleEntries) {
    while (nextChapterIdx < chapters.length && chapters[nextChapterIdx].startMs <= entry.startMs + 500) {
      frag.appendChild(buildChapterNode(chapters[nextChapterIdx++]));
    }
    const row = buildOrPatchRow(entry, terms, transTop, queryKey);
    nextRowById.set(entry.id, row);
    frag.appendChild(row);
  }

  rowById = nextRowById;
  list.replaceChildren(frag);
}

function setActiveRow(nextId: string, allowScroll: boolean): void {
  if (nextId === activeEntryId) return;
  const prevRow = activeEntryId ? rowById.get(activeEntryId) : null;
  if (prevRow) prevRow.classList.remove("ytds-ts-active");
  activeEntryId = nextId;
  const nextRow = activeEntryId ? rowById.get(activeEntryId) : null;
  if (nextRow) nextRow.classList.add("ytds-ts-active");
  if (allowScroll && followPlayback && sidebarOpen && !searchQuery.trim() && activeEntryId) {
    scrollToEntryId(activeEntryId);
  }
  updateBadgeAndControls();
}

export function syncTranscriptPlayback(timeMs: number, activeGroupIdx?: number): void {
  if (contentHooks.syncTranscriptSidebar) {
    contentHooks.syncTranscriptSidebar();
    return;
  }
  lastPlaybackTimeMs = Number(timeMs) || 0;
  lastPlaybackGroupIdx = typeof activeGroupIdx === "number" ? activeGroupIdx : -1;
  if (!sidebarDom || !allEntries.length) return;
  const idx = activeTranscriptIndex(allEntries, timeMs, activeGroupIdx);
  const nextId = idx >= 0 ? allEntries[idx].id : "";
  setActiveRow(nextId, true);
}

export function notifyTranscriptDataChanged(immediate = false): void {
  if (contentHooks.syncTranscriptSidebar) {
    contentHooks.syncTranscriptSidebar();
    return;
  }
  if (!sidebarDom && canMountTranscriptSidebar()) {
    ensureTranscriptSidebar();
  }
  if (!sidebarDom) return;
  if (immediate) {
    if (dataRenderTimer) { clearTimeout(dataRenderTimer); dataRenderTimer = null; }
    renderTranscriptList();
    return;
  }
  if (dataRenderTimer) return;
  dataRenderTimer = setTimeout(() => {
    dataRenderTimer = null;
    renderTranscriptList();
  }, 120);
}

export function ensureTranscriptSidebar(): HTMLElement | null {
  if (contentHooks.syncTranscriptSidebar) {
    contentHooks.syncTranscriptSidebar();
    return null;
  }
  if (!canMountTranscriptSidebar()) {
    removeTranscriptSidebar();
    return null;
  }
  loadSidebarOpenPref();
  const container = findSecondaryContainer();
  if (!container) return null;
  if (sidebarDom && sidebarDom.root.isConnected && sidebarDom.root.parentNode === container) {
    if (container.firstChild !== sidebarDom.root) {
      container.insertBefore(sidebarDom.root, container.firstChild);
    }
    return sidebarDom.root;
  }
  if (!sidebarDom) {
    const stale = document.getElementById(TRANSCRIPT_SIDEBAR_ID);
    if (stale) stale.remove();
    sidebarDom = createSidebarDom();
    applySidebarOpenState();
  }
  if (container.firstChild && container.firstChild !== sidebarDom.root) {
    container.insertBefore(sidebarDom.root, container.firstChild);
  } else if (sidebarDom.root.parentNode !== container) {
    container.appendChild(sidebarDom.root);
  }
  if (!unsubSessionEvents && typeof onCaptionSessionEvent === "function") {
    unsubSessionEvents = onCaptionSessionEvent((evt) => {
      if (evt.kind === "units-committed" || evt.kind === "track-changed" || evt.kind === "metadata-changed") {
        notifyTranscriptDataChanged(!!evt.immediate);
      }
    });
  }
  if (!detachHeightSync) {
    detachHeightSync = attachSidebarHeightSync(
      sidebarDom,
      () => (typeof getPlayer === "function" ? getPlayer() : null),
      () => sidebarOpen
    );
  }
  renderTranscriptList();
  return sidebarDom.root;
}

export function observeTranscriptSidebarMount(): void {
  registerWatchHostMount({
    id: "transcript-sidebar",
    needsMount: () => {
      if (!canMountTranscriptSidebar()) return false;
      if (sidebarDom && sidebarDom.root.isConnected) {
        const parent = sidebarDom.root.parentElement;
        if (parent && !parent.hidden) return false;
      }
      return true;
    },
    mount: () => { ensureTranscriptSidebar(); }
  });
}

export function syncTranscriptSidebar(): void {
  if (contentHooks.syncTranscriptSidebar) {
    contentHooks.syncTranscriptSidebar();
    return;
  }
  if (!canMountTranscriptSidebar()) {
    removeTranscriptSidebar();
    notifyWatchHostChanged();
    return;
  }
  observeTranscriptSidebarMount();
  ensureTranscriptSidebar();
  notifyWatchHostChanged();
}

export function removeTranscriptSidebar(): void {
  if (dataRenderTimer) { clearTimeout(dataRenderTimer); dataRenderTimer = null; }
  if (copyFeedbackTimer) { clearTimeout(copyFeedbackTimer); copyFeedbackTimer = null; }
  if (programmaticScrollTimer) { clearTimeout(programmaticScrollTimer); programmaticScrollTimer = null; }
  if (virtualScrollFrame != null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(virtualScrollFrame);
  }
  virtualScrollFrame = null;
  if (unsubSessionEvents) {
    unsubSessionEvents();
    unsubSessionEvents = null;
  }
  if (detachHeightSync) {
    detachHeightSync();
    detachHeightSync = null;
  }
  allEntries = [];
  visibleEntries = [];
  entryById.clear();
  rowById.clear();
  rowRecordsById.clear();
  rowHeightsById.clear();
  estimatedTranslatedPx = VIRTUAL_TRANSLATED_ROW_PX;
  estimatedUntranslatedPx = VIRTUAL_UNTRANSLATED_ROW_PX;
  estimatedTranslatedLocked = false;
  estimatedUntranslatedLocked = false;
  retranslatingIds.clear();
  pendingStatusAction = null;
  pendingDeferredRender = false;
  virtualWindowStart = -1;
  virtualWindowEnd = -1;
  activeEntryId = "";
  lastPlaybackTimeMs = -1;
  lastPlaybackGroupIdx = -1;
  searchQuery = "";
  selectedTermSource = "";
  followPlayback = true;
  programmaticScrolling = false;
  userScrollIntent = false;
  userScrollIntentAt = 0;
  if (sidebarDom) {
    sidebarDom.root.remove();
    sidebarDom = null;
  }
}

export function stopTranscriptSidebar(): void {
  unregisterWatchHostMount("transcript-sidebar");
  removeTranscriptSidebar();
}
