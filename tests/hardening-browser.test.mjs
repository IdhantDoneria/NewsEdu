/**
 * The reader's side: whatever is in storage or comes back from the network, the
 * pages must get something they can render, and the service worker must never be
 * the reason a page does not open.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

import * as saved from '../lib/personal/saved.mjs';
import { getJson } from '../lib/client/http.js';

const NOW = Date.UTC(2026, 11, 27, 12);
const JUNK = [null, undefined, 5, 'x', true, [], {}, [null], [[]], [5, 'x', {}], { a: null }, { v: 1 }, NaN];

/* ------------------------------- saved shapes ------------------------------ */

test('profile: every field survives being replaced by junk, and good fields are kept', () => {
  const good = {
    v: 1,
    vecV: 1,
    interests: ['energy'],
    topicFollows: ['trade'],
    follows: { c1: { clusterId: 'c1', title: 'T', edition: 'finance', followedAt: 5, snapshot: { articleIds: ['a'], lastSeenAt: 6 } } },
    vec: { energy: { v: 0.5, t: 7 } },
    shown: [{ id: 'c1', at: 8 }],
    history: [{ clusterId: 'c1', title: 'T', edition: 'finance', kind: 'read', at: 9 }],
    recall: { attempts: [{ at: 1, question: 'q', concept: 'c', verdict: 'correct', clusterId: 'c1' }], askedQuestions: ['q'], concepts: { c: { attempts: 1, correct: 1, lastAt: 1 } }, lastSessionAt: 1 },
  };
  assert.deepEqual(saved.cleanProfile(good, NOW), good);
  const shape = (p) => JSON.stringify(Object.fromEntries(Object.entries(p).map(([k, v]) => [k, Array.isArray(v) ? 'list' : typeof v])));
  const want = shape(saved.emptyProfile());
  for (const field of Object.keys(good)) {
    for (const junk of JUNK) assert.equal(shape(saved.cleanProfile({ ...good, [field]: junk }, NOW)), want, `${field} = ${JSON.stringify(junk)}`);
  }
  for (const junk of JUNK) assert.equal(shape(saved.cleanProfile(junk, NOW)), want);
});

test('profile: hostile keys, script-like ids and future dates', () => {
  const p = saved.cleanProfile(JSON.parse('{"v":1,"follows":{"__proto__":{"title":"x"},"../../x":{"title":"x"},"ok1":{"title":{"a":1},"followedAt":99999999999999}},"vec":{"__proto__":{"v":1,"t":1}},"recall":{"concepts":{"__proto__":{"attempts":1}}}}'), NOW);
  assert.deepEqual(Object.keys(p.follows).filter((k) => k !== '__proto__'), ['ok1']);
  assert.equal(p.follows.ok1.title, 'Followed story');
  assert.equal(p.follows.ok1.followedAt, NOW);
  assert.equal({}.v, undefined);
  assert.equal({}.attempts, undefined);
});

test('chat: junk messages are dropped, links must be http(s), ids must be ids', () => {
  for (const junk of JUNK) {
    assert.deepEqual(saved.cleanMessages(junk).filter((m) => !m.text), []);
    assert.equal(saved.cleanMessage(junk), null);
  }
  const m = saved.cleanMessage({
    role: 'assistant',
    text: 'Oil rose [1].',
    citations: [null, 5, { n: 1, source: { a: 1 }, title: [], link: 'javascript:alert(1)', clusterId: '../x', storyUrl: '//evil.example' }],
    analysis: { assets: [null, { name: 'Oil', direction: {}, why: 5 }], watch: 'x', risks: [{}] },
    marketData: [null, { name: 'Brent', price: 'x' }, { name: 'Gold', price: 5, changePercent: 'x' }],
    offerWebSearch: 5,
    learned: { added: 'x' },
  });
  assert.deepEqual([m.citations[0].link, m.citations[0].clusterId, m.citations[0].storyUrl, m.citations[0].source], [null, null, null, 'Source']);
  assert.deepEqual([m.analysis.assets[0].direction, m.analysis.watch, m.analysis.risks], ['mixed', [], []]);
  assert.deepEqual(m.marketData.map((q) => [q.name, q.changePercent]), [['Gold', null]]);
  assert.equal(m.offerWebSearch, null);
  assert.equal(saved.cleanMessages(Array(500).fill({ role: 'user', text: 'x' })).length, 40);
});

