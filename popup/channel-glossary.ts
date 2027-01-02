// popup/channel-glossary.ts — Hierarchical, auto-saving glossary manager
// organized by Channel ("按频道") and Cross-Channel Topic ("按主题").
// Every inline edit, addition, or deletion persists automatically; no manual
// Save or Extract buttons required.

import {
  AI_CHANNEL_GLOSSARY_REVISION_KEY,
  AI_CHANNEL_GLOSSARY_STORE_KEY,
  AI_TOPIC_GLOSSARY_STORE_KEY,
  MAX_GLOSSARY_ENTRIES_PER_CHANNEL,
  MAX_GLOSSARY_ENTRIES_PER_TOPIC,
  formatChannelGlossaryText,
  mergeGlossaryEntries,
  normalizeChannelGlossaryStore,
  normalizeChannelId,
  normalizeTopicGlossaryStore,
  parseChannelGlossaryText
} from "../shared/context-metadata.ts";
import type {
  ChannelGlossaryEntry,
  ChannelGlossaryStore,
  TopicGlossaryStore
} from "../shared/types.ts";
import { $, popupState, setKey, t } from "./state.ts";

type GlossaryScope = "channels" | "topics";

let glossaryStore: ChannelGlossaryStore = {};
let topicStore: TopicGlossaryStore = {};
let activeTabChannelId = "";
let activeTabChannelName = "";
let activeScope: GlossaryScope = "channels";
let searchQuery = "";
const expandedGroups = new Set<string>();
const initializedScopes = new Set<GlossaryScope>();
let editingGroupKey = "";
let pendingRevealGroupKey = "";
let deferredStorageRender = false;
let msgTimer: ReturnType<typeof setTimeout> | null = null;
let storageListenerWired = false;
let localPersistChain: Promise<unknown> = Promise.resolve();

function groupStateKey(scope: GlossaryScope, id: string): string {
  return `${scope}:${id}`;
}

function isEditingInsideTree(): boolean {
  if (editingGroupKey) return true;
  if (typeof document !== "object" || !document) return false;
  const active = document.activeElement as HTMLElement | null;
  if (!active) return false;
  const tag = String(active.tagName || "").toUpperCase();
  if (tag !== "INPUT" && tag !== "TEXTAREA") return false;
  const tree = $("glossaryTree");
  return !!(tree && typeof tree.contains === "function" && tree.contains(active));
}

function flushDeferredGlossaryRender(): void {
  if (!deferredStorageRender || isEditingInsideTree()) return;
  deferredStorageRender = false;
  renderGlossaryTree();
}

function sendGlossaryMutation(payload: Record<string, unknown>): Promise<{
  ok?: boolean;
  channelStore?: ChannelGlossaryStore;
  topicStore?: TopicGlossaryStore;
} | null> {
  return new Promise((resolve) => {
    try {
      if (typeof chrome === "undefined" || !chrome.runtime || typeof chrome.runtime.sendMessage !== "function") {
        resolve(null);
        return;
      }
      chrome.runtime.sendMessage({ type: "mutateGlossary", mutationSource: "popup", ...payload }, (resp) => {
        if (chrome.runtime && chrome.runtime.lastError) { resolve(null); return; }
        resolve(resp && typeof resp === "object" ? resp : null);
      });
    } catch (_e) { resolve(null); }
  });
}

function showGlossaryMsg(text: string, kind: "ok" | "err" | null): void {
  const el = $("channelGlossaryMsg");
  if (!el) return;
  el.textContent = text || "";
  el.classList.remove("ok", "err");
  if (kind) el.classList.add(kind);
  el.hidden = !text;
  if (msgTimer) { clearTimeout(msgTimer); msgTimer = null; }
  if (text && kind === "ok") {
    msgTimer = setTimeout(() => {
      msgTimer = null;
      const cur = $("channelGlossaryMsg");
      if (cur && cur.textContent === text) cur.hidden = true;
    }, 1800);
  }
}

