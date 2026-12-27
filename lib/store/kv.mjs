/**
 * Meridian Store: the app's key-value database, with no account or key needed.
 *
 * Three drivers behind one API, chosen on every call:
 *   redis   Upstash / Vercel KV over REST, when its env vars are set. Durable.
 *   vercel  the platform's Runtime Cache, reached through the request context.
 *           Shared by every server instance and kept across deployments, but
 *           Vercel may evict entries nobody has read for a while, so callers
 *           must be able to rebuild what they keep here (docs/storage.md).
 *   memory  an in-process Map (local dev, tests, builds).
 *
 * Functions never throw: failures resolve to null/false/0, or fall through to
 * memory for that one operation, so storage can never take a request down.
 * Values are JSON-serialisable. TTLs are in seconds.
 *
 * On `vercel`, read-modify-write operations (incr, push, hash writes) are
 * serialised within an instance but not across instances: a rare concurrent
 * write can be lost. Redis is atomic.
 */

import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';

const g = globalThis;
if (!g.__meridianKv) g.__meridianKv = { map: new Map() };
const mem = g.__meridianKv.map; // key -> { v, exp }

const REST_TIMEOUT_MS = 1500;
const CACHE_TIMEOUT_MS = 2000;
// After this many failures in a row a store is left alone for a while, so an
// outage costs one short wait per pause instead of a timeout on every operation.
const BREAK_AFTER = 3;
const BREAK_MS = 20_000;
const MEM_SWEEP_AT = 5000; // sweep expired entries once the map grows past this
const MEM_MAX = 50_000;

/** { url, token } from the Upstash or Vercel-KV env pair, else null. */
function restConfig() {
  const e = process.env;
  const pair = e.UPSTASH_REDIS_REST_URL && e.UPSTASH_REDIS_REST_TOKEN
    ? [e.UPSTASH_REDIS_REST_URL, e.UPSTASH_REDIS_REST_TOKEN]
    : e.KV_REST_API_URL && e.KV_REST_API_TOKEN
      ? [e.KV_REST_API_URL, e.KV_REST_API_TOKEN]
      : null;
  return pair ? { url: pair[0].replace(/\/+$/, ''), token: pair[1] } : null;
}

// ---- driver selection --------------------------------------------------------

let testCache = null;
/** Stand in for Vercel's Runtime Cache (tests): { get(key), set(key, value, { ttl }), delete(key) }. */
export function setTestRuntimeCache(cache) {
  testCache = cache;
}

function runtimeCache() {
  if (testCache) return testCache;
  try {
    return globalThis[Symbol.for('@vercel/request-context')]?.get?.()?.cache || null;
  } catch {
    return null;
  }
}

/** 'redis' | 'vercel' | 'memory' for the current request. */
export function kvDriver() {
  if (restConfig()) return 'redis';
  return runtimeCache() ? 'vercel' : 'memory';
}

/** True when what we store is shared between server instances. */
export function kvAvailable() {
  return kvDriver() !== 'memory';
}

if (!g.__meridianKvHealth) g.__meridianKvHealth = { redis: { fails: 0, until: 0 }, vercel: { fails: 0, until: 0 } };
const health = g.__meridianKvHealth;
const resting = (driver) => health[driver].until > Date.now();
function report(driver, ok) {
  const h = health[driver];
  h.fails = ok ? 0 : h.fails + 1;
  if (h.fails >= BREAK_AFTER) {
    h.until = Date.now() + BREAK_MS;
    h.fails = 0;
    console.error(`[store] ${driver} is not answering: using memory for ${BREAK_MS / 1000}s`);
  }
}
/** Forget past failures (tests). */
export function resetKvHealth() {
  for (const h of Object.values(health)) Object.assign(h, { fails: 0, until: 0 });
}

function within(ms, promise) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('store timed out')), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Run Redis commands through the REST pipeline endpoint. Resolves to an array
 * of results (one per command), or null when REST is not configured or any
 * part of the call failed.
 */
