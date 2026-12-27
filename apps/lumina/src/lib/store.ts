"use client";

// Client-side workspace store with a localStorage persistence layer.
// A tiny external store (useSyncExternalStore) — no state library needed.
//
// The notes exist nowhere else, so: data that cannot be read is set aside
// before anything is written, one tab never undoes another, deletions can be
// taken back, and the reader is told when saving fails.

import { useSyncExternalStore } from "react";
import { attachStrays, cleanWorkspace } from "./clean.ts";
import { mergeWorkspaces } from "./merge.ts";
import {
  emptyWorkspace,
  makePage,
  pageById,
  pageTitle,
  subtreeIds,
  uid,
  type Block,
  type Page,
  type Workspace,
} from "./model.ts";

export const STORAGE_KEY = "lumina.workspace.v1";
/** + time: stored data that could not be read in full, exactly as it was */
export const ASIDE_KEY = "lumina.unreadable.";
export const SAVE_MS = 300;
const MAX_DELETED = 500; // only matters to tabs that are open right now

export interface Notices {
  /** the last save failed: what is on screen exists only in this tab */
  unsaved: boolean;
  /** some stored data could not be read and was set aside */
  setAside: boolean;
  /** what just happened, and the pages as they were before if it can be undone */
  event: { label: string; undo: Array<{ index: number; page: Page }> } | null;
}

// Stable server/first-render snapshots so SSR HTML matches the first client
// render; real data arrives via loadWorkspace() after mount.
const EMPTY = emptyWorkspace();
const NO_NOTICES: Notices = { unsaved: false, setAside: false, event: null };

let state: Workspace = EMPTY;
let notices = NO_NOTICES;
let loaded = false;
let dirty = false;
/** what storage held when we last read or wrote it */
let lastRaw: string | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) l();
}

function notify(patch: Partial<Notices>) {
  const keys = Object.keys(patch) as Array<keyof Notices>;
  if (keys.every((k) => notices[k] === patch[k])) return;
  notices = { ...notices, ...patch };
  emit();
}

// ----------------------------------------------------------------- storage

/** Copy raw data out of the way of the next save. Throws if there is no room for it. */
function setAside(raw: string) {
  const key = ASIDE_KEY + Date.now();
  try {
    localStorage.setItem(key, raw);
  } catch {
    localStorage.removeItem(STORAGE_KEY); // no room for two: move it instead
    try {
      localStorage.setItem(key, raw);
    } catch (err) {
      localStorage.setItem(STORAGE_KEY, raw);
      throw err;
    }
  }
  notify({ setAside: true });
}

function parse(raw: string): Workspace | null {
  let result: ReturnType<typeof cleanWorkspace> = null;
  try {
    result = cleanWorkspace(JSON.parse(raw));
  } catch {
    // cut short, or not ours
  }
  if (!result || result.lost) {
    setAside(raw);
    scheduleSave();
  }
  return result?.workspace ?? null;
}

/** Take in what is stored, by us earlier or by another tab since we last looked. */
function pull() {
  const raw = localStorage.getItem(STORAGE_KEY);
  if (raw === null || raw === lastRaw) return;
  const theirs = parse(raw);
  lastRaw = raw;
  if (!theirs) return;
  const { workspace, ahead } = mergeWorkspaces(state, theirs);
  state = workspace;
  if (ahead) scheduleSave();
  emit();
}

function scheduleSave() {
  dirty = true;
  saveTimer ??= setTimeout(save, SAVE_MS);
}

function save() {
  if (dirty) {
    try {
      pull();
      const raw = JSON.stringify(state);
      localStorage.setItem(STORAGE_KEY, raw);
      lastRaw = raw;
      dirty = false;
      notify({ unsaved: false });
    } catch {
      notify({ unsaved: true }); // full or blocked: tried again on the next change
    }
  }
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
}

function setState(next: Workspace) {
  state = next;
  scheduleSave();
  emit();
}

export function loadWorkspace() {
  if (loaded || typeof window === "undefined") return;
  loaded = true;
  window.addEventListener("pagehide", save);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) save();
  });
  window.addEventListener("storage", (e) => {
    if (e.key !== STORAGE_KEY) return;
    try {
      pull();
    } catch {
      notify({ unsaved: true });
    }
  });

  try {
    if (Object.keys(localStorage).some((k) => k.startsWith(ASIDE_KEY))) {
      notify({ setAside: true });
    }
    pull();
  } catch {
    notify({ unsaved: true });
  }
  if (state.pages.length === 0) {
    const welcome = makePage(null);
    welcome.id = "welcome"; // the same page in every tab that starts empty
    welcome.title = "Welcome to Lumina";
    welcome.icon = "✦";
    welcome.blocks[0].text =
      "A quieter place to think. Create a page from the sidebar, give it an icon, and start writing.";
    setState({ ...state, pages: [welcome], currentPageId: welcome.id });
  }
  save();
}

// ------------------------------------------------------------------- hooks

export function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function getWorkspace(): Workspace {
  return state;
}

export function getNotices(): Notices {
  return notices;
}

