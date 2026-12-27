"use client";

import { useEffect, useState } from "react";
import { loadWorkspace, useWorkspace } from "@/lib/store";
import { pageById } from "@/lib/model";
import CommandPalette from "./CommandPalette";
import Notices from "./Notices";
import Sidebar from "./Sidebar";
import PageView from "./PageView";

export default function Workspace() {
  const ws = useWorkspace();
  const [ready, setReady] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false); // phones: the sidebar slides over the page

  useEffect(() => {
    loadWorkspace();
    setReady(true);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((o) => !o);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => setMenuOpen(false), [ws.currentPageId]);

  if (!ready) {
    return (
      <div className="flex h-dvh items-center justify-center text-xs tracking-[0.3em] uppercase text-[var(--fg-faint)]">
        Lumina
      </div>
    );
  }

  const current = pageById(ws, ws.currentPageId);

  return (
    <div className="flex h-dvh overflow-hidden">
      <Sidebar
        open={menuOpen}
        onClose={() => setMenuOpen(false)}
        onSearch={() => {
          setMenuOpen(false);
          setPaletteOpen(true);
        }}
      />
      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
      />
      <Notices />
      <main className="min-w-0 flex-1 overflow-y-auto bg-[var(--bg)]">
        <button
          type="button"
          onClick={() => setMenuOpen(true)}
          className="sticky top-0 z-20 w-full border-b border-[var(--line)] bg-[var(--bg)] px-5 py-3 text-left text-sm text-[var(--fg-muted)] md:hidden"
        >
          ☰ Pages
        </button>
        {current ? (
          <PageView key={current.id} page={current} />
        ) : (
          <div className="flex h-full items-center justify-center text-sm text-[var(--fg-faint)]">
            Select a page, or create one from the sidebar.
          </div>
        )}
      </main>
    </div>
  );
}