function paintScopeTabs(): void {
  const chCount = Object.keys(glossaryStore).length;
  const topicCount = Object.keys(topicStore).length;
  document.querySelectorAll("#glossaryScopeTabs .tab").forEach((node) => {
    const btn = node as HTMLElement;
    const scope = btn.dataset.glossaryScope === "topics" ? "topics" : "channels";
    const on = scope === activeScope;
    btn.classList.toggle("on", on);
    btn.setAttribute("aria-selected", String(on));
    btn.tabIndex = on ? 0 : -1;
    const baseLabel = scope === "topics"
      ? t("glossaryTabTopics", "按主题")
      : t("glossaryTabChannels", "按频道");
    const count = scope === "topics" ? topicCount : chCount;
    btn.textContent = count > 0 ? `${baseLabel} (${count})` : baseLabel;
  });
}

async function bumpGlossaryRevision(channelId: string): Promise<void> {
  const got = (await chrome.storage.local.get({ [AI_CHANNEL_GLOSSARY_REVISION_KEY]: null })) as Record<string, unknown>;
  const prev = got && got[AI_CHANNEL_GLOSSARY_REVISION_KEY] as { rev?: unknown } | null | undefined;
  const prevRev = Math.max(0, Number(prev && prev.rev) || 0);
  await chrome.storage.local.set({
    [AI_CHANNEL_GLOSSARY_REVISION_KEY]: {
      rev: prevRev + 1,
      channelId,
      source: "manual",
      at: Date.now()
    }
  });
}

async function persistStores(
  changedChannelId: string,
  feedback?: string,
  mutation?: Record<string, unknown>
): Promise<void> {
  try {
    glossaryStore = normalizeChannelGlossaryStore(glossaryStore);
    topicStore = normalizeTopicGlossaryStore(topicStore);
    const resp = await sendGlossaryMutation(mutation || {
      action: "replaceStores",
      channelStore: glossaryStore,
      topicStore
    });
    if (resp && resp.ok) {
      if (resp.channelStore) glossaryStore = normalizeChannelGlossaryStore(resp.channelStore);
      if (resp.topicStore) topicStore = normalizeTopicGlossaryStore(resp.topicStore);
    } else {
      const nextWrite = localPersistChain.catch(() => {}).then(async () => {
        await chrome.storage.local.set({
          [AI_CHANNEL_GLOSSARY_STORE_KEY]: glossaryStore,
          [AI_TOPIC_GLOSSARY_STORE_KEY]: topicStore
        });
        await bumpGlossaryRevision(changedChannelId);
      });
      localPersistChain = nextWrite;
      await nextWrite;
    }
    deferredStorageRender = false;
    renderGlossaryTree();
    if (feedback) showGlossaryMsg(feedback, "ok");
  } catch (_e) {
    showGlossaryMsg(t("channelGlossarySaveFailed", "术语保存失败，请重试。"), "err");
  }
}

export async function updateGlossaryTermTarget(
  scope: GlossaryScope,
  groupId: string,
  sourceTerm: string,
  nextTargetValue: string
): Promise<boolean> {
  const nextTarget = String(nextTargetValue || "").replace(/\s+/g, " ").trim().slice(0, 80);
  if (!nextTarget) return deleteGlossaryTerm(scope, groupId, sourceTerm);
  const now = Date.now();
  const key = sourceTerm.toLowerCase();

  if (scope === "channels") {
    const rec = glossaryStore[groupId];
    if (!rec) return false;
    let changed = false;
    let matchedSource = sourceTerm;
    const nextEntries = rec.entries.map((entry) => {
      if (entry.source.toLowerCase() !== key) return entry;
      if (entry.target === nextTarget && entry.origin === "manual") return entry;
      changed = true;
      matchedSource = entry.source;
      return { ...entry, target: nextTarget, origin: "manual" as const, lastSeenAt: now };
    });
    if (!changed) return false;
    glossaryStore[groupId] = { ...rec, entries: nextEntries, updatedAt: now };
    await persistStores(groupId, t("glossaryAutoSaved", "已自动保存"), {
      action: "upsertChannelTerm",
      channelId: groupId,
      channelName: rec.channelName,
      source: matchedSource,
      target: nextTarget,
      origin: "manual"
    });
    return true;
  }

  const rec = topicStore[groupId];
  if (!rec) return false;
  let changed = false;
  let matchedSource = sourceTerm;
  const nextEntries = rec.entries.map((entry) => {
    if (entry.source.toLowerCase() !== key) return entry;
    if (entry.target === nextTarget && entry.origin === "manual") return entry;
    changed = true;
    matchedSource = entry.source;
    return { ...entry, target: nextTarget, origin: "manual" as const, lastSeenAt: now };
  });
  if (!changed) return false;
  topicStore[groupId] = { ...rec, entries: nextEntries, updatedAt: now };
  await persistStores("", t("glossaryAutoSaved", "已自动保存"), {
    action: "upsertTopicTerm",
    topicSlug: groupId,
    label: rec.label,
    source: matchedSource,
    target: nextTarget,
    origin: "manual"
  });
  return true;
}

