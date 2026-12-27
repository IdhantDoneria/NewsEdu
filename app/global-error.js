'use client';

import { useEffect } from 'react';

import { clearSavedAndReload, reloadIfOutdated } from '@/lib/client/recovery';

const button = {
  font: '600 0.9rem system-ui, sans-serif',
  padding: '0.6rem 1.1rem',
  margin: '0 0.4rem 0.6rem 0',
  border: '1px solid #181511',
  cursor: 'pointer',
};

/** Last resort: the shared layout itself crashed, so nothing from it (styles included) can be used here. */
export default function GlobalError({ error }) {
  useEffect(() => {
    if (!reloadIfOutdated(error)) console.error(error);
  }, [error]);

  return (
    <html lang="en">
      <body style={{ margin: 0, background: '#f7f3ea', color: '#181511', fontFamily: "Georgia, 'Times New Roman', serif" }}>
        <title>Something went wrong — The Meridian Brief</title>
        <main role="alert" style={{ maxWidth: '34rem', margin: '0 auto', padding: '18vh 1.25rem 2rem', lineHeight: 1.55 }}>
          <h1 style={{ fontSize: '2rem', margin: '0 0 0.75rem' }}>The Meridian Brief hit a problem</h1>
          <p>Reload the page. If it keeps happening, clear what this browser saved for the site (interests, followed stories, alerts, chat) and start again.</p>
          <button type="button" style={{ ...button, background: '#181511', color: '#fffdf6' }} onClick={() => window.location.reload()}>
            Reload
          </button>
          <button type="button" style={{ ...button, background: 'transparent', color: '#181511' }} onClick={clearSavedAndReload}>
            Clear saved data and restart
          </button>
        </main>
      </body>
    </html>
  );
}
