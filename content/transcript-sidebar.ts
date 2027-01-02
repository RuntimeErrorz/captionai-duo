// Interactive, zero-extra-token bilingual transcript sidebar mounted in
// YouTube's right column (#secondary-inner). Reads strictly from local
// captionSession caches & ledger: live highlight + auto-scroll, click-to-seek,
// full-video bilingual search, select-to-lock terminology (including one-click
// "Keep original" for acronyms like ASR / JSONL / RPD), and Markdown copy.

import {
  activeTranscriptIndex,
  buildTranscriptMarkdown,
  filterTranscriptEntries,
  formatTranscriptTime,
  tokenizeTranscriptQuery
} from "../shared/transcript.ts";
import type { TranscriptEntry, VideoChapter } from "../shared/types.ts";
import { contentHooks } from "./dom-hooks.ts";
import { videoTitle } from "./export.ts";
import { captionSession } from "./session.ts";
import {
  extensionContextAlive,
  getVideo,
  settings,
  t,
  videoIdFromLocation
} from "./state-ui.ts";
import {
  appendHighlightedText,
  buildSessionTranscriptEntries,
  cleanSelectedTranscriptTerm,
  copyTextToClipboard,
  findSecondaryContainer,
  isVisibleContainer,
  persistSidebarGlossaryTerm,
  readOrigSelectionInContainer,
  requestAiTopicForLockedTerm
} from "./transcript-data.ts";

export { buildSessionTranscriptEntries, cleanSelectedTranscriptTerm };

export const TRANSCRIPT_SIDEBAR_ID = "ytds-transcript-sidebar";
export const TRANSCRIPT_SIDEBAR_OPEN_KEY = "ytdsTranscriptSidebarOpen";

interface SidebarDom {
  root: HTMLElement;
  headerBtn: HTMLButtonElement;
  titleEl: HTMLElement;
  badgeEl: HTMLElement;
  chevronEl: HTMLElement;
  bodyEl: HTMLElement;
  searchInput: HTMLInputElement;
  searchClearBtn: HTMLButtonElement;
  followBtn: HTMLButtonElement;
  copyMdBtn: HTMLButtonElement;
  copyStatusEl: HTMLElement;
  listEl: HTMLElement;
  emptyEl: HTMLElement;
  jumpCurrentBtn: HTMLButtonElement;
  termBarEl: HTMLElement;
  termSourceEl: HTMLElement;
  termKeepBtn: HTMLButtonElement;
  termTargetInput: HTMLInputElement;
  termSaveBtn: HTMLButtonElement;
  termCloseBtn: HTMLButtonElement;
}

let sidebarDom: SidebarDom | null = null;
let sidebarOpen = true;
let sidebarPrefLoaded = false;
let followPlayback = true;
let searchQuery = "";
let selectedTermSource = "";
let programmaticScrollUntil = 0;
let allEntries: TranscriptEntry[] = [];
let visibleEntries: TranscriptEntry[] = [];
let rowById = new Map<string, HTMLElement>();
let activeEntryId = "";
let dataRenderTimer: ReturnType<typeof setTimeout> | null = null;
let copyFeedbackTimer: ReturnType<typeof setTimeout> | null = null;
let mountObserver: MutationObserver | null = null;
let mountObserverRoot: Node | null = null;
let mountCheckPending = false;
let mountFrameId: number | null = null;

function isWatchPage(): boolean {
  if (typeof location !== "object" || !location) return false;
  const pathname = String(location.pathname || "");
  if (pathname.startsWith("/shorts/")) return false;
  return !!videoIdFromLocation();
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
  if (searchQuery.trim()) {
    sidebarDom.badgeEl.textContent = `${visibleEntries.length}/${total}`;
  } else if (total > 0 && translated > 0 && translated < total) {
    sidebarDom.badgeEl.textContent = `${translated}/${total}`;
  } else if (total > 0) {
    sidebarDom.badgeEl.textContent = String(total);
  } else {
    sidebarDom.badgeEl.textContent = "0";
  }
  sidebarDom.searchClearBtn.hidden = !searchQuery;
  sidebarDom.followBtn.classList.toggle("ytds-ts-btn-on", followPlayback);
  sidebarDom.followBtn.setAttribute("aria-pressed", String(followPlayback));
  sidebarDom.jumpCurrentBtn.hidden = !sidebarOpen || followPlayback || !activeEntryId || !!searchQuery.trim();
}