export async function deleteGlossaryTerm(
  scope: GlossaryScope,
  groupId: string,
  sourceTerm: string
): Promise<boolean> {
  const key = sourceTerm.toLowerCase();
  const now = Date.now();
  if (scope === "channels") {
    const rec = glossaryStore[groupId];
    if (!rec) return false;
    const nextEntries = rec.entries.filter((entry) => entry.source.toLowerCase() !== key);
    if (nextEntries.length === rec.entries.length) return false;
    if (nextEntries.length) glossaryStore[groupId] = { ...rec, entries: nextEntries, updatedAt: now };
    else delete glossaryStore[groupId];
    await persistStores(groupId, t("glossaryAutoSaved", "已自动保存"), {
      action: "deleteTerm",
      scope: "channel",
      key: groupId,
      source: sourceTerm
    });
    return true;
  }

  const rec = topicStore[groupId];
  if (!rec) return false;
  const nextEntries = rec.entries.filter((entry) => entry.source.toLowerCase() !== key);
  if (nextEntries.length === rec.entries.length) return false;
  if (nextEntries.length) topicStore[groupId] = { ...rec, entries: nextEntries, updatedAt: now };
  else delete topicStore[groupId];
  await persistStores("", t("glossaryAutoSaved", "已自动保存"), {
    action: "deleteTerm",
    scope: "topic",
    key: groupId,
    source: sourceTerm
  });
  return true;
}

export async function addGlossaryTermLine(
  scope: GlossaryScope,
  groupId: string,
  rawLine: string
): Promise<boolean> {
  const parsed = parseChannelGlossaryText(rawLine);
  if (!parsed.length) {
    if (String(rawLine || "").trim()) {
      showGlossaryMsg(t("channelGlossaryInvalid", "请按「原文 => 译文」格式输入。"), "err");
    }
    return false;
  }
  const now = Date.now();
  if (scope === "channels") {
    const cid = normalizeChannelId(groupId);
    if (!cid) return false;
    const prev = glossaryStore[cid];
    const merged = mergeGlossaryEntries(prev ? prev.entries : [], parsed, {
      origin: "manual",
      now,
      limit: MAX_GLOSSARY_ENTRIES_PER_CHANNEL
    });
    const channelName = (cid === activeTabChannelId && activeTabChannelName) ||
      (prev && prev.channelName) || cid;
    glossaryStore[cid] = { channelId: cid, channelName, entries: merged, updatedAt: now };
    expandedGroups.add(groupStateKey("channels", cid));
    const single = parsed.length === 1 ? parsed[0] : null;
    await persistStores(cid, t("glossaryAutoSaved", "已自动保存"), single ? {
      action: "upsertChannelTerm",
      channelId: cid,
      channelName,
      source: single.source,
      target: single.target,
      ...(single.note ? { note: single.note } : {}),
      origin: "manual"
    } : undefined);
    return true;
  }

  const prev = topicStore[groupId];
  if (!prev) return false;
  const merged = mergeGlossaryEntries(prev.entries, parsed, {
    origin: "manual",
    now,
    limit: MAX_GLOSSARY_ENTRIES_PER_TOPIC
  });
  topicStore[groupId] = { ...prev, entries: merged, updatedAt: now };
  expandedGroups.add(groupStateKey("topics", groupId));
  const single = parsed.length === 1 ? parsed[0] : null;
  await persistStores("", t("glossaryAutoSaved", "已自动保存"), single ? {
    action: "upsertTopicTerm",
    topicSlug: groupId,
    label: prev.label,
    source: single.source,
    target: single.target,
    ...(single.note ? { note: single.note } : {}),
    origin: "manual"
  } : undefined);
  return true;
}

