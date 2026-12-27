"use client";

import Link from "next/link";
import { useState } from "react";
import { childrenOf, Page, pageTitle, Workspace } from "@/lib/model";
import { downloadNotes } from "@/lib/download";
import {
  createPage,
  deletePage,
  openPage,
  restoreNotes,
  useWorkspace,
} from "@/lib/store";
import ThemeToggle from "./ThemeToggle";

function PageNode({
  ws,
  page,
  depth,
  expanded,
  toggle,
  onOpen,
}: {
  ws: Workspace;
  page: Page;
  depth: number;
  expanded: Set<string>;
  toggle: (id: string) => void;
  onOpen: () => void;
}) {
  const kids = childrenOf(ws, page.id);
  const open = expanded.has(page.id);

  return (
    <div>
      <div
        style={{ paddingLeft: `${depth * 14}px` }}
        className={`group flex items-center gap-1 rounded-md px-2 py-1.5 text-sm transition-colors ${
          ws.currentPageId === page.id
            ? "bg-[var(--bg-raised)] text-[var(--fg)] shadow-[var(--shadow-soft)]"
            : "text-[var(--fg-muted)] hover:bg-[var(--bg-raised)]/60"
        }`}
      >
        <button
          type="button"
          aria-label={`${open ? "Collapse" : "Expand"} ${pageTitle(page)}`}
          aria-expanded={open}
          onClick={() => toggle(page.id)}
          className={`flex h-4 w-4 shrink-0 items-center justify-center rounded text-[9px] text-[var(--fg-faint)] transition-transform duration-200 hover:text-[var(--fg)] ${
            open ? "rotate-90" : ""
          } ${kids.length === 0 ? "reveal" : ""}`}
        >
          ▶
        </button>
        <button
          type="button"
          onClick={() => {
            openPage(page.id);
            onOpen();
          }}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
        >
          <span className="w-5 shrink-0 text-center">{page.icon}</span>
          <span className="truncate">{pageTitle(page)}</span>
        </button>
        <button
          type="button"
          aria-label={`Add sub-page to ${pageTitle(page)}`}
          onClick={() => {
            if (!open) toggle(page.id);
            createPage(page.id);
          }}
          className="reveal flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--fg-faint)] hover:text-[var(--accent)]"
        >
          ＋
        </button>
        <button
          type="button"
          aria-label={`Delete ${pageTitle(page)}`}
          onClick={() => deletePage(page.id)}
          className="reveal flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--fg-faint)] hover:text-red-500"
        >
          ×
        </button>
      </div>
      {open &&
        kids.map((k) => (
          <PageNode
            key={k.id}
            ws={ws}
            page={k}
            depth={depth + 1}
            expanded={expanded}
            toggle={toggle}
            onOpen={onOpen}
          />
        ))}
      {open && kids.length === 0 && (
        <p
          style={{ paddingLeft: `${(depth + 1) * 14 + 28}px` }}
          className="py-1 text-xs text-[var(--fg-faint)]"
        >
          No pages inside
        </p>
      )}
    </div>
  );
}

export default function Sidebar({
  open,
  onClose,
  onSearch,
}: {
  /** phones only: from tablets up the sidebar is always there */
  open: boolean;
  onClose: () => void;
  onSearch: () => void;
}) {
  const ws = useWorkspace();
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const roots = childrenOf(ws, null);

  const toggle = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <>
      {open && (
        <button
          type="button"
          aria-label="Close pages"
          onClick={onClose}
          className="fixed inset-0 z-30 bg-black/30 md:hidden"
        />
      )}
      <aside
        onKeyDown={(e) => e.key === "Escape" && onClose()}
        className={`fixed inset-y-0 left-0 z-30 flex w-72 max-w-[85vw] shrink-0 flex-col border-r border-[var(--line)] bg-[var(--bg-sunken)] transition-transform duration-200 md:static md:w-64 md:translate-x-0 ${
          open ? "" : "-translate-x-full max-md:invisible"
        }`}
      >
        <div className="flex items-center justify-between px-4 py-4">
          <Link
            href="/"
            className="font-[family-name:var(--font-display)] text-sm tracking-[0.18em] uppercase text-[var(--fg-muted)] transition-colors hover:text-[var(--fg)]"
          >
            Lumina
          </Link>
          <ThemeToggle />
        </div>

        <div className="px-2 pb-1">
          <button
            type="button"
            onClick={onSearch}
            className="flex w-full items-center justify-between rounded-md border border-[var(--line)] bg-[var(--bg-raised)]/60 px-3 py-1.5 text-sm text-[var(--fg-faint)] transition-colors hover:border-[var(--accent)] hover:text-[var(--fg-muted)]"
          >
            <span>Search…</span>
            <kbd className="text-[10px] tracking-wider">⌘K</kbd>
          </button>
        </div>

        <nav className="flex-1 overflow-y-auto px-2 pb-2">
          <p className="px-2 pt-2 pb-1 text-[10px] tracking-[0.22em] uppercase text-[var(--fg-faint)]">
            Pages
          </p>
          {roots.length === 0 && (
            <p className="px-2 py-1 text-xs text-[var(--fg-faint)]">
              No pages yet.
            </p>
          )}
          {roots.map((p) => (
            <PageNode
              key={p.id}
              ws={ws}
              page={p}
              depth={0}
              expanded={expanded}
              toggle={toggle}
              onOpen={onClose}
            />
          ))}
        </nav>

        <div className="border-t border-[var(--line)] p-2">
          <button
            type="button"
            onClick={() => createPage(null)}
            className="w-full rounded-md px-2 py-2 text-left text-sm text-[var(--fg-muted)] transition-colors hover:bg-[var(--bg-raised)] hover:text-[var(--fg)]"
          >
            ＋ New page
          </button>
          <button
            type="button"
            onClick={() => createPage(null, "database")}
            className="w-full rounded-md px-2 py-2 text-left text-sm text-[var(--fg-muted)] transition-colors hover:bg-[var(--bg-raised)] hover:text-[var(--fg)]"
          >
            ▦ New database
          </button>
          <div
            title="Your notes exist only in this browser. Keep a copy."
            className="flex gap-4 px-2 py-1 text-xs text-[var(--fg-faint)]"
          >
            <button
              type="button"
              onClick={downloadNotes}
              className="transition-colors hover:text-[var(--fg)]"
            >
              Back up
            </button>
            <label className="cursor-pointer transition-colors focus-within:underline hover:text-[var(--fg)]">
              Restore
              <input
                type="file"
                accept=".json,application/json"
                className="sr-only"
                onChange={async (e) => {
                  const input = e.currentTarget;
                  const file = input.files?.[0];
                  if (file) restoreNotes(await file.text().catch(() => ""));
                  input.value = ""; // the same file can be chosen again
                }}
              />
            </label>
          </div>
        </div>
      </aside>
    </>
  );
}