test('briefing, searches, watchlist, ratings: junk in, renderable out', () => {
  for (const junk of JUNK) {
    assert.equal(saved.cleanBriefing(junk), null);
    assert.ok(Array.isArray(saved.cleanSearches(junk)));
    assert.deepEqual(Object.keys(saved.cleanWatchlist(junk)), ['terms', 'only']);
    assert.equal(typeof saved.cleanRatings(junk), 'object');
  }
  const b = saved.cleanBriefing({ essential: [{}, null, { clusterId: 'c1', title: { a: 1 }, sources: 'x', topChange: 5 }], developing: 'x', watch: [5] });
  assert.deepEqual([b.essential.length, b.essential[0].title, b.essential[0].sources, b.developing, b.watch], [1, 'Untitled story', [], [], []]);
  for (const bad of ['javascript:alert(1)', 'data:text/html,x', '//x.example', 'https:', {}, null, `https://x.example/${'a'.repeat(3000)}`]) assert.equal(saved.outsideLink(bad), null);
  assert.equal(saved.outsideLink('https://x.example/a'), 'https://x.example/a');
});

/* ------------------------------ asking the API ----------------------------- */

const withFetch = async (impl, fn) => {
  const real = globalThis.fetch;
  globalThis.fetch = impl;
  try {
    return await fn();
  } finally {
    globalThis.fetch = real;
  }
};

test('API errors read as sentences, never as stack traces or parser messages', async () => {
  const cases = {
    'Wi-Fi sign-in page': async () => new Response('<html>Sign in</html>', { headers: { 'content-type': 'text/html' } }),
    'null body': async () => Response.json(null),
    'HTML 500': async () => new Response('<h1>500</h1>', { status: 500 }),
    'rate limit': async () => Response.json({ error: 'rate-limited' }, { status: 429 }),
    'no network': async () => { throw new TypeError('Failed to fetch'); },
  };
  for (const [name, impl] of Object.entries(cases)) {
    const err = await withFetch(impl, () => getJson('/api/x').then(() => null, (e) => e));
    assert.ok(err, `${name} must fail`);
    assert.match(err.message, /^[A-Z][^<>{}]+\.$/, `${name}: ${err.message}`);
    assert.doesNotMatch(err.message, /fetch|token|JSON|undefined|\b\d{3}\b/i, `${name}: ${err.message}`);
  }
  const own = await withFetch(async () => Response.json({ error: 'x', message: 'Chat is paused.' }, { status: 429 }), () => getJson('/api/x').catch((e) => e));
  assert.deepEqual([own.message, own.status], ['Chat is paused.', 429]);
});