export async function clearGlossaryGroup(scope: GlossaryScope, groupId: string): Promise<boolean> {
  if (editingGroupKey === groupStateKey(scope, groupId)) editingGroupKey = "";
  if (scope === "channels") {
    if (!glossaryStore[groupId]) return false;
    delete glossaryStore[groupId];
    await persistStores(groupId, t("channelGlossaryDeleted", "已清空该组术语。"), {
      action: "deleteGroup",
      scope: "channel",
      key: groupId
    });
    return true;
  }
  if (!topicStore[groupId]) return false;
  delete topicStore[groupId];
  await persistStores("", t("channelGlossaryDeleted", "已清空该组术语。"), {
    action: "deleteGroup",
    scope: "topic",
    key: groupId
  });
  return true;
}

export async function replaceGlossaryGroupFromText(
  scope: GlossaryScope,
  groupId: string,
  rawText: string
): Promise<boolean> {
  const trimmed = String(rawText || "").trim();
  const key = groupStateKey(scope, groupId);
  if (!trimmed) {
    editingGroupKey = "";
    const cleared = await clearGlossaryGroup(scope, groupId);
    if (!cleared) renderGlossaryTree();
    return true;
  }
  const parsed = parseChannelGlossaryText(trimmed);
  if (!parsed.length) {
    showGlossaryMsg(t("channelGlossaryInvalid", "请按「原文 => 译文」格式输入。"), "err");
    return false;
  }
  const now = Date.now();
  const limit = scope === "channels"
    ? MAX_GLOSSARY_ENTRIES_PER_CHANNEL
    : MAX_GLOSSARY_ENTRIES_PER_TOPIC;
  const prevEntries = scope === "channels"
    ? ((glossaryStore[groupId] && glossaryStore[groupId].entries) || [])
    : ((topicStore[groupId] && topicStore[groupId].entries) || []);
  const prevBySource = new Map<string, ChannelGlossaryEntry>();
  for (const entry of prevEntries) prevBySource.set(entry.source.toLowerCase(), entry);

  const nextEntries: ChannelGlossaryEntry[] = parsed.slice(0, limit).map((entry) => {
    const prev = prevBySource.get(entry.source.toLowerCase());
    if (prev && prev.source === entry.source && prev.target === entry.target &&
        (entry.note || "") === (prev.note || "")) {
      return { ...prev };
    }
    return {
      source: entry.source,
      target: entry.target,
      ...(entry.note ? { note: entry.note } : {}),
      origin: "manual" as const,
      hits: prev && prev.hits ? prev.hits : 1,
      lastSeenAt: now
    };
  });

  if (scope === "channels") {
    const cid = normalizeChannelId(groupId);
    if (!cid) return false;
    const prev = glossaryStore[cid];
    const channelName = (cid === activeTabChannelId && activeTabChannelName) ||
      (prev && prev.channelName) || cid;
    glossaryStore[cid] = { channelId: cid, channelName, entries: nextEntries, updatedAt: now };
    editingGroupKey = "";
    expandedGroups.add(key);
    await persistStores(cid, t("glossaryAutoSaved", "已自动保存"));
    return true;
  }

  const prev = topicStore[groupId];
  if (!prev) return false;
  topicStore[groupId] = { ...prev, entries: nextEntries, updatedAt: now };
  editingGroupKey = "";
  expandedGroups.add(key);
  await persistStores("", t("glossaryAutoSaved", "已自动保存"));
  return true;
}

interface TreeGroupModel {
  id: string;
  title: string;
  isCurrent: boolean;
  subtitle: string;
  entries: ChannelGlossaryEntry[];
  totalCount: number;
  canClear: boolean;
}

