// DOM builders for the interactive bilingual transcript sidebar.

import { formatTranscriptTime } from "../shared/transcript.ts";
import type { TranscriptEntry, VideoChapter } from "../shared/types.ts";
import { t } from "./state-ui.ts";
import { appendHighlightedText } from "./transcript-data.ts";

export interface SidebarDom {
  root: HTMLElement;
  headerBarEl: HTMLElement;
  headerBtn: HTMLButtonElement;
  chevronBtn: HTMLButtonElement;
  translateAllBtn: HTMLButtonElement;
  titleEl: HTMLElement;
  badgeEl: HTMLElement;
  chevronEl: HTMLElement;
  bodyEl: HTMLElement;
  toolbarEl: HTMLElement;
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
  onToggleTranslateAll: () => void;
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

export function computeSidebarListMaxHeight(
  playerWidth: number,
  viewportHeight: number,
  sideBySide: boolean,
  chromeHeight = 104,
  playerHeight = 0,
  verticalOffset = 0
): number {
  const vh = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 900;
  const chrome = Number.isFinite(chromeHeight) && chromeHeight > 0 ? chromeHeight : 104;
  let totalTarget: number;
  if (sideBySide && Number.isFinite(playerWidth) && playerWidth > 200) {
    // Anchor total sidebar height to the 16:9 height of the player width so
    // 16:9 videos align flush with the player bottom and 21:9 ultrawide videos
    // keep the full 16:9 height instead of collapsing short.
    const ref16x9 = Math.round((playerWidth * 9) / 16);
    const hasPlayerH = Number.isFinite(playerHeight) && playerHeight > 200;
    const is16x9Like = hasPlayerH && Math.abs(playerHeight - ref16x9) <= 28;
    const offset = Number.isFinite(verticalOffset) && Math.abs(verticalOffset) < 60 ? verticalOffset : 0;
    const desired = is16x9Like ? Math.round(playerHeight - offset) : ref16x9;
    totalTarget = Math.max(480, Math.min(960, desired));
  } else {
    totalTarget = Math.max(460, Math.min(640, Math.round(vh * 0.68)));
  }
  return Math.max(360, totalTarget - chrome);
}

export function syncSidebarHeightToPlayer(dom: SidebarDom, player: Element | null): void {
  if (!dom || !dom.root || !dom.root.style) return;
  const vh = typeof window === "object" && window ? Number(window.innerHeight) || 900 : 900;
  const playerRect = player && typeof player.getBoundingClientRect === "function"
    ? player.getBoundingClientRect() : null;
  const rootRect = typeof dom.root.getBoundingClientRect === "function"
    ? dom.root.getBoundingClientRect() : null;
  const playerWidth = playerRect ? Number(playerRect.width) || 0 : 0;
  const playerHeight = playerRect ? Number(playerRect.height) || 0 : 0;
  const verticalOffset = playerRect && rootRect
    ? (Number(rootRect.top) || 0) - (Number(playerRect.top) || 0) : 0;
  const sideBySide = !!(playerRect && rootRect && playerWidth > 200 &&
    Math.abs(verticalOffset) < 120);
  const headerH = Number((dom.headerBarEl as HTMLElement & { offsetHeight?: number }).offsetHeight) || 48;
  const toolbarH = Number((dom.toolbarEl as HTMLElement & { offsetHeight?: number }).offsetHeight) || 53;
  // 2px outer border + 1px body top border
  const chromeH = headerH + toolbarH + 3;
  const listMaxH = computeSidebarListMaxHeight(playerWidth, vh, sideBySide, chromeH, playerHeight, verticalOffset);
  const nextVal = `${listMaxH}px`;
  if (typeof dom.root.style.setProperty === "function") {
    const prevVal = typeof dom.root.style.getPropertyValue === "function"
      ? dom.root.style.getPropertyValue("--ytds-ts-list-max-h") : "";
    if (prevVal !== nextVal) dom.root.style.setProperty("--ytds-ts-list-max-h", nextVal);
  }
}

export function attachSidebarHeightSync(
  dom: SidebarDom,
  getPlayerFn: () => Element | null,
  isOpenFn: () => boolean
): () => void {
  const sync = () => {
    if (isOpenFn()) syncSidebarHeightToPlayer(dom, getPlayerFn());
  };
  let observer: ResizeObserver | null = null;
  const player = getPlayerFn();
  if (player && typeof ResizeObserver === "function") {
    observer = new ResizeObserver(sync);
    try { observer.observe(player); } catch (_e) { /* detached */ }
  }
  const hasWin = typeof window === "object" && window && typeof window.addEventListener === "function";
  if (hasWin) window.addEventListener("resize", sync, { passive: true });
  sync();
  return () => {
    if (hasWin && typeof window.removeEventListener === "function") {
      window.removeEventListener("resize", sync);
    }
    if (observer) {
      try { observer.disconnect(); } catch (_e) { /* ignore */ }
      observer = null;
    }
  };
}

export function buildSpacerEl(heightPx: number): HTMLDivElement {
  const px = Math.max(0, Math.round(heightPx));
  const el = document.createElement("div");
  el.className = "ytds-ts-spacer";
  el.style.flexShrink = "0";
  el.style.height = `${px}px`;
  el.style.minHeight = `${px}px`;
  return el;
}

export function buildVirtualOffsets(
  entries: readonly TranscriptEntry[],
  heightsById: ReadonlyMap<string, number>,
  estimatedTranslatedPx: number,
  estimatedUntranslatedPx = estimatedTranslatedPx
): Float64Array {
  const n = entries.length;
  const offsets = new Float64Array(n + 1);
  let y = 0;
  for (let i = 0; i < n; i++) {
    offsets[i] = y;
    const entry = entries[i];
    const h = heightsById.get(entry.id);
    y += h != null && h > 0 ? h : (entry.translated ? estimatedTranslatedPx : estimatedUntranslatedPx);
  }
  offsets[n] = y;
  return offsets;
}

export function measureVirtualRows(
  rows: ReadonlyMap<string, HTMLElement>,
  entriesById: ReadonlyMap<string, TranscriptEntry>,
  heightsById: Map<string, number>,
  rowGapPx: number
): { transAvg: number | null; rawAvg: number | null } {
  let transSum = 0, transCount = 0, rawSum = 0, rawCount = 0;
  for (const [id, row] of rows) {
    const rawH = Number((row as HTMLElement & { offsetHeight?: number }).offsetHeight) ||
      (typeof row.getBoundingClientRect === "function" ? Number(row.getBoundingClientRect().height) : 0);
    if (rawH <= 12) continue;
    const h = rawH + rowGapPx;
    heightsById.set(id, h);
    const entry = entriesById.get(id);
    if (entry && entry.translated) { transSum += h; transCount++; }
    else { rawSum += h; rawCount++; }
  }
  return {
    transAvg: transCount > 0 ? Math.max(48, transSum / transCount) : null,
    rawAvg: rawCount > 0 ? Math.max(32, rawSum / rawCount) : null
  };
}

export function findVisibleScrollAnchor(
  rows: ReadonlyMap<string, HTMLElement>,
  scrollTop: number,
  viewHeight: number
): { id: string; delta: number } | null {
  let best: { id: string; delta: number } | null = null;
  const viewBottom = scrollTop + viewHeight;
  for (const [id, row] of rows) {
    const top = Number(row.offsetTop) || 0;
    const h = Number((row as HTMLElement & { offsetHeight?: number }).offsetHeight) || 0;
    if (h <= 0 || top + h <= scrollTop || top >= viewBottom) continue;
    const delta = top - scrollTop;
    if (!best || Math.abs(delta) < Math.abs(best.delta)) best = { id, delta };
  }
  return best;
}

export function indexAtOffset(offsets: Float64Array, count: number, y: number): number {
  if (!count || y <= 0) return 0;
  let lo = 0;
  let hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (offsets[mid] <= y) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

export function transcriptRowSignature(
  entry: TranscriptEntry,
  transTop: boolean,
  busy: boolean,
  query: string
): string {
  return `${entry.startMs}|${entry.translated ? 1 : 0}|${transTop ? 1 : 0}|` +
    `${busy ? 1 : 0}|${query}|${entry.source}|${entry.translation}`;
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
  root.setAttribute("aria-label", t("transcriptTitle", "双语字幕"));

  const headerBar = document.createElement("div");
  headerBar.className = "ytds-ts-header-bar";

  const headerBtn = document.createElement("button");
  headerBtn.type = "button";
  headerBtn.className = "ytds-ts-header";
  headerBtn.setAttribute("aria-expanded", "false");

  const headerLeft = document.createElement("span");
  headerLeft.className = "ytds-ts-header-left";
  const titleEl = document.createElement("span");
  titleEl.className = "ytds-ts-title";
  titleEl.textContent = t("transcriptTitle", "双语字幕");
  const badgeEl = document.createElement("span");
  badgeEl.className = "ytds-ts-badge";
  badgeEl.textContent = "0";
  headerLeft.appendChild(titleEl);
  headerLeft.appendChild(badgeEl);
  headerBtn.appendChild(headerLeft);
  headerBtn.addEventListener("click", cb.onToggleOpen);

  const translateAllBtn = document.createElement("button");
  translateAllBtn.type = "button";
  translateAllBtn.className = "ytds-ts-translate-all";
  translateAllBtn.setAttribute("aria-pressed", "false");
  translateAllBtn.title = t("transcriptTranslateAllTitle", "后台连续翻译本视频全部字幕，不再等待播放进度");
  translateAllBtn.hidden = true;
  const translateAllDot = document.createElement("span");
  translateAllDot.className = "ytds-ts-translate-all-dot";
  translateAllDot.setAttribute("aria-hidden", "true");
  const translateAllLabel = document.createElement("span");
  translateAllLabel.textContent = t("transcriptTranslateAll", "翻译到底");
  translateAllBtn.appendChild(translateAllDot);
  translateAllBtn.appendChild(translateAllLabel);
  translateAllBtn.addEventListener("click", cb.onToggleTranslateAll);

  const chevronBtn = document.createElement("button");
  chevronBtn.type = "button";
  chevronBtn.className = "ytds-ts-chevron-btn";
  chevronBtn.setAttribute("aria-expanded", "false");
  chevronBtn.setAttribute("aria-label", t("transcriptToggleSidebar", "展开或收起双语字幕"));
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
  chevronBtn.appendChild(chevronEl);
  chevronBtn.addEventListener("click", cb.onToggleOpen);

  headerBar.appendChild(headerBtn);
  headerBar.appendChild(translateAllBtn);
  headerBar.appendChild(chevronBtn);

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
  searchInput.placeholder = t("transcriptSearchPlaceholder", "搜索双语字幕…");
  searchInput.setAttribute("aria-label", t("transcriptSearchPlaceholder", "搜索双语字幕…"));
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
  root.appendChild(headerBar);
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
  listEl.addEventListener("keydown", (e: Event) => {
    const key = (e as KeyboardEvent).key;
    if (key === "ArrowUp" || key === "ArrowDown" || key === "PageUp" ||
        key === "PageDown" || key === "Home" || key === "End" || key === " ") {
      cb.onUserScrollIntent();
    }
  }, { passive: true });
  listEl.addEventListener("scrollend", cb.onScrollEnd, { passive: true });
  listEl.addEventListener("scroll", cb.onListScroll, { passive: true });

  return {
    root,
    headerBarEl: headerBar,
    headerBtn,
    chevronBtn,
    translateAllBtn,
    titleEl,
    badgeEl,
    chevronEl,
    bodyEl,
    toolbarEl: toolbar,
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