test('a request the page cancelled is an abort, a request that hangs is a time-out', async () => {
  const hang = (_url, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  await withFetch(hang, async () => {
    const c = new AbortController();
    const cancelled = getJson('/api/x', { signal: c.signal }).catch((e) => e);
    c.abort();
    assert.equal((await cancelled).name, 'AbortError');
    const slow = await getJson('/api/x', { timeout: 30 }).catch((e) => e);
    assert.notEqual(slow.name, 'AbortError');
    assert.match(slow.message, /[a-z]\.$/);
  });
});

/* ------------------------------ service worker ----------------------------- */

const SW = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');

/** Run the real worker file against a fake browser. `slow` makes its give-up timers fire at once. */
function worker({ fetch, broken = false } = {}) {
  const stores = new Map();
  const timers = [];
  const strip = (r, o) => (o?.ignoreSearch ? String(r.url || r).split('?')[0] : String(r.url || r));
  const cacheOf = (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const m = stores.get(name);
    return {
      match: async (r, o) => [...m].find(([k]) => strip(k, o) === strip(r, o))?.[1].clone(),
      put: async (r, res) => void m.set(String(r.url || r), res),
      add: async (r) => void m.set(String(r.url || r), new Response('OFFLINE PAGE')),
      keys: async () => [...m.keys()],
      delete: async (k) => m.delete(String(k.url || k)),
    };
  };
  const handlers = {};
  const origin = 'https://news.example';
  const ctx = {
    self: { addEventListener: (t, fn) => (handlers[t] = fn), location: { origin }, skipWaiting() {}, clients: { claim: async () => {} }, registration: {} },
    caches: {
      open: async (n) => { if (broken) throw new DOMException('denied', 'SecurityError'); return cacheOf(n); },
      keys: async () => [...stores.keys()],
      delete: async (n) => stores.delete(n),
    },
    fetch: (r) => fetch(r),
    Request: class { constructor(url) { this.url = url; } },
    Response, URL, console,
    setTimeout: (fn, ms) => (timers.push([fn, ms]), timers.length),
    clearTimeout() {},
  };
  vm.runInNewContext(SW, ctx);
  const background = [];
  const go = (path, { mode = 'cors', method = 'GET' } = {}) => {
    let answer = null;
    handlers.fetch({ request: { url: path.startsWith('http') ? path : origin + path, method, mode }, respondWith: (p) => (answer = p), waitUntil: (p) => background.push(p) });
    return answer;
  };
  return { go, stores, handlers, settle: () => Promise.all(background), giveUp: () => timers.splice(0).forEach(([fn]) => fn()), timers };
}
const tick = () => new Promise((r) => setImmediate(r));
const page = { mode: 'navigate' };

test('service worker: a slow page with no saved copy is waited for, never cut off', async () => {
  let finish;
  const w = worker({ fetch: () => new Promise((r) => (finish = r)) });
  const answer = w.go('/briefing', page);
  await tick();
  w.giveUp();
  await tick();
  finish(new Response('LIVE'));
  assert.equal(await (await answer).text(), 'LIVE');
});

test('service worker: a slow or failing network gives way to the saved copy', async () => {
  let mode = 'ok';
  const w = worker({ fetch: async () => { if (mode === 'hang') return new Promise(() => {}); if (mode === 'down') throw new TypeError('offline'); return new Response(mode, { status: mode === '502' ? 502 : 200 }); } });
  assert.equal(await (await w.go('/briefing', page)).text(), 'ok');
  await w.settle();
  mode = '502';
  assert.equal(await (await w.go('/briefing', page)).text(), 'ok');
  mode = 'down';
  assert.equal(await (await w.go('/briefing?from=alert', page)).text(), 'ok', 'the same page under another query');
  mode = 'hang';
  const answer = w.go('/briefing', page);
  await tick();
  w.giveUp();
  assert.equal(await (await answer).text(), 'ok');
});

test('service worker: offline and never seen shows the offline page', async () => {
  const w = worker({ fetch: async () => { throw new TypeError('offline'); } });
  await new Promise((done) => w.handlers.install({ waitUntil: (p) => p.then(done) }));
  assert.equal(await (await w.go('/trends', page)).text(), 'OFFLINE PAGE');
});

test('service worker: a page reached by tapping inside the app is kept for offline, once a day', async () => {
  let online = true;
  const asked = [];
  const w = worker({ fetch: async (r) => { if (!online) throw new TypeError('offline'); asked.push(r.url); return new Response('STORY', { headers: { date: new Date().toUTCString() } }); } });
  const report = (url) => new Promise((done) => w.handlers.message({ data: { type: 'meridian:page', url }, waitUntil: (p) => p.then(done, done) }));
  await report('/story/c1?edition=finance');
  await report('/story/c1');
  assert.deepEqual(asked, ['https://news.example/story/c1?edition=finance']);
  await report('https://evil.example/x');
  await report('http://[');
  await report(undefined);
  assert.ok(asked.every((u) => u.startsWith('https://news.example/')));
  for (const data of [null, 'x', { type: 'other' }]) w.handlers.message({ data, waitUntil: () => assert.fail('ignored') });
  online = false;
  await report('/briefing');
  assert.equal(await (await w.go('/story/c1?edition=finance', page)).text(), 'STORY');

  const day = 25 * 3600 * 1000;
  const old = worker({ fetch: async (r) => { asked.push(r.url); return new Response('NEW', { headers: { date: new Date(Date.now() - day).toUTCString() } }); } });
  asked.length = 0;
  for (let i = 0; i < 2; i++) await new Promise((done) => old.handlers.message({ data: { type: 'meridian:page', url: '/search' }, waitUntil: (p) => p.then(done) }));
  assert.equal(asked.length, 2, 'an old copy is replaced');
});

test('service worker: blocked or full storage changes nothing for the reader', async () => {
  const w = worker({ broken: true, fetch: async () => new Response('LIVE') });
  for (const [path, opts] of [['/', page], ['/api/news?edition=finance'], ['/_next/static/a.js']]) assert.equal(await (await w.go(path, opts)).text(), 'LIVE');
  await w.settle();
});

test('service worker: an AI analysis is never given up on, and only our own reads are touched', async () => {
  const w = worker({ fetch: async () => new Response('A') });
  await w.go('/api/intel/c1');
  await w.settle();
  await w.go('/api/intel/c1');
  assert.equal(w.timers.length, 0);
  await w.go('/api/intel/c1?fast=1');
  await w.settle();
  for (const [path, opts] of [['/api/alerts'], ['/api/intel/metrics'], ['/api/chat', { method: 'POST' }], ['https://other.example/x'], ['/api/markets?market=India']]) assert.equal(w.go(path, opts), null, path);
});

test('service worker: error pages are not saved', async () => {
  const w = worker({ fetch: async () => new Response('broken', { status: 500 }) });
  await w.go('/', page);
  await w.settle();
  assert.equal([...w.stores.values()].reduce((n, m) => n + m.size, 0), 0);
});