function buildTreeGroups(): TreeGroupModel[] {
  const q = searchQuery.trim().toLocaleLowerCase();
  const matchesTerm = (entry: ChannelGlossaryEntry): boolean =>
    !q ||
    entry.source.toLocaleLowerCase().includes(q) ||
    entry.target.toLocaleLowerCase().includes(q) ||
    String(entry.note || "").toLocaleLowerCase().includes(q);

  if (activeScope === "channels") {
    const groups: TreeGroupModel[] = [];
    const seen = new Set<string>();

    if (activeTabChannelId) {
      seen.add(activeTabChannelId);
      const saved = glossaryStore[activeTabChannelId];
      const title = activeTabChannelName || (saved && saved.channelName) || activeTabChannelId;
      const allEntries = saved ? saved.entries : [];
      const titleMatches = !q || title.toLocaleLowerCase().includes(q);
      const filtered = titleMatches ? allEntries : allEntries.filter(matchesTerm);
      if (!q || titleMatches || filtered.length) {
        groups.push({
          id: activeTabChannelId,
          title,
          isCurrent: true,
          subtitle: "",
          entries: filtered,
          totalCount: allEntries.length,
          canClear: allEntries.length > 0
        });
      }
    }

    const others = Object.values(glossaryStore)
      .filter((rec) => rec && rec.channelId && !seen.has(rec.channelId))
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0) || a.channelName.localeCompare(b.channelName));

    for (const rec of others) {
      const title = rec.channelName || rec.channelId;
      const titleMatches = !q || title.toLocaleLowerCase().includes(q);
      const filtered = titleMatches ? rec.entries : rec.entries.filter(matchesTerm);
      if (!q || titleMatches || filtered.length) {
        groups.push({
          id: rec.channelId,
          title,
          isCurrent: false,
          subtitle: "",
          entries: filtered,
          totalCount: rec.entries.length,
          canClear: true
        });
      }
    }
    return groups;
  }

  const topics = Object.values(topicStore)
    .filter((rec) => rec && rec.topic && rec.entries.length > 0)
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0) || a.label.localeCompare(b.label));

  const groups: TreeGroupModel[] = [];
  for (const rec of topics) {
    const title = rec.label || rec.topic;
    const aliasText = rec.aliases.filter((a) => a !== rec.topic).map((a) => a.replace(/-/g, " ")).join(" · ");
    const headerMatches = !q ||
      title.toLocaleLowerCase().includes(q) ||
      aliasText.toLocaleLowerCase().includes(q);
    const filtered = headerMatches ? rec.entries : rec.entries.filter(matchesTerm);
    if (!q || headerMatches || filtered.length) {
      groups.push({
        id: rec.topic,
        title,
        isCurrent: false,
        subtitle: aliasText,
        entries: filtered,
        totalCount: rec.entries.length,
        canClear: true
      });
    }
  }
  return groups;
}

function createTermRow(scope: GlossaryScope, groupId: string, entry: ChannelGlossaryEntry): HTMLElement {
  const row = document.createElement("div");
  row.className = "glossary-term-row";

  const src = document.createElement("span");
  src.className = "glossary-term-src";
  src.textContent = entry.source;
  src.title = entry.note ? `${entry.source} (${entry.note})` : entry.source;

  const arrow = document.createElement("span");
  arrow.className = "glossary-term-arrow";
  arrow.textContent = "→";
  arrow.setAttribute("aria-hidden", "true");

  const tgt = document.createElement("input");
  tgt.type = "text";
  tgt.className = "glossary-term-tgt";
  tgt.value = entry.target;
  tgt.title = t("glossaryInlineEditHint", "点击修改译文，回车或失焦自动保存");
  tgt.setAttribute("aria-label", entry.source);

  let committed = entry.target;
  const commitEdit = () => {
    const val = tgt.value.trim();
    if (val === committed) return;
    committed = val;
    void updateGlossaryTermTarget(scope, groupId, entry.source, val);
  };
  tgt.addEventListener("blur", commitEdit);
  tgt.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter") {
      e.preventDefault();
      tgt.blur();
    } else if (e.key === "Escape") {
      tgt.value = committed;
      tgt.blur();
    }
  });

  const meta = document.createElement("span");
  meta.className = "glossary-term-meta";
  if (entry.origin === "manual") {
    meta.classList.add("is-manual");
    meta.textContent = t("glossaryOriginManual", "手动");
  } else {
    const hits = Math.max(1, Number(entry.hits) || 1);
    meta.textContent = hits > 1 ? `×${hits}` : "AI";
  }

  const del = document.createElement("button");
  del.type = "button";
  del.className = "glossary-term-del";
  del.textContent = "×";
  del.setAttribute("aria-label", t("glossaryDeleteTermAria", "删除术语"));
  del.addEventListener("click", () => {
    void deleteGlossaryTerm(scope, groupId, entry.source);
  });

  row.appendChild(src);
  row.appendChild(arrow);
  row.appendChild(tgt);
  row.appendChild(meta);
  row.appendChild(del);
  return row;
}

