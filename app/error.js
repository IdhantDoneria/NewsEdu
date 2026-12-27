'use client';

import { useEffect } from 'react';

import { clearSavedAndReload, reloadIfOutdated } from '@/lib/client/recovery';
import { forget } from '@/lib/client/visit';

/** Shown in place of a page that crashed. The rest of the site keeps working. */
export default function PageError({ error, retry }) {
  useEffect(() => {
    forget(); // so that trying again starts from fresh data
    if (!reloadIfOutdated(error)) console.error(error);
  }, [error]);

  return (
    <main className="shell crash-page" role="alert">
      <h1>This page hit a problem</h1>
      <p>The rest of the brief still works. Try the page again, or go back to the front page.</p>
      <div className="crash-actions">
        <button type="button" className="follow-btn" onClick={() => retry()}>
          Try again
        </button>
        {/* A full page load on purpose: it starts clean. */}
        <a className="chip" href="/">
          Front page
        </a>
      </div>
      <details>
        <summary>Still broken?</summary>
        <p>
          Something this browser saved may be damaged. Clearing it removes your interests, followed stories, watchlist,
          saved searches, alert settings and chat from this browser.
        </p>
        <button type="button" className="chip" onClick={clearSavedAndReload}>
          Clear saved data and restart
        </button>
      </details>
    </main>
  );
}
