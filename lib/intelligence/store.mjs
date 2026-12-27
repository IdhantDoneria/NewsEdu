/**
 * Where generated analyses are kept.
 *
 * Each server has them in memory (shared across requests and HMR via
 * globalThis) and, in local development, in a file under .data/; on a read-only
 * filesystem the file layer disables itself. What a model wrote is also put in
 * the shared store (lib/store/kv.mjs), so a story is analysed once for all
 * readers and not once per server: `findStored` looks there before anybody
 * spends a model call.
 *
 * The previous version of each analysis is retained too, which is what powers
 * material-change detection ("What Changed").
 */

import fs from 'node:fs';
import path from 'node:path';

import { keepAlive } from '../keepalive.mjs';
import { kvAvailable, kvGet, kvSet } from '../store/kv.mjs';

const FILE = path.join(process.cwd(), '.data', 'intel-store.json');
const MAX_ENTRIES = 400;
const SHARE_SEC = 72 * 3600; // as long as a story can be opened
// How long "no other server has it" is believed. Reads are metered, model calls cost more.
const LOOK_AGAIN_MS = 10 * 60_000;
const LOOK_AGAIN_TO_WRITE_MS = 60_000;

const g = globalThis;
if (!g.__meridianIntelStore) {
  g.__meridianIntelStore = { map: new Map(), loaded: false, fsOk: true };
}
const state = g.__meridianIntelStore;

function loadFromDisk() {
  if (state.loaded) return;
  state.loaded = true;
  try {
    const raw = fs.readFileSync(FILE, 'utf8');
    const obj = JSON.parse(raw);
    for (const [k, v] of Object.entries(obj)) state.map.set(k, v);
  } catch {
    // Missing file or unreadable FS — fine, start empty.
  }
}

let saveTimer = null;
function scheduleSave() {
  if (!state.fsOk || saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.mkdirSync(path.dirname(FILE), { recursive: true });
      fs.writeFileSync(FILE, JSON.stringify(Object.fromEntries(state.map)));
    } catch {
      state.fsOk = false; // read-only FS (serverless) — stay in-memory only
    }
  }, 500);
  // Don't hold the process open just for a pending cache flush.
  if (typeof saveTimer.unref === 'function') saveTimer.unref();
}

function evictIfNeeded() {
  if (state.map.size <= MAX_ENTRIES) return;
  const entries = [...state.map.entries()].sort(
    (a, b) => (a[1].savedAt || 0) - (b[1].savedAt || 0)
  );
  for (let i = 0; i < entries.length - MAX_ENTRIES; i++) {
    state.map.delete(entries[i][0]);
  }
}

export function getStored(key) {
  loadFromDisk();
  return state.map.get(key) || null;
}

/** Keep `value`; with `share`, for every server. */
export function putStored(key, value, { share = false } = {}) {
  loadFromDisk();
  const entry = { ...value, savedAt: Date.now() };
  state.map.set(key, entry);
  evictIfNeeded();
  scheduleSave();
  if (share && kvAvailable()) keepAlive(kvSet(key, entry, { ttlSec: SHARE_SEC }));
}

const lookups = new Map(); // key -> { at, done } of the last look in the shared store

/**
 * What is kept under `key`, also when another server wrote it. The shared store
 * is asked only when there is no finished entry for `version` here, and per key
 * at most every ten minutes, or every minute for a caller that would otherwise
 * have a model write it (`toWrite`).
 */
export async function findStored(key, version, { toWrite = false } = {}) {
  const mine = getStored(key);
  if (!kvAvailable() || (mine?.version === version && !mine.fallback)) return mine;
  let look = lookups.get(key);
  if (!look || Date.now() - look.at > (toWrite ? LOOK_AGAIN_TO_WRITE_MS : LOOK_AGAIN_MS)) {
    if (lookups.size > 1000) lookups.clear();
    look = { at: Date.now(), done: kvGet(key).then((theirs) => adopt(key, version, theirs)) };
    lookups.set(key, look);
  }
  await look.done;
  return getStored(key);
}

/** An entry for another version is only better than nothing. */
function adopt(key, version, theirs) {
  if (typeof theirs?.version !== 'string') return;
  if (theirs.version !== version && getStored(key)) return;
  state.map.set(key, theirs);
  evictIfNeeded();
}

/** Forget everything this server holds (tests). */
export function _resetStored() {
  state.map.clear();
  lookups.clear();
}
