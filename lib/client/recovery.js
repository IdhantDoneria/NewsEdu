'use client';

/** What an error page can do about a crash. Nothing here may throw: it runs when something else already has. */

const RELOADED = 'meridian.reloaded';
const STALE_CODE = /ChunkLoadError|Loading (CSS )?chunk|dynamically imported module|Failed to load chunk/i;

/**
 * A tab left open across a release asks for code that no longer exists. A
 * reload fixes that, so do it for the reader, at most once every few minutes.
 * @returns {boolean} true when a reload is on its way
 */
export function reloadIfOutdated(error) {
  if (!STALE_CODE.test(`${error?.name} ${error?.message}`)) return false;
  try {
    const last = Number(window.sessionStorage.getItem(RELOADED)) || 0;
    if (Date.now() - last < 5 * 60_000) return false;
    window.sessionStorage.setItem(RELOADED, String(Date.now()));
  } catch {
    return false; // cannot tell whether we already tried: do not risk a loop
  }
  window.location.reload();
  return true;
}

/** Remove everything this site saved in the browser, then start again from the front page. */
export function clearSavedAndReload() {
  for (const area of ['localStorage', 'sessionStorage']) {
    try {
      const store = window[area];
      for (const key of Object.keys(store)) if (key.startsWith('meridian.')) store.removeItem(key);
    } catch {
      /* storage unavailable */
    }
  }
  window.location.assign('/');
}