export function renderGlossaryTree(): void {
  paintScopeTabs();
  const treeEl = $("glossaryTree");
  const emptyEl = $("glossaryEmpty");
  const searchEl = $<HTMLInputElement>("glossarySearchInput");
  if (!treeEl || !emptyEl) return;

  const totalGroups = activeScope === "channels"
    ? Object.keys(glossaryStore).length + (activeTabChannelId && !glossaryStore[activeTabChannelId] ? 1 : 0)
    : Object.keys(topicStore).length;
  if (searchEl) {
    searchEl.placeholder = t("glossarySearchPlaceholder", "筛选频道、主题或术语…");
    searchEl.hidden = totalGroups === 0 && !searchQuery;
  }

  const groups = buildTreeGroups();
  const hasSearch = !!searchQuery.trim();
  const frag = document.createDocumentFragment();

  if (!groups.length) {
    treeEl.replaceChildren();
    treeEl.hidden = true;
    emptyEl.hidden = false;
    emptyEl.textContent = hasSearch
      ? t("glossarySearchEmpty", "没有匹配的频道、主题或术语")
      : activeScope === "channels"
        ? t("glossaryChannelsEmpty", "观看视频后，AI 会自动为频道积累专有术语。")
        : t("glossaryTopicsEmpty", "观看视频后，AI 会自动按细分主题归类可跨频道复用的术语。");
    return;
  }

  treeEl.hidden = false;
  emptyEl.hidden = true;

  // Auto-expand the first group once per scope on initial load; never fight
  // the user when they explicitly collapse every group.
  if (!initializedScopes.has(activeScope) && groups.length > 0) {
    initializedScopes.add(activeScope);
    expandedGroups.add(groupStateKey(activeScope, groups[0].id));
  }

  for (const group of groups) {
    const key = groupStateKey(activeScope, group.id);
    const isEditing = editingGroupKey === key;
    const isOpen = isEditing || hasSearch || expandedGroups.has(key);

    const card = document.createElement("div");
    card.className = "glossary-group";
    if (group.isCurrent) card.classList.add("is-current");
    if (isOpen) card.classList.add("is-open");

    const head = document.createElement("div");
    head.className = "glossary-group-head";

    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "glossary-group-toggle";
    toggle.setAttribute("aria-expanded", String(isOpen));

    const chevron = document.createElement("span");
    chevron.className = "glossary-group-chevron";
    chevron.textContent = "▸";
    chevron.setAttribute("aria-hidden", "true");

    const name = document.createElement("span");
    name.className = "glossary-group-name";
    name.textContent = group.title;
    name.title = group.title;

    toggle.appendChild(chevron);
    toggle.appendChild(name);

    if (group.isCurrent) {
      const curPill = document.createElement("span");
      curPill.className = "glossary-pill glossary-pill-current";
      curPill.textContent = t("channelGlossaryCurrentTag", "当前");
      toggle.appendChild(curPill);
    }

    const countPill = document.createElement("span");
    countPill.className = "glossary-pill";
    countPill.textContent = String(group.totalCount);
    toggle.appendChild(countPill);

    toggle.addEventListener("click", () => {
      initializedScopes.add(activeScope);
      if (isEditing) editingGroupKey = "";
      if (expandedGroups.has(key)) {
        expandedGroups.delete(key);
      } else {
        expandedGroups.add(key);
        pendingRevealGroupKey = key;
      }
      renderGlossaryTree();
    });
    head.appendChild(toggle);

    let editorEl: HTMLTextAreaElement | null = null;
    const commitBulkEdit = () => {
      if (!editorEl) return;
      void replaceGlossaryGroupFromText(activeScope, group.id, editorEl.value);
    };

    if (isEditing) {
      const doneBtn = document.createElement("button");
      doneBtn.type = "button";
      doneBtn.className = "glossary-group-action is-primary";
      doneBtn.textContent = t("glossaryEditDone", "完成");
      doneBtn.addEventListener("click", commitBulkEdit);
      head.appendChild(doneBtn);

      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "glossary-group-action";
      cancelBtn.textContent = t("glossaryEditCancel", "取消");
      cancelBtn.addEventListener("click", () => {
        editingGroupKey = "";
        renderGlossaryTree();
      });
      head.appendChild(cancelBtn);
    } else {
      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "glossary-group-action";
      editBtn.textContent = t("glossaryEditBtn", "编辑");
      editBtn.addEventListener("click", () => {
        initializedScopes.add(activeScope);
        expandedGroups.add(key);
        editingGroupKey = key;
        pendingRevealGroupKey = key;
        renderGlossaryTree();
      });
      head.appendChild(editBtn);

      if (group.canClear) {
        const clearBtn = document.createElement("button");
        clearBtn.type = "button";
        clearBtn.className = "glossary-group-clear";
        clearBtn.textContent = t("channelGlossaryDelete", "清空");
        clearBtn.addEventListener("click", () => {
          void clearGlossaryGroup(activeScope, group.id);
        });
        head.appendChild(clearBtn);
      }
    }

    card.appendChild(head);

    if (isOpen) {
      const body = document.createElement("div");
      body.className = "glossary-group-body";
      if (group.subtitle) {
        const aliases = document.createElement("p");
        aliases.className = "glossary-aliases";
        aliases.textContent = group.subtitle;
        body.appendChild(aliases);
      }
      if (isEditing) {
        const rawEntries = activeScope === "channels"
          ? ((glossaryStore[group.id] && glossaryStore[group.id].entries) || [])
          : ((topicStore[group.id] && topicStore[group.id].entries) || []);
        editorEl = document.createElement("textarea");
        editorEl.className = "glossary-bulk-editor";
        editorEl.spellcheck = false;
        editorEl.rows = Math.min(10, Math.max(4, rawEntries.length + 1));
        editorEl.value = formatChannelGlossaryText(rawEntries);
        editorEl.placeholder = t("glossaryBulkEditPlaceholder", "每行一条：原文 => 译文");
        editorEl.setAttribute("aria-label", group.title);
        editorEl.addEventListener("keydown", (e: KeyboardEvent) => {
          if (e.key === "Escape") {
            e.preventDefault();
            editingGroupKey = "";
            renderGlossaryTree();
          } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            commitBulkEdit();
          }
        });
        body.appendChild(editorEl);
        const editHint = document.createElement("p");
        editHint.className = "glossary-edit-hint";
        editHint.textContent = t("glossaryBulkEditHint", "每行「原文 => 译文」，支持批量增删改，Ctrl+Enter 完成");
        body.appendChild(editHint);
      } else {
        if (group.entries.length) {
          for (const entry of group.entries) {
            body.appendChild(createTermRow(activeScope, group.id, entry));
          }
        } else {
          const hint = document.createElement("p");
          hint.className = "engine-hint";
          hint.textContent = t("glossaryGroupLearningHint", "AI 会在观看几句后自动积累该频道术语，也可在下方直接添加。");
          body.appendChild(hint);
        }

        const addInput = document.createElement("input");
        addInput.type = "text";
        addInput.className = "glossary-add-input";
        addInput.autocomplete = "off";
        addInput.spellcheck = false;
        addInput.placeholder = t("glossaryQuickAddPlaceholder", "+ 添加术语（原文 => 译文，回车保存）");
        addInput.setAttribute("aria-label", addInput.placeholder);
        addInput.addEventListener("keydown", (e: KeyboardEvent) => {
          if (e.isComposing || e.keyCode === 229) return;
          if (e.key !== "Enter") return;
          e.preventDefault();
          const raw = addInput.value.trim();
          if (!raw) return;
          void addGlossaryTermLine(activeScope, group.id, raw).then((saved) => {
            if (saved && addInput.value.trim() === raw) addInput.value = "";
          });
        });
        body.appendChild(addInput);
      }
      card.appendChild(body);
    }

    frag.appendChild(card);
  }

  treeEl.replaceChildren(frag);
  if (editingGroupKey) {
    const activeEditor = treeEl.querySelector?.(".glossary-bulk-editor") as HTMLTextAreaElement | null;
    if (activeEditor && typeof activeEditor.focus === "function") activeEditor.focus();
  }
  if (pendingRevealGroupKey) {
    pendingRevealGroupKey = "";
    const reveal = () => {
      const panel = $("panel-channel-glossary");
      if (panel && typeof panel.scrollIntoView === "function") {
        panel.scrollIntoView({ block: "end", behavior: "smooth" });
      }
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(reveal);
    else reveal();
  }
}

