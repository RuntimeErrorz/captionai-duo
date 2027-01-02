// DOM builders for the interactive bilingual transcript sidebar.

import { formatTranscriptTime } from "../shared/transcript.ts";
import type { TranscriptEntry, VideoChapter } from "../shared/types.ts";
import { t } from "./state-ui.ts";
import { appendHighlightedText } from "./transcript-data.ts";

export interface SidebarDom {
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
  statusRowEl: HTMLElement;
  copyStatusEl: HTMLElement;
  statusActionBtn: HTMLButtonElement;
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

export interface SidebarDomCallbacks {
  sidebarId: string;
  onToggleOpen: () => void;
  onStatusAction: () => void;
  onSearchInput: (value: string) => void;
  onSearchClear: () => void;
  onToggleFollow: () => void;
  onJumpCurrent: () => void;
  onCopyMd: () => void;
  onTermKeep: () => void;
  onTermSave: () => void;
  onTermClose: () => void;
  onListMouseUp: (listEl: HTMLElement) => void;
  onListDblClick: (listEl: HTMLElement, termTargetInput: HTMLInputElement) => void;
  onUserScrollIntent: () => void;
  onScrollEnd: () => void;
  onListScroll: () => void;
}

export function buildChapterNode(ch: VideoChapter): HTMLElement {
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
  return chEl;
}

export function populateSidebarRow(
  row: HTMLElement,
  entry: TranscriptEntry,
  options: {
    terms: string[];
    transTop: boolean;
    active: boolean;
    busy: boolean;
    onTimeClick: (entryId: string, e: Event) => void;
    onRetranslateClick: (entryId: string, e: Event) => void;
  }
): void {
  row.dataset.entryId = entry.id;
  row.classList.toggle("ytds-ts-untranslated", !entry.translated);
  row.classList.toggle("ytds-ts-active", options.active);
  row.classList.toggle("ytds-ts-retranslating", options.busy);

  const timeEl = document.createElement("button");
  timeEl.type = "button";
  timeEl.className = "ytds-ts-time";
  timeEl.dataset.entryId = entry.id;
  timeEl.textContent = formatTranscriptTime(entry.startMs);
  timeEl.addEventListener("click", (e: Event) => options.onTimeClick(entry.id, e));

  const contentEl = document.createElement("div");
  contentEl.className = "ytds-ts-lines";

  const transText = entry.translation;
  const origText = entry.source;
  const addLine = (text: string, cls: string) => {
    if (!text) return;
    const lineEl = document.createElement("span");
    lineEl.className = cls;
    appendHighlightedText(lineEl, text, options.terms);
    contentEl.appendChild(lineEl);
  };

  if (options.transTop) {
    addLine(transText, "ytds-ts-primary ytds-ts-trans");
    addLine(origText, (transText ? "ytds-ts-secondary" : "ytds-ts-primary") + " ytds-ts-orig");
  } else {
    addLine(origText, "ytds-ts-primary ytds-ts-orig");
    addLine(transText, "ytds-ts-secondary ytds-ts-trans");
  }

  const children: HTMLElement[] = [timeEl, contentEl];
  if (entry.translated && entry.firstGroup >= 0 && entry.lastGroup >= entry.firstGroup) {
    const reBtn = document.createElement("button");
    reBtn.type = "button";
    reBtn.className = "ytds-ts-retranslate";
    reBtn.dataset.entryId = entry.id;
    reBtn.disabled = options.busy;
    reBtn.textContent = "↻";
    const label = t("transcriptRetranslateRow", "重新翻译这一句");
    reBtn.title = label;
    reBtn.setAttribute("aria-label", label);
    reBtn.addEventListener("click", (e: Event) => options.onRetranslateClick(entry.id, e));
    children.push(reBtn);
  }
  row.replaceChildren(...children);
}

export function buildSidebarDom(cb: SidebarDomCallbacks): SidebarDom {
  const root = document.createElement("section");
  root.id = cb.sidebarId;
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
  headerBtn.addEventListener("click", cb.onToggleOpen);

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

  const statusRowEl = document.createElement("div");
  statusRowEl.className = "ytds-ts-status-bar";
  statusRowEl.hidden = true;
  const copyStatusEl = document.createElement("span");
  copyStatusEl.className = "ytds-ts-status";
  copyStatusEl.setAttribute("role", "status");
  copyStatusEl.setAttribute("aria-live", "polite");
  copyStatusEl.hidden = true;
  const statusActionBtn = document.createElement("button");
  statusActionBtn.type = "button";
  statusActionBtn.className = "ytds-ts-action-btn ytds-ts-status-action";
  statusActionBtn.hidden = true;
  statusActionBtn.addEventListener("click", cb.onStatusAction);
  statusRowEl.appendChild(copyStatusEl);
  statusRowEl.appendChild(statusActionBtn);

  actions.appendChild(followBtn);
  actions.appendChild(copyMdBtn);
  toolbar.appendChild(searchWrap);
  toolbar.appendChild(actions);
  toolbar.appendChild(statusRowEl);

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

  for (const inputEl of [searchInput, termTargetInput]) {
    for (const keyEvt of ["keydown", "keyup", "keypress"]) {
      inputEl.addEventListener(keyEvt, (e: Event) => {
        e.stopPropagation();
        if (keyEvt !== "keydown") return;
        const ke = e as KeyboardEvent;
        if (inputEl === searchInput && ke.key === "Escape" && searchInput.value) {
          searchInput.value = "";
          cb.onSearchClear();
        } else if (inputEl === termTargetInput && ke.key === "Escape") {
          cb.onTermClose();
        } else if (inputEl === termTargetInput && ke.key === "Enter") {
          ke.preventDefault();
          cb.onTermSave();
        }
      });
    }
  }
  termKeepBtn.addEventListener("click", cb.onTermKeep);
  termSaveBtn.addEventListener("click", cb.onTermSave);
  termCloseBtn.addEventListener("click", cb.onTermClose);
  listEl.addEventListener("mouseup", () => cb.onListMouseUp(listEl));
  listEl.addEventListener("dblclick", () => cb.onListDblClick(listEl, termTargetInput));
  searchInput.addEventListener("input", () => cb.onSearchInput(searchInput.value));
  searchClearBtn.addEventListener("click", () => {
    searchInput.value = "";
    cb.onSearchClear();
    searchInput.focus();
  });
  followBtn.addEventListener("click", cb.onToggleFollow);
  jumpCurrentBtn.addEventListener("click", cb.onJumpCurrent);
  copyMdBtn.addEventListener("click", cb.onCopyMd);
  listEl.addEventListener("wheel", cb.onUserScrollIntent, { passive: true });
  listEl.addEventListener("touchmove", cb.onUserScrollIntent, { passive: true });
  listEl.addEventListener("pointerdown", cb.onUserScrollIntent, { passive: true });
  listEl.addEventListener("scrollend", cb.onScrollEnd, { passive: true });
  listEl.addEventListener("scroll", cb.onListScroll, { passive: true });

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
    statusRowEl,
    copyStatusEl,
    statusActionBtn,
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
