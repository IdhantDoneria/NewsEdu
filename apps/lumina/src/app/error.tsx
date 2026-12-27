"use client";

import { useEffect } from "react";
import { downloadNotes } from "@/lib/download";

/** Shown in place of a page that crashed. The notes are in storage, not in the page. */
export default function PageError({
  error,
  retry,
}: {
  error: Error;
  retry: () => void;
}) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <main
      role="alert"
      className="mx-auto flex min-h-dvh max-w-md flex-col items-start justify-center gap-5 px-6"
    >
      <h1 className="font-[family-name:var(--font-display)] text-3xl">
        Something went wrong
      </h1>
      <p className="leading-relaxed text-[var(--fg-muted)]">
        Your notes are still saved in this browser. Try again, or download a
        copy to be safe.
      </p>
      <div className="flex gap-3">
        <button
          type="button"
          onClick={retry}
          className="rounded-full bg-[var(--fg)] px-6 py-2.5 text-sm text-[var(--bg)]"
        >
          Try again
        </button>
        <button
          type="button"
          onClick={downloadNotes}
          className="rounded-full border border-[var(--line)] px-6 py-2.5 text-sm"
        >
          Download my notes
        </button>
      </div>
    </main>
  );
}
