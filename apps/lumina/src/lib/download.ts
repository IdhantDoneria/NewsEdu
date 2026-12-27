"use client";

import { exportNotes } from "./store.ts";

/** Save every note, readable or not, to a file on the reader's device. */
export function downloadNotes() {
  const url = URL.createObjectURL(
    new Blob([exportNotes()], { type: "application/json" }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = `lumina-notes-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