async function rest(commands) {
  const cfg = restConfig();
  if (!cfg || resting('redis')) return null;
  let ok = false;
  try {
    const res = await fetch(`${cfg.url}/pipeline`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(commands),
      cache: 'no-store',
      signal: AbortSignal.timeout(REST_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!Array.isArray(data) || data.length !== commands.length) return null;
    ok = true; // it answered: a rejected command is not an outage
    if (data.some((d) => !d || d.error)) return null;
    return data.map((d) => d.result);
  } catch {
    return null;
  } finally {
    report('redis', ok);
  }
}

function parse(s) {
  if (s == null) return null;
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

// ---- in-memory driver -------------------------------------------------------

function live(key) {
  const e = mem.get(key);
  if (!e) return null;
  if (e.exp && e.exp < Date.now()) {
    mem.delete(key);
    return null;
  }
  return e;
}

let nextSweep = 0;
function sweep() {
  if (mem.size <= MEM_SWEEP_AT) return;
  const now = Date.now();
  if (now < nextSweep && mem.size < MEM_MAX) return;
  nextSweep = now + 10_000; // a full pass on every write would be quadratic under a flood
  for (const [k, e] of mem) if (e.exp && e.exp < now) mem.delete(k);
  // Still too many live entries (a flood of distinct clients): drop the oldest.
  for (const k of mem.keys()) {
    if (mem.size < MEM_MAX) break;
    mem.delete(k);
  }
}

function memSet(key, value, ttlSec) {
  sweep();
  mem.set(key, { v: value, exp: ttlSec ? Date.now() + ttlSec * 1000 : 0 });
  return true;
}

function memIncr(key, ttlSec, by) {
  const e = live(key);
  const n = (typeof e?.v === 'number' ? e.v : 0) + by;
  sweep();
  mem.set(key, { v: n, exp: e?.exp || (ttlSec ? Date.now() + ttlSec * 1000 : 0) });
  return n;
}

function memPush(key, value, max, ttlSec) {
  const e = live(key);
  const list = Array.isArray(e?.v) ? e.v : [];
  list.unshift(value);
  if (list.length > max) list.length = max;
  sweep();
  mem.set(key, { v: list, exp: ttlSec ? Date.now() + ttlSec * 1000 : e?.exp || 0 });
  return list.length;
}

function memRange(key, start, stop) {
  const list = live(key)?.v;
  if (!Array.isArray(list)) return [];
  return list.slice(start, stop === -1 ? undefined : stop + 1);
}

// ---- Vercel Runtime Cache driver ----------------------------------------------

const VERCEL_KEEP_SEC = 365 * 24 * 3600; // "no TTL": ask for as long as the platform allows
const GZIP_OVER = 4096; // usage is metered per 8 KB, and items are capped at 2 MB
const cacheKey = (key) => `meridian$${createHash('sha256').update(key).digest('hex')}`;
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

function seal(value, exp) {
  const text = JSON.stringify(value);
  return text.length > GZIP_OVER ? { z: gzipSync(text).toString('base64'), exp } : { v: value, exp };
}

/**
 * The stored envelope { v, exp } or null. A miss and a timed-out read look the
 * same here, so a caller about to overwrite passes `sure` to look again first.
 */
async function vRead(cache, key, { sure = false } = {}) {
  for (let i = 0; ; i++) {
    const e = await within(CACHE_TIMEOUT_MS, cache.get(cacheKey(key)));
    if (e && typeof e === 'object') {
      if (e.exp && e.exp < Date.now()) return null;
      return { v: e.z ? JSON.parse(gunzipSync(Buffer.from(e.z, 'base64')).toString()) : e.v, exp: e.exp || 0 };
    }
    if (!sure || i >= 2) return null;
    await pause(60 * (i + 1));
  }
}

async function vWrite(cache, key, value, exp = 0) {
  const ttl = exp ? Math.max(1, Math.ceil((exp - Date.now()) / 1000)) : VERCEL_KEEP_SEC;
  await within(CACHE_TIMEOUT_MS, cache.set(cacheKey(key), seal(value, exp), { ttl, name: key.slice(0, 80) }));
}

const locks = new Map(); // key -> tail of the queue of writes to that key
function serial(key, fn) {
  const run = (locks.get(key) || Promise.resolve()).then(fn, fn);
  const tail = run.catch(() => {}).then(() => {
    if (locks.get(key) === tail) locks.delete(key);
  });
  locks.set(key, tail);
  return run;
}

/** Read, change and write back one entry; `fn(current)` returns the new value. */
function vUpdate(cache, key, fn, { ttlSec, keepExpiry = false } = {}) {
  return serial(key, async () => {
    const cur = await vRead(cache, key, { sure: true });
    const next = fn(cur ? cur.v : null);
    const fresh = ttlSec ? Date.now() + ttlSec * 1000 : 0;
    await vWrite(cache, key, next, keepExpiry && cur?.exp ? cur.exp : fresh || cur?.exp || 0);
    return next;
  });
}

/** Run `viaCache` on the Vercel driver, `viaMemory` otherwise or when it fails. */
async function shared(viaCache, viaMemory) {
  const cache = runtimeCache();
  if (cache && !resting('vercel')) {
    try {
      const out = await viaCache(cache);
      report('vercel', true);
      return out;
    } catch {
      report('vercel', false); // fall through: this one operation is served from memory
    }
  }
  return viaMemory();
}

// ---- public API -------------------------------------------------------------

export async function kvGet(key) {
  try {
    const r = await rest([['GET', key]]);
    if (r) return parse(r[0]);
    return await shared(
      async (c) => (await vRead(c, key))?.v ?? null,
      () => live(key)?.v ?? null
    );
  } catch {
    return null;
  }
}

export async function kvSet(key, value, { ttlSec } = {}) {
  try {
    const cmd = ['SET', key, JSON.stringify(value)];
    if (ttlSec) cmd.push('EX', Math.ceil(ttlSec));
    const r = await rest([cmd]);
    if (r) return r[0] === 'OK';
    return await shared(
      async (c) => {
        await serial(key, () => vWrite(c, key, value, ttlSec ? Date.now() + ttlSec * 1000 : 0));
        return true;
      },
      () => memSet(key, value, ttlSec)
    );
  } catch {
    return false;
  }
}

export async function kvDel(key) {
  try {
    const r = await rest([['DEL', key]]);
    if (r) return Number(r[0]) > 0;
    return await shared(
      async (c) => {
        await serial(key, () => within(CACHE_TIMEOUT_MS, c.delete(cacheKey(key))));
        return true;
      },
      () => mem.delete(key)
    );
  } catch {
    return false;
  }
}

/**
 * Counter (+1, or `by`); the TTL is set when the key is created. Returns the new count.
 * `local: true` keeps it in this instance's memory unless Redis is configured:
 * right for per-minute limits, which are not worth a metered write each.
 */
export async function kvIncr(key, { ttlSec, local = false, by = 1 } = {}) {
  try {
    const cmds = [by === 1 ? ['INCR', key] : ['INCRBY', key, by]];
    if (ttlSec) cmds.push(['EXPIRE', key, Math.ceil(ttlSec), 'NX']);
    const r = await rest(cmds);
    if (r) return Number(r[0]);
    if (local) return memIncr(key, ttlSec, by);
    return await shared(
      (c) => vUpdate(c, key, (n) => (typeof n === 'number' ? n : 0) + by, { ttlSec, keepExpiry: true }),
      () => memIncr(key, ttlSec, by)
    );
  } catch {
    return 0;
  }
}

/** Prepend to a capped list (newest first). Returns the resulting length. `local` as in kvIncr. */
export async function kvPush(key, value, { max = 500, ttlSec, local = false } = {}) {
  try {
    const cmds = [
      ['LPUSH', key, JSON.stringify(value)],
      ['LTRIM', key, 0, Math.max(1, max) - 1],
    ];
    if (ttlSec) cmds.push(['EXPIRE', key, Math.ceil(ttlSec)]);
    const r = await rest(cmds);
    if (r) return Math.min(Number(r[0]), max);
    if (local) return memPush(key, value, max, ttlSec);
    return await shared(
      async (c) => (await vUpdate(c, key, (l) => [value, ...(Array.isArray(l) ? l : [])].slice(0, max), { ttlSec })).length,
      () => memPush(key, value, max, ttlSec)
    );
  } catch {
    return 0;
  }
}

/** Inclusive range like Redis LRANGE; stop = -1 means to the end. Pass `local` for lists pushed with it. */
export async function kvRange(key, start = 0, stop = -1, { local = false } = {}) {
  try {
    const r = await rest([['LRANGE', key, start, stop]]);
    if (r) return (Array.isArray(r[0]) ? r[0] : []).map(parse).filter((v) => v !== null);
    if (local) return memRange(key, start, stop);
    return await shared(
      async (c) => {
        const l = (await vRead(c, key))?.v;
        return Array.isArray(l) ? l.slice(start, stop === -1 ? undefined : stop + 1) : [];
      },
      () => memRange(key, start, stop)
    );
  } catch {
    return [];
  }
}

// ---- hashes: many small records under one key ----------------------------------

const plain = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});