export function updateActiveTabChannel(channelIdValue: unknown, channelNameValue: unknown): void {
  const nextId = normalizeChannelId(channelIdValue);
  const nextName = String(channelNameValue || "").replace(/\s+/g, " ").trim().slice(0, 100);
  if (nextId === activeTabChannelId && nextName === activeTabChannelName) return;
  activeTabChannelId = nextId;
  activeTabChannelName = nextName;
  if (nextId) expandedGroups.add(groupStateKey("channels", nextId));
  renderGlossaryTree();
}

export async function loadChannelGlossaries(localSeed?: Record<string, unknown>): Promise<void> {
  try {
    const hasSeed = localSeed &&
      (Object.prototype.hasOwnProperty.call(localSeed, AI_CHANNEL_GLOSSARY_STORE_KEY) ||
       Object.prototype.hasOwnProperty.call(localSeed, AI_TOPIC_GLOSSARY_STORE_KEY));
    const got = hasSeed
      ? localSeed!
      : ((await chrome.storage.local.get({
          [AI_CHANNEL_GLOSSARY_STORE_KEY]: {},
          [AI_TOPIC_GLOSSARY_STORE_KEY]: {}
        })) as Record<string, unknown>);
    glossaryStore = normalizeChannelGlossaryStore(got[AI_CHANNEL_GLOSSARY_STORE_KEY]);
    topicStore = normalizeTopicGlossaryStore(got[AI_TOPIC_GLOSSARY_STORE_KEY]);
  } catch (_e) {
    glossaryStore = {};
    topicStore = {};
  }
  renderGlossaryTree();
}

