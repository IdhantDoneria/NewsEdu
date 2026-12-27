import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { kvAvailable, kvGet, kvSet, kvDel, kvIncr, kvPush, kvRange, resetKvHealth } from '../lib/store/kv.mjs';

const ENV_KEYS = ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'KV_REST_API_URL', 'KV_REST_API_TOKEN'];
const realFetch = globalThis.fetch;
const realNow = Date.now;
let saved;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  globalThis.__meridianKv.map.clear();
  resetKvHealth();
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  globalThis.fetch = realFetch;
  Date.now = realNow;
});

/** Mock the REST pipeline: replies[i] is the array of results (or a Response-ish) for call i. */
function mockFetch(handler) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, init, body });
    return handler(body, calls.length - 1);
  };
  return calls;
}
const ok = (results) => ({ ok: true, json: async () => results.map((result) => ({ result })) });

// ---- memory fallback ------------------------------------------------------------

test('kvAvailable reads the env at call time and needs both halves of a pair', () => {
  assert.equal(kvAvailable(), false);
  process.env.UPSTASH_REDIS_REST_URL = 'https://x.upstash.io';
  assert.equal(kvAvailable(), false);
  process.env.UPSTASH_REDIS_REST_TOKEN = 't';
  assert.equal(kvAvailable(), true);
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  process.env.KV_REST_API_URL = 'https://y.kv.vercel-storage.com';
  process.env.KV_REST_API_TOKEN = 't';
  assert.equal(kvAvailable(), true);
});

test('memory: get/set/del round trip and missing keys are null', async () => {
  assert.equal(await kvGet('a'), null);
  assert.equal(await kvSet('a', { n: 1 }), true);
  assert.deepEqual(await kvGet('a'), { n: 1 });
  assert.equal(await kvDel('a'), true);
  assert.equal(await kvGet('a'), null);
  assert.equal(await kvDel('a'), false);
});

test('memory: TTL expiry for set, incr and push', async () => {
  let t = 1_000_000;
  Date.now = () => t;
  await kvSet('s', 'v', { ttlSec: 10 });
  await kvIncr('c', { ttlSec: 10 });
  await kvPush('l', 'x', { ttlSec: 10 });
  t += 9_000;
  assert.equal(await kvGet('s'), 'v');
  assert.equal(await kvIncr('c', { ttlSec: 10 }), 2); // ttl is set at creation, not extended
  assert.deepEqual(await kvRange('l'), ['x']);
  t += 2_000;
  assert.equal(await kvGet('s'), null);
  assert.equal(await kvIncr('c', { ttlSec: 10 }), 1); // expired, restarted
  assert.deepEqual(await kvRange('l'), []);
});

test('memory: push is newest-first and capped; range is inclusive', async () => {
  for (const v of [1, 2, 3, 4]) await kvPush('l', v, { max: 3 });
  assert.deepEqual(await kvRange('l'), [4, 3, 2]);
  assert.deepEqual(await kvRange('l', 0, 1), [4, 3]);
  assert.deepEqual(await kvRange('l', 1, -1), [3, 2]);
  assert.deepEqual(await kvRange('missing'), []);
});

// ---- REST driver ----------------------------------------------------------------

function useRest() {
  process.env.UPSTASH_REDIS_REST_URL = 'https://x.upstash.io/';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'tok';
}

test('rest: GET parses JSON, sends bearer auth to the pipeline endpoint', async () => {
  useRest();
  const calls = mockFetch(() => ok([JSON.stringify({ a: 1 })]));
  assert.deepEqual(await kvGet('k'), { a: 1 });
  assert.equal(calls[0].url, 'https://x.upstash.io/pipeline');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer tok');
  assert.deepEqual(calls[0].body, [['GET', 'k']]);
  assert.ok(calls[0].init.signal, 'request carries a timeout signal');
});

test('rest: Vercel KV env names work too', async () => {
  process.env.KV_REST_API_URL = 'https://y.kv.vercel-storage.com';
  process.env.KV_REST_API_TOKEN = 'kvtok';
  const calls = mockFetch(() => ok([null]));
  assert.equal(await kvGet('k'), null);
  assert.equal(calls[0].init.headers.Authorization, 'Bearer kvtok');
});

test('rest: a successful miss is authoritative (memory is not consulted)', async () => {
  await kvSet('k', 'in-memory'); // written before KV was configured
  useRest();
  mockFetch(() => ok([null]));
  assert.equal(await kvGet('k'), null);
});