export function useWorkspace(): Workspace {
  return useSyncExternalStore(subscribe, getWorkspace, () => EMPTY);
}

export function useNotices(): Notices {
  return useSyncExternalStore(subscribe, getNotices, () => NO_NOTICES);
}

// ---------------------------------------------------------------- actions

/** A new version of a page. Its time always moves on: that is how versions are told apart. */
function touch(p: Page): Page {
  return { ...p, updatedAt: Math.max(Date.now(), p.updatedAt + 1) };
}

const count = (n: number) => `${n} page${n === 1 ? "" : "s"}`;

export function createPage(
  parentId: string | null = null,
  kind: Page["kind"] = "document",
): Page {
  const page = makePage(parentId, kind);
  setState({
    ...state,
    pages: [...state.pages, page],
    currentPageId: page.id,
  });
  return page;
}

/** Pass `undoLabel` when the change removes something; the reader is then offered a way back. */
export function updatePage(
  id: string,
  patch: Partial<Omit<Page, "id">>,
  undoLabel?: string,
) {
  const index = state.pages.findIndex((p) => p.id === id);
  if (index === -1) return;
  const page = state.pages[index];
  if (undoLabel) {
    notify({ event: { label: undoLabel, undo: [{ index, page }] } });
  } else if (notices.event?.undo.some((u) => u.page.id === id)) {
    notify({ event: null }); // undoing now would also undo this change
  }
  setState({
    ...state,
    pages: state.pages.map((p) =>
      p.id === id ? touch({ ...p, ...patch }) : p,
    ),
  });
}

export function setBlocks(pageId: string, blocks: Block[], undoLabel?: string) {
  updatePage(pageId, { blocks }, undoLabel);
}

export function deletePage(id: string) {
  const page = pageById(state, id);
  if (!page) return;
  const doomed = subtreeIds(state, id);
  const undo = state.pages.flatMap((p, index) =>
    doomed.has(p.id) ? [{ index, page: p }] : [],
  );
  const pages = state.pages.filter((p) => !doomed.has(p.id));
  let currentPageId = state.currentPageId;
  if (currentPageId && doomed.has(currentPageId)) {
    currentPageId = page.parentId ?? pages[0]?.id ?? null;
  }
  const deleted = Object.fromEntries(
    [
      ...Object.entries(state.deleted),
      ...undo.map((u) => [u.page.id, u.page.updatedAt] as const),
    ].slice(-MAX_DELETED),
  );
  const inside =
    undo.length > 1 ? ` and ${count(undo.length - 1)} inside it` : "";
  notify({ event: { label: `“${pageTitle(page)}”${inside} deleted`, undo } });
  setState({ pages, currentPageId, deleted });
}

export function undoLast() {
  const undo = notices.event?.undo ?? [];
  if (undo.length === 0) return;
  const pages = [...state.pages];
  for (const { index, page } of undo) {
    const at = pages.findIndex((p) => p.id === page.id);
    if (at === -1) pages.splice(index, 0, touch(page));
    else pages[at] = touch({ ...page, updatedAt: pages[at].updatedAt });
  }
  notify({ event: null });
  setState({
    ...state,
    pages: attachStrays(pages),
    currentPageId: undo[0].page.id,
  });
}

export function dismiss(notice: "setAside" | "event") {
  notify(notice === "event" ? { event: null } : { setAside: false });
}

export function openPage(id: string | null) {
  setState({ ...state, currentPageId: id });
}

// ------------------------------------------------------- backup and restore

/** Everything the reader could want to keep, as text for a file. */
export function exportNotes(): string {
  loadWorkspace();
  const unreadable: string[] = [];
  try {
    for (const k of Object.keys(localStorage)) {
      if (k.startsWith(ASIDE_KEY))
        unreadable.push(localStorage.getItem(k) ?? "");
    }
  } catch {
    // storage blocked: what is on screen is all there is
  }
  return JSON.stringify({ workspace: state, unreadable }, null, 2);
}

/** Bring back the pages of a backup. Nothing that is here now is replaced. */
export function restoreNotes(text: string) {
  let file: ReturnType<typeof cleanWorkspace> = null;
  try {
    file = cleanWorkspace(JSON.parse(text).workspace);
  } catch {
    // not JSON
  }
  if (!file) {
    notify({ event: { label: "That file is not a Lumina backup.", undo: [] } });
    return;
  }
  const versions = new Map(state.pages.map((p) => [p.id, p.updatedAt]));
  const restored = file.workspace.pages.flatMap((p) => {
    const here = versions.get(p.id);
    if (here === undefined) return [touch(p)];
    if (here === p.updatedAt) return [];
    return [{ ...touch(p), id: uid(), title: `${pageTitle(p)} (backup)` }];
  });
  const label =
    restored.length > 0
      ? `${count(restored.length)} restored`
      : "Everything in that backup is already here.";
  notify({ event: { label, undo: [] } });
  if (restored.length === 0) return;
  setState({
    ...state,
    pages: attachStrays([...state.pages, ...restored]),
    currentPageId: restored[0].id,
  });
}