export function bindChannelGlossaryUI(): void {
  const autoChk = $<HTMLInputElement>("autoGlossaryEnabled");
  if (autoChk) autoChk.checked = popupState.settings.autoGlossaryEnabled === true;
  renderGlossaryTree();
}

export function wireChannelGlossaryControls(): void {
  $<HTMLInputElement>("autoGlossaryEnabled")?.addEventListener("change", (e: Event) => {
    setKey("autoGlossaryEnabled", (e.target as HTMLInputElement).checked);
  });
  const scopeTabs = $("glossaryScopeTabs");
  document.querySelectorAll("#glossaryScopeTabs .tab").forEach((node) => {
    const btn = node as HTMLElement;
    btn.addEventListener("click", () => {
      activeScope = btn.dataset.glossaryScope === "topics" ? "topics" : "channels";
      renderGlossaryTree();
    });
  });
  scopeTabs?.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    const buttons = Array.from(scopeTabs.querySelectorAll(".tab")) as HTMLElement[];
    const idx = buttons.indexOf(document.activeElement as HTMLElement);
    if (idx < 0 || buttons.length < 2) return;
    e.preventDefault();
    const target = buttons[(idx + (e.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length];
    activeScope = target.dataset.glossaryScope === "topics" ? "topics" : "channels";
    renderGlossaryTree();
    target.focus();
  });
  $("glossaryTree")?.addEventListener("focusout", () => {
    setTimeout(flushDeferredGlossaryRender, 0);
  });
  $<HTMLInputElement>("glossarySearchInput")?.addEventListener("input", (e: Event) => {
    searchQuery = (e.target as HTMLInputElement).value;
    renderGlossaryTree();
  });
  if (!storageListenerWired && typeof chrome !== "undefined" &&
      chrome.storage && chrome.storage.onChanged) {
    storageListenerWired = true;
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      if (!changes[AI_CHANNEL_GLOSSARY_STORE_KEY] && !changes[AI_TOPIC_GLOSSARY_STORE_KEY]) return;
      if (changes[AI_CHANNEL_GLOSSARY_STORE_KEY]) {
        glossaryStore = normalizeChannelGlossaryStore(changes[AI_CHANNEL_GLOSSARY_STORE_KEY].newValue);
      }
      if (changes[AI_TOPIC_GLOSSARY_STORE_KEY]) {
        topicStore = normalizeTopicGlossaryStore(changes[AI_TOPIC_GLOSSARY_STORE_KEY].newValue);
      }
      if (isEditingInsideTree()) { deferredStorageRender = true; paintScopeTabs(); }
      else renderGlossaryTree();
    });
  }
}