function applySidebarOpenState(): void {
  if (!sidebarDom) return;
  sidebarDom.root.classList.toggle("ytds-ts-open", sidebarOpen);
  sidebarDom.headerBtn.setAttribute("aria-expanded", String(sidebarOpen));
  sidebarDom.bodyEl.hidden = !sidebarOpen;
  updateBadgeAndControls();
}

function scrollRowIntoView(row: HTMLElement): void {
  if (!sidebarDom || !sidebarOpen) return;
  const list = sidebarDom.listEl;
  const listHeight = list.clientHeight;
  if (!listHeight) return;
  const targetTop = Math.max(0, row.offsetTop - Math.round(listHeight * 0.28));
  programmaticScrollUntil = Date.now() + 350;
  if (typeof list.scrollTo === "function") {
    list.scrollTo({ top: targetTop, behavior: "smooth" });
  } else {
    list.scrollTop = targetTop;
  }
}

export function seekTranscriptToMs(startMs: number): boolean {
  const video = getVideo();
  if (!video) return false;
  const seconds = Math.max(0, Number(startMs) || 0) / 1000;
  video.currentTime = seconds;
  return true;
}

function showSidebarStatus(text: string, isError = false): void {
  if (!sidebarDom) return;
  sidebarDom.copyStatusEl.textContent = text;
  sidebarDom.copyStatusEl.hidden = !text;
  sidebarDom.copyStatusEl.classList.toggle("ytds-ts-status-err", isError);
  if (copyFeedbackTimer) clearTimeout(copyFeedbackTimer);
  if (text) {
    copyFeedbackTimer = setTimeout(() => {
      copyFeedbackTimer = null;
      if (sidebarDom) sidebarDom.copyStatusEl.hidden = true;
    }, 2200);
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

export async function lockSelectedTranscriptTerm(
  sourceValue?: string,
  targetValue?: string
): Promise<boolean> {
  const source = sourceValue != null ? sourceValue : selectedTermSource;
  const target = targetValue != null
    ? targetValue
    : (sidebarDom ? sidebarDom.termTargetInput.value : "");
  const outcome = await persistSidebarGlossaryTerm(source, target);
  if (!outcome.ok) {
    if (outcome.reason === "nochannel") {
      showSidebarStatus(t("transcriptTermNoChannel", "未检测到频道信息"), true);
    } else if (outcome.reason === "storage") {
      showSidebarStatus(t("transcriptTermLockFailed", "保存术语失败"), true);
    }
    return false;
  }
  closeTermBar();
  showSidebarStatus(
    t("transcriptTermLocked", `已锁入术语：${outcome.source} → ${outcome.target}`, [outcome.source, outcome.target]),
    false
  );
  // Asynchronously let AI classify and file the locked term into cross-channel
  // topic(s) without blocking playback or extra UI steps.
  requestAiTopicForLockedTerm(outcome.source, outcome.target, outcome.channelId, (topics) => {
    const label = topics.join(" / ");
    showSidebarStatus(
      t("transcriptTermLockedTopic", `已归入主题「${label}」：${outcome.source} → ${outcome.target}`, [label, outcome.source, outcome.target]),
      false
    );
  });
  return true;
}

export async function copyTranscriptMarkdown(): Promise<boolean> {
  const target = visibleEntries.length ? visibleEntries : allEntries;
  if (!target.length) return false;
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

function createSidebarDom(): SidebarDom {
  const root = document.createElement("section");
  root.id = TRANSCRIPT_SIDEBAR_ID;
  root.className = "ytds-ts-root";
  root.setAttribute("aria-label", t("transcriptTitle", "双语逐字稿"));

  const headerBtn = document.createElement("button");
  headerBtn.type = "button";
  headerBtn.className = "ytds-ts-header";
  headerBtn.setAttribute("aria-expanded", "false");

  const headerLeft = document.createElement("span");
  headerLeft.className = "ytds-ts-header-left";
  const titleEl = document.createElement("span");
  titleEl.className = "ytds-ts-title";
  titleEl.textContent = t("transcriptTitle", "双语逐字稿");
  const badgeEl = document.createElement("span");
  badgeEl.className = "ytds-ts-badge";
  badgeEl.textContent = "0";
  headerLeft.appendChild(titleEl);
  headerLeft.appendChild(badgeEl);

  const chevronEl = document.createElement("span");
  chevronEl.className = "ytds-ts-chevron";
  chevronEl.setAttribute("aria-hidden", "true");
  if (typeof document.createElementNS === "function") {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", "M6 9l6 6 6-6");
    svg.appendChild(path);
    chevronEl.appendChild(svg);
  } else {
    chevronEl.textContent = "▾";
  }

  headerBtn.appendChild(headerLeft);
  headerBtn.appendChild(chevronEl);
  headerBtn.addEventListener("click", () => {
    sidebarOpen = !sidebarOpen;
    saveSidebarOpenPref(sidebarOpen);
    applySidebarOpenState();
    if (sidebarOpen) {
      renderTranscriptList();
      const activeRow = activeEntryId ? rowById.get(activeEntryId) : null;
      if (activeRow && followPlayback) scrollRowIntoView(activeRow);
    }
  });

  const bodyEl = document.createElement("div");
  bodyEl.className = "ytds-ts-body";
  bodyEl.hidden = true;

  const toolbar = document.createElement("div");
  toolbar.className = "ytds-ts-toolbar";

  const searchWrap = document.createElement("div");
  searchWrap.className = "ytds-ts-search-wrap";
  const searchInput = document.createElement("input");
  searchInput.type = "search";
  searchInput.className = "ytds-ts-search";
  searchInput.placeholder = t("transcriptSearchPlaceholder", "搜索中英文逐字稿…");
  searchInput.setAttribute("aria-label", t("transcriptSearchPlaceholder", "搜索中英文逐字稿…"));
  const searchClearBtn = document.createElement("button");
  searchClearBtn.type = "button";
  searchClearBtn.className = "ytds-ts-search-clear";
  searchClearBtn.textContent = "×";
  searchClearBtn.hidden = true;
  searchClearBtn.setAttribute("aria-label", t("transcriptSearchClear", "清除搜索"));
  searchWrap.appendChild(searchInput);
  searchWrap.appendChild(searchClearBtn);

  const actions = document.createElement("div");
  actions.className = "ytds-ts-actions";
  const followBtn = document.createElement("button");
  followBtn.type = "button";
  followBtn.className = "ytds-ts-action-btn ytds-ts-btn-on";
  followBtn.textContent = t("transcriptFollow", "跟随");
  followBtn.title = t("transcriptFollowTitle", "随播放自动高亮并滚动");
  followBtn.setAttribute("aria-pressed", "true");

  const copyMdBtn = document.createElement("button");
  copyMdBtn.type = "button";
  copyMdBtn.className = "ytds-ts-action-btn";
  copyMdBtn.textContent = t("transcriptCopyMd", "复制 MD");
  copyMdBtn.title = t("transcriptCopyMdTitle", "复制带时间戳的 Markdown 笔记");

  const copyStatusEl = document.createElement("span");
  copyStatusEl.className = "ytds-ts-status";
  copyStatusEl.setAttribute("role", "status");
  copyStatusEl.setAttribute("aria-live", "polite");
  copyStatusEl.hidden = true;

  actions.appendChild(followBtn);
  actions.appendChild(copyMdBtn);
  toolbar.appendChild(searchWrap);
  toolbar.appendChild(actions);
  toolbar.appendChild(copyStatusEl);

  const listWrap = document.createElement("div");
  listWrap.className = "ytds-ts-list-wrap";

  const listEl = document.createElement("div");
  listEl.className = "ytds-ts-list";
  listEl.setAttribute("role", "list");

  const emptyEl = document.createElement("div");
  emptyEl.className = "ytds-ts-empty";
  emptyEl.textContent = t("transcriptLoading", "正在加载字幕…");

  const jumpCurrentBtn = document.createElement("button");
  jumpCurrentBtn.type = "button";
  jumpCurrentBtn.className = "ytds-ts-jump-current";
  jumpCurrentBtn.textContent = t("transcriptJumpCurrent", "回到当前句");
  jumpCurrentBtn.hidden = true;

  listWrap.appendChild(listEl);
  listWrap.appendChild(emptyEl);
  listWrap.appendChild(jumpCurrentBtn);

  const termBarEl = document.createElement("div");
  termBarEl.className = "ytds-ts-term-bar";
  termBarEl.hidden = true;

  const termRowTop = document.createElement("div");
  termRowTop.className = "ytds-ts-term-top";
  const termSourceEl = document.createElement("span");
  termSourceEl.className = "ytds-ts-term-src";
  const termTopRight = document.createElement("div");
  termTopRight.className = "ytds-ts-term-top-actions";
  const termKeepBtn = document.createElement("button");
  termKeepBtn.type = "button";
  termKeepBtn.className = "ytds-ts-action-btn ytds-ts-term-keep";
  termKeepBtn.textContent = t("transcriptTermKeepOriginal", "保留原文");
  termKeepBtn.title = t("transcriptTermKeepOriginalTitle", "锁定为保留英文原词（如 ASR / JSONL / RPD）");
  const termCloseBtn = document.createElement("button");
  termCloseBtn.type = "button";
  termCloseBtn.className = "ytds-ts-term-close";
  termCloseBtn.textContent = "×";
  termCloseBtn.setAttribute("aria-label", t("transcriptTermCancel", "关闭"));
  termTopRight.appendChild(termKeepBtn);
  termTopRight.appendChild(termCloseBtn);
  termRowTop.appendChild(termSourceEl);
  termRowTop.appendChild(termTopRight);

  const termRowEdit = document.createElement("div");
  termRowEdit.className = "ytds-ts-term-edit";
  const termTargetInput = document.createElement("input");
  termTargetInput.type = "text";
  termTargetInput.className = "ytds-ts-term-input";
  termTargetInput.placeholder = t("transcriptTermPlaceholder", "输入期望译文，回车锁入术语…");
  termTargetInput.setAttribute("aria-label", termTargetInput.placeholder);
  const termSaveBtn = document.createElement("button");
  termSaveBtn.type = "button";
  termSaveBtn.className = "ytds-ts-action-btn ytds-ts-btn-on ytds-ts-term-save";
  termSaveBtn.textContent = t("transcriptTermLockBtn", "锁词");
  termRowEdit.appendChild(termTargetInput);
  termRowEdit.appendChild(termSaveBtn);

  termBarEl.appendChild(termRowTop);
  termBarEl.appendChild(termRowEdit);

  bodyEl.appendChild(toolbar);
  bodyEl.appendChild(listWrap);
  bodyEl.appendChild(termBarEl);
  root.appendChild(headerBtn);
  root.appendChild(bodyEl);

  // Stop YouTube keyboard shortcuts (Space / J / K / L / F) from hijacking inputs.
  for (const inputEl of [searchInput, termTargetInput]) {
    for (const keyEvt of ["keydown", "keyup", "keypress"]) {
      inputEl.addEventListener(keyEvt, (e: Event) => {
        e.stopPropagation();
        if (keyEvt !== "keydown") return;
        const ke = e as KeyboardEvent;
        if (inputEl === searchInput && ke.key === "Escape" && searchQuery) {
          searchQuery = "";
          searchInput.value = "";
          renderTranscriptList();
        } else if (inputEl === termTargetInput && ke.key === "Escape") {
          closeTermBar();
        } else if (inputEl === termTargetInput && ke.key === "Enter") {
          ke.preventDefault();
          void lockSelectedTranscriptTerm();
        }
      });
    }
  }
  termKeepBtn.addEventListener("click", () => {
    if (selectedTermSource) void lockSelectedTranscriptTerm(selectedTermSource, selectedTermSource);
  });
  termSaveBtn.addEventListener("click", () => { void lockSelectedTranscriptTerm(); });
  termCloseBtn.addEventListener("click", () => { closeTermBar(); });
  listEl.addEventListener("mouseup", () => {
    const picked = readOrigSelectionInContainer(listEl);
    if (picked) openTranscriptTermLock(picked);
  });
  listEl.addEventListener("dblclick", () => {
    const picked = readOrigSelectionInContainer(listEl);
    if (picked) {
      openTranscriptTermLock(picked);
      termTargetInput.focus();
    }
  });
  searchInput.addEventListener("input", () => {
    searchQuery = searchInput.value;
    renderTranscriptList();
  });
  searchClearBtn.addEventListener("click", () => {
    searchQuery = "";
    searchInput.value = "";
    renderTranscriptList();
    searchInput.focus();
  });
  followBtn.addEventListener("click", () => {
    followPlayback = !followPlayback;
    updateBadgeAndControls();
    if (followPlayback && activeEntryId) {
      const row = rowById.get(activeEntryId);
      if (row) scrollRowIntoView(row);
    }
  });
  jumpCurrentBtn.addEventListener("click", () => {
    followPlayback = true;
    updateBadgeAndControls();
    const row = activeEntryId ? rowById.get(activeEntryId) : null;
    if (row) scrollRowIntoView(row);
  });
  copyMdBtn.addEventListener("click", () => { void copyTranscriptMarkdown(); });

  listEl.addEventListener("scroll", () => {
    if (!followPlayback) return;
    if (Date.now() <= programmaticScrollUntil) return;
    followPlayback = false;
    updateBadgeAndControls();
  }, { passive: true });

  return {
    root,
    headerBtn,
    titleEl,
    badgeEl,
    chevronEl,
    bodyEl,
    searchInput,
    searchClearBtn,
    followBtn,
    copyMdBtn,
    copyStatusEl,
    listEl,
    emptyEl,
    jumpCurrentBtn,
    termBarEl,
    termSourceEl,
    termKeepBtn,
    termTargetInput,
    termSaveBtn,
    termCloseBtn
  };
}

export function renderTranscriptList(): void {
  allEntries = buildSessionTranscriptEntries();
  visibleEntries = filterTranscriptEntries(allEntries, searchQuery);
  if (!sidebarDom) return;
  updateBadgeAndControls();
  if (!sidebarOpen) return;

  const list = sidebarDom.listEl;
  const terms = tokenizeTranscriptQuery(searchQuery);
  const transTop = settings.order !== "orig-top";
  const chapters: VideoChapter[] = !terms.length && captionSession.videoMetadata &&
    Array.isArray(captionSession.videoMetadata.chapters)
    ? captionSession.videoMetadata.chapters.slice().sort((a, b) => a.startMs - b.startMs)
    : [];

  rowById = new Map();
  const frag = document.createDocumentFragment();
  let nextChapterIdx = 0;

  for (const entry of visibleEntries) {
    while (nextChapterIdx < chapters.length && chapters[nextChapterIdx].startMs <= entry.startMs + 500) {
      const ch = chapters[nextChapterIdx++];
      const chEl = document.createElement("div");
      chEl.className = "ytds-ts-chapter";
      const chTime = document.createElement("span");
      chTime.className = "ytds-ts-chapter-time";
      chTime.textContent = formatTranscriptTime(ch.startMs);
      const chTitle = document.createElement("span");
      chTitle.className = "ytds-ts-chapter-title";
      chTitle.textContent = ch.title;
      chEl.appendChild(chTime);
      chEl.appendChild(chTitle);
      frag.appendChild(chEl);
    }

    const row = document.createElement("div");
    row.className = "ytds-ts-item";
    row.setAttribute("role", "listitem");
    row.dataset.entryId = entry.id;
    if (!entry.translated) row.classList.add("ytds-ts-untranslated");
    if (entry.id === activeEntryId) row.classList.add("ytds-ts-active");

    const timeEl = document.createElement("button");
    timeEl.type = "button";
    timeEl.className = "ytds-ts-time";
    timeEl.textContent = formatTranscriptTime(entry.startMs);
    timeEl.addEventListener("click", (e: Event) => {
      e.stopPropagation();
      seekTranscriptToMs(entry.startMs);
      setActiveRow(entry.id, false);
    });

    const contentEl = document.createElement("div");
    contentEl.className = "ytds-ts-lines";

    const transText = entry.translation;
    const origText = entry.source;
    const addLine = (text: string, cls: string) => {
      if (!text) return;
      const lineEl = document.createElement("span");
      lineEl.className = cls;
      appendHighlightedText(lineEl, text, terms);
      contentEl.appendChild(lineEl);
    };

    if (transTop) {
      addLine(transText, "ytds-ts-primary ytds-ts-trans");
      addLine(origText, (transText ? "ytds-ts-secondary" : "ytds-ts-primary") + " ytds-ts-orig");
    } else {
      addLine(origText, "ytds-ts-primary ytds-ts-orig");
      addLine(transText, "ytds-ts-secondary ytds-ts-trans");
    }

    row.appendChild(timeEl);
    row.appendChild(contentEl);
    row.addEventListener("click", () => {
      // If the user dragged to select a word/phrase in the transcript, keep
      // the selection open for term-locking instead of seeking the video.
      if (typeof window !== "undefined" && typeof window.getSelection === "function") {
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed && sel.toString().trim()) return;
      }
      seekTranscriptToMs(entry.startMs);
      setActiveRow(entry.id, false);
    });
    rowById.set(entry.id, row);
    frag.appendChild(row);
  }

  list.replaceChildren(frag);
  if (!visibleEntries.length) {
    sidebarDom.emptyEl.hidden = false;
    sidebarDom.emptyEl.textContent = allEntries.length
      ? t("transcriptNoMatch", "没有匹配的字幕")
      : t("transcriptLoading", "正在加载字幕…");
  } else {
    sidebarDom.emptyEl.hidden = true;
  }
}

function setActiveRow(nextId: string, allowScroll: boolean): void {
  if (nextId === activeEntryId) return;
  const prevRow = activeEntryId ? rowById.get(activeEntryId) : null;
  if (prevRow) prevRow.classList.remove("ytds-ts-active");
  activeEntryId = nextId;
  const nextRow = activeEntryId ? rowById.get(activeEntryId) : null;
  if (nextRow) {
    nextRow.classList.add("ytds-ts-active");
    if (allowScroll && followPlayback && sidebarOpen && !searchQuery.trim()) {
      scrollRowIntoView(nextRow);
    }
  }
  updateBadgeAndControls();
}

export function syncTranscriptPlayback(timeMs: number, activeGroupIdx?: number): void {
  if (contentHooks.syncTranscriptSidebar) {
    contentHooks.syncTranscriptSidebar();
    return;
  }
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
  if (!sidebarDom && settings.enabled && isWatchPage()) {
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
  if (!settings.enabled || !isWatchPage()) {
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
  renderTranscriptList();
  return sidebarDom.root;
}

function scheduleEnsureSidebar(): void {
  if (typeof requestAnimationFrame !== "function") {
    ensureTranscriptSidebar();
    return;
  }
  if (mountCheckPending) return;
  mountCheckPending = true;
  mountFrameId = requestAnimationFrame(() => {
    mountCheckPending = false;
    mountFrameId = null;
    if (!extensionContextAlive()) {
      stopTranscriptSidebar();
      return;
    }
    ensureTranscriptSidebar();
  });
}

export function observeTranscriptSidebarMount(): void {
  if (typeof MutationObserver !== "function") return;
  const root = document.body || document.documentElement;
  if (!root || mountObserverRoot === root) return;
  if (mountObserver) mountObserver.disconnect();
  mountObserverRoot = root;
  mountObserver = new MutationObserver(() => {
    if (mountCheckPending || !settings.enabled) return;
    if (sidebarDom && sidebarDom.root.isConnected &&
        isVisibleContainer(sidebarDom.root.parentNode as Element | null)) {
      return;
    }
    if (!isWatchPage()) return;
    scheduleEnsureSidebar();
  });
  mountObserver.observe(root, { childList: true, subtree: true });
}

export function syncTranscriptSidebar(): void {
  if (contentHooks.syncTranscriptSidebar) {
    contentHooks.syncTranscriptSidebar();
    return;
  }
  if (!settings.enabled || !isWatchPage()) {
    removeTranscriptSidebar();
    return;
  }
  observeTranscriptSidebarMount();
  ensureTranscriptSidebar();
}

export function removeTranscriptSidebar(): void {
  if (dataRenderTimer) { clearTimeout(dataRenderTimer); dataRenderTimer = null; }
  if (copyFeedbackTimer) { clearTimeout(copyFeedbackTimer); copyFeedbackTimer = null; }
  allEntries = [];
  visibleEntries = [];
  rowById.clear();
  activeEntryId = "";
  searchQuery = "";
  selectedTermSource = "";
  followPlayback = true;
  if (sidebarDom) {
    sidebarDom.root.remove();
    sidebarDom = null;
  }
}

export function stopTranscriptSidebar(): void {
  mountCheckPending = false;
  if (mountFrameId != null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(mountFrameId);
    mountFrameId = null;
  }
  if (mountObserver) mountObserver.disconnect();
  mountObserver = null;
  mountObserverRoot = null;
  removeTranscriptSidebar();
}
