'use client';

/** localStorage persistence for ranking weights, the watchlist and saved searches. */

import { DEFAULT_WEIGHTS, sanitizeWeights } from '@/lib/personal/ranking.mjs';
import { cleanSearches, cleanWatchlist } from '@/lib/personal/saved.mjs';

const RANK_KEY = 'meridian.rank.v1';
const WATCH_KEY = 'meridian.watchlist.v1';
const SEARCH_KEY = 'meridian.searches.v1';
const MAX_SEARCHES = 12;
const MAX_SEEN = 200;

function read(key, fallback) {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function write(key, value) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage unavailable: the setting just won't persist */
  }
}

export function loadWeights() {
  return sanitizeWeights(read(RANK_KEY, DEFAULT_WEIGHTS));
}
export function saveWeights(weights) {
  write(RANK_KEY, sanitizeWeights(weights));
}

export function loadWatchlist() {
  return cleanWatchlist(read(WATCH_KEY, null));
}
export function saveWatchlist({ terms, only }) {
  write(WATCH_KEY, { terms, only: Boolean(only) });
}

/** Saved search: { id, label, filters, seenIds, createdAt } */
export function loadSearches() {
  return cleanSearches(read(SEARCH_KEY, []), { max: MAX_SEARCHES, maxSeen: MAX_SEEN });
}
export function saveSearches(list) {
  write(
    SEARCH_KEY,
    list.slice(0, MAX_SEARCHES).map((s) => ({ ...s, seenIds: (s.seenIds || []).slice(0, MAX_SEEN) }))
  );
}
