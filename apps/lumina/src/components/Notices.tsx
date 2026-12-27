"use client";

import { useEffect } from "react";
import { downloadNotes } from "@/lib/download";
import { dismiss, undoLast, useNotices } from "@/lib/store";

const EVENT_MS = 12_000;

/** What the reader must know about their notes: not saved, set aside, just deleted or restored. */
export default function Notices() {
  const { unsaved, setAside, event } = useNotices();

  useEffect(() => {
    if (!event) return;
    const timer = setTimeout(() => dismiss("event"), EVENT_MS);
    return () => clearTimeout(timer);
  }, [event]);

  const bar =
    "pointer-events-auto flex max-w-xl flex-wrap items-center gap-x-4 gap-y-1 rounded-xl border border-[var(--line)] bg-[var(--bg-raised)] px-4 py-2.5 text-sm shadow-[var(--shadow-soft)]";
  const action =
    "font-medium text-[var(--accent)] underline-offset-4 hover:underline";

  return (
    <div
      role="status"
      className="pointer-events-none fixed inset-x-0 bottom-4 z-40 flex flex-col items-center gap-2 px-4"
    >
      {unsaved && (
        <div className={bar}>
          <span>
            Not saved. This browser’s storage is full or blocked, so your latest
            changes exist only in this tab.
          </span>
          <button type="button" onClick={downloadNotes} className={action}>
            Download a copy
          </button>
        </div>
      )}
      {setAside && (
        <div className={bar}>
          <span>
            Some saved notes couldn’t be read. The original is kept in this
            browser.
          </span>
          <button type="button" onClick={downloadNotes} className={action}>
            Download it
          </button>
          <button
            type="button"
            onClick={() => dismiss("setAside")}
            className={action}
          >
            Hide
          </button>
        </div>
      )}
      {event && (
        <div className={bar}>
          <span className="line-clamp-2 min-w-0">{event.label}</span>
          {event.undo.length > 0 && (
            <button type="button" onClick={undoLast} className={action}>
              Undo
            </button>
          )}
        </div>
      )}
    </div>
  );
}