test('rest: SET with EX, and without', async () => {
  useRest();
  const calls = mockFetch(() => ok(['OK']));
  assert.equal(await kvSet('k', { v: 1 }, { ttlSec: 60 }), true);
  assert.deepEqual(calls[0].body, [['SET', 'k', '{"v":1}', 'EX', 60]]);
  assert.equal(await kvSet('k2', 'x'), true);
  assert.deepEqual(calls[1].body, [['SET', 'k2', '"x"']]);
});

test('rest: INCR + EXPIRE NX in one pipeline', async () => {
  useRest();
  const calls = mockFetch(() => ok([3, 1]));
  assert.equal(await kvIncr('c', { ttlSec: 60 }), 3);
  assert.deepEqual(calls[0].body, [['INCR', 'c'], ['EXPIRE', 'c', 60, 'NX']]);
  mockFetch(() => ok([4]));
  assert.equal(await kvIncr('c'), 4);
});

test('rest: LPUSH + LTRIM (+ EXPIRE) and LRANGE', async () => {
  useRest();
  let calls = mockFetch(() => ok([7, 'OK', 1]));
  assert.equal(await kvPush('l', { a: 1 }, { max: 5, ttlSec: 30 }), 5); // length capped at max
  assert.deepEqual(calls[0].body, [['LPUSH', 'l', '{"a":1}'], ['LTRIM', 'l', 0, 4], ['EXPIRE', 'l', 30]]);

  calls = mockFetch(() => ok([2, 'OK']));
  assert.equal(await kvPush('l', 'x', { max: 5 }), 2);
  assert.equal(calls[0].body.length, 2);

  calls = mockFetch(() => ok([['{"a":1}', 'not json', '"b"']]));
  assert.deepEqual(await kvRange('l', 0, 9), [{ a: 1 }, 'b']); // unparseable entries dropped
  assert.deepEqual(calls[0].body, [['LRANGE', 'l', 0, 9]]);
});

test('rest: DEL', async () => {
  useRest();
  const calls = mockFetch(() => ok([1]));
  assert.equal(await kvDel('k'), true);
  assert.deepEqual(calls[0].body, [['DEL', 'k']]);
  mockFetch(() => ok([0]));
  assert.equal(await kvDel('k'), false);
});

test('rest failures fall through to memory and never throw', async () => {
  useRest();
  const failures = [
    () => { throw new Error('network down'); },
    () => ({ ok: false, status: 500, json: async () => ({}) }),
    () => ({ ok: true, json: async () => [{ error: 'ERR boom' }] }),
    () => ({ ok: true, json: async () => ({ not: 'an array' }) }),
    () => ({ ok: true, json: async () => { throw new SyntaxError('bad json'); } }),
  ];
  for (const f of failures) {
    mockFetch(f);
    globalThis.__meridianKv.map.clear();
    assert.equal(await kvSet('k', 'v', { ttlSec: 60 }), true);
    assert.equal(await kvGet('k'), 'v');
    assert.equal(await kvIncr('c'), 1);
    assert.equal(await kvIncr('c'), 2);
    await kvPush('l', 1);
    await kvPush('l', 2);
    assert.deepEqual(await kvRange('l'), [2, 1]);
    assert.equal(await kvDel('k'), true);
  }
});

test('rest: a hung request is aborted by the timeout and falls through', async () => {
  useRest();
  globalThis.fetch = (url, init) =>
    new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason));
    });
  const keepAlive = setTimeout(() => {}, 5000); // AbortSignal.timeout timers are unref'd
  const t0 = realNow();
  assert.equal(await kvSet('k', 'v'), true);
  const took = realNow() - t0;
  assert.ok(took >= 1400 && took < 3000, `took ${took}ms`);
  assert.equal(await kvGet('k'), 'v'); // served from memory after the failed write
  clearTimeout(keepAlive);
});

/* ------------------------- Vercel Runtime Cache driver ------------------------- */

const K = await import('../lib/store/kv.mjs');

function fakeCache() {
  const map = new Map();
  return {
    map,
    async get(k) {
      return map.has(k) ? structuredClone(map.get(k)) : null;
    },
    async set(k, v, opts) {
      assert.ok(opts.ttl >= 1);
      map.set(k, structuredClone(v));
    },
    async delete(k) {
      map.delete(k);
    },
  };
}
async function onVercel(fn, cache = fakeCache()) {
  K.setTestRuntimeCache(cache);
  try {
    await fn(cache);
  } finally {
    K.setTestRuntimeCache(null);
  }
}