/** All fields of a hash as an object ({} when there is none). */
export async function kvHGetAll(key) {
  try {
    const r = await rest([['HGETALL', key]]);
    if (r) {
      const flat = Array.isArray(r[0]) ? r[0] : [];
      const out = {};
      for (let i = 0; i + 1 < flat.length; i += 2) out[flat[i]] = parse(flat[i + 1]);
      return out;
    }
    return await shared(
      async (c) => plain((await vRead(c, key, { sure: true }))?.v),
      () => ({ ...plain(live(key)?.v) })
    );
  } catch {
    return {};
  }
}

/** Set several fields at once. */
export async function kvHSet(key, fields) {
  try {
    const entries = Object.entries(fields || {});
    if (entries.length === 0) return true;
    const r = await rest([['HSET', key, ...entries.flatMap(([f, v]) => [f, JSON.stringify(v)])]]);
    if (r) return true;
    return await shared(
      async (c) => {
        await vUpdate(c, key, (h) => ({ ...plain(h), ...fields }));
        return true;
      },
      () => memSet(key, { ...plain(live(key)?.v), ...fields })
    );
  } catch {
    return false;
  }
}

/** Delete fields from a hash. */
export async function kvHDel(key, names) {
  try {
    const list = [].concat(names || []);
    if (list.length === 0) return true;
    const r = await rest([['HDEL', key, ...list]]);
    if (r) return true;
    const without = (h) => Object.fromEntries(Object.entries(plain(h)).filter(([f]) => !list.includes(f)));
    return await shared(
      async (c) => {
        await vUpdate(c, key, without);
        return true;
      },
      () => memSet(key, without(live(key)?.v))
    );
  } catch {
    return false;
  }
}
