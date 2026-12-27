'use client';

/**
 * What this tab was showing, kept in memory while the reader moves between
 * pages, so that Back from a story returns to the same edition, search, briefing
 * or quiz, at the same place on the page. It is empty on the server and after a
 * full page load, so a page's first render there is always its default one.
 */

const kept = new Map(); // key -> { at, value }, oldest first
const MAX = 80;

/** Call from effects and event handlers only, never while rendering. */
export function remember(key, value) {
  if (typeof window === 'undefined') return; // on the server this module is shared by all readers
  kept.delete(key);
  if (value !== undefined) kept.set(key, { at: Date.now(), value });
  if (kept.size > MAX) kept.delete(kept.keys().next().value);
}

/** The value kept under `key`, unless it is older than `maxAgeMs`; otherwise undefined. */
export function remembered(key, maxAgeMs = Infinity) {
  const hit = kept.get(key);
  return hit && Date.now() - hit.at < maxAgeMs ? hit.value : undefined;
}

/** Forget everything: after a crash, what a page was showing may be what broke it. */
export const forget = () => kept.clear();

/** A choice from a fixed list, which also outlives a reload (phones drop tabs left in the background). */
export function rememberChoice(key, value) {
  remember(key, value);
  try {
    window.sessionStorage.setItem(`meridian.${key}`, value);
  } catch {
    /* storage unavailable: it still lasts until the next reload */
  }
}

export function lastChoice(key, allowed) {
  try {
    const value = remembered(key) ?? window.sessionStorage.getItem(`meridian.${key}`);
    return allowed.includes(value) ? value : null;
  } catch {
    return null;
  }
}