test('vercel: chosen when the platform cache is there, but Redis still wins', () =>
  onVercel(async () => {
    assert.equal(K.kvDriver(), 'vercel');
    assert.equal(K.kvAvailable(), true);
    process.env.KV_REST_API_URL = 'https://kv.example.com';
    process.env.KV_REST_API_TOKEN = 't';
    assert.equal(K.kvDriver(), 'redis');
    delete process.env.KV_REST_API_URL;
    delete process.env.KV_REST_API_TOKEN;
  }));

test('vercel: values, counters, lists and hashes round trip, large values compressed', () =>
  onVercel(async (cache) => {
    const big = { text: 'lorem ipsum '.repeat(5000) };
    await K.kvSet('v:big', big);
    assert.deepEqual(await K.kvGet('v:big'), big);
    assert.ok(JSON.stringify([...cache.map.values()][0]).length < 5000);
    assert.equal(await K.kvIncr('v:n', { ttlSec: 60 }), 1);
    assert.equal(await K.kvIncr('v:n', { ttlSec: 60 }), 2);
    await K.kvPush('v:l', 'a', { max: 2 });
    await K.kvPush('v:l', 'b', { max: 2 });
    assert.equal(await K.kvPush('v:l', 'c', { max: 2 }), 2);
    assert.deepEqual(await K.kvRange('v:l'), ['c', 'b']);
    await K.kvHSet('v:h', { a: 1, b: { c: 2 } });
    await K.kvHSet('v:h', { a: 3 });
    await K.kvHDel('v:h', 'b');
    assert.deepEqual(await K.kvHGetAll('v:h'), { a: 3 });
    assert.equal(await K.kvDel('v:big'), true);
    assert.equal(await K.kvGet('v:big'), null);
  }));

test('vercel: concurrent writes in one instance do not lose each other', () =>
  onVercel(async () => {
    await Promise.all(Array.from({ length: 25 }, (_, i) => K.kvHSet('v:c', { [`f${i}`]: i })));
    assert.equal(Object.keys(await K.kvHGetAll('v:c')).length, 25);
    const counts = await Promise.all(Array.from({ length: 10 }, () => K.kvIncr('v:cc')));
    assert.equal(Math.max(...counts), 10);
  }));

test('vercel: one read that comes back empty does not wipe a hash on the next write', () =>
  onVercel(async (cache) => {
    await K.kvHSet('v:w', { keep: 1 });
    const get = cache.get;
    let misses = 1;
    cache.get = async (k) => (misses-- > 0 ? null : get(k));
    await K.kvHSet('v:w', { add: 2 });
    assert.deepEqual(await K.kvHGetAll('v:w'), { keep: 1, add: 2 });
  }));

test('vercel: a broken cache falls back to memory and never throws; local counters skip it', async () => {
  const broken = { get: async () => { throw new Error('down'); }, set: async () => { throw new Error('down'); }, delete: async () => { throw new Error('down'); } };
  await onVercel(async () => {
    assert.equal(await K.kvSet('v:m', 5), true);
    assert.equal(await K.kvIncr('v:mm'), 1);
    await K.kvHSet('v:mh', { a: 1 });
  }, broken);
  await onVercel(async (cache) => {
    await K.kvIncr('v:local', { local: true });
    await K.kvPush('v:locall', 1, { local: true });
    assert.equal(cache.map.size, 0);
    assert.deepEqual(await K.kvRange('v:locall', 0, -1, { local: true }), [1]);
  });
});

test('rest: hash commands', async () => {
  const calls = [];
  const real = globalThis.fetch;
  process.env.KV_REST_API_URL = 'https://kv.example.com';
  process.env.KV_REST_API_TOKEN = 't';
  globalThis.fetch = async (_u, init) => {
    const cmds = JSON.parse(init.body);
    calls.push(...cmds);
    return new Response(JSON.stringify(cmds.map((c) => ({ result: c[0] === 'HGETALL' ? ['a', '1', 'b', '{"c":2}'] : 1 }))));
  };
  try {
    assert.deepEqual(await K.kvHGetAll('h'), { a: 1, b: { c: 2 } });
    await K.kvHSet('h', { a: 1, b: { c: 2 } });
    await K.kvHDel('h', ['a']);
    assert.deepEqual(calls, [['HGETALL', 'h'], ['HSET', 'h', 'a', '1', 'b', '{"c":2}'], ['HDEL', 'h', 'a']]);
  } finally {
    globalThis.fetch = real;
    delete process.env.KV_REST_API_URL;
    delete process.env.KV_REST_API_TOKEN;
  }
});
