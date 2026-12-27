/**
 * A story outlives its place in the ranking: shared links, followed stories,
 * alerts and the quiz keep working for the 72 hours the site promises, and
 * moving between pages does not lose the reader's place.
 */
import test, { beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';

import { _resetIngest, findClusterById, getEditionBrief, isGone } from '../lib/ingest.js';
import { dropStories, fileDropped, findDropped, _resetDropped } from '../lib/dropped.mjs';
import { buildFallbackIntel } from '../lib/intelligence/extract.mjs';
import { compareSources } from '../lib/intelligence/compare.mjs';
import { detectChanges } from '../lib/intelligence/changes.mjs';
import { clusterVersion } from '../lib/intelligence/cluster.mjs';
import { resetKvHealth, setTestRuntimeCache } from '../lib/store/kv.mjs';
import { trackBackground } from './helpers/background.mjs';

const MIN = 60_000;
const HOUR = 60 * MIN;
const START = Date.UTC(2026, 11, 27, 12);
const real = { fetch: globalThis.fetch, error: console.error };
const PLACES = ['Peru', 'Kenya', 'Nepal', 'Chile', 'Ghana', 'Serbia', 'Bolivia', 'Mongolia', 'Tunisia', 'Cambodia', 'Uganda', 'Norway', 'Ecuador', 'Jordan', 'Laos', 'Latvia', 'Mali', 'Oman', 'Panama', 'Qatar', 'Rwanda', 'Senegal', 'Togo', 'Uruguay'];
const EVENTS = ['declares state of emergency after deadly floods', 'signs defence pact as troops mass on border'];

let wire; // [{ title, link, at }]
let store; // the pretend Runtime Cache
let background;
const story = (place, event) => ({ title: `${PLACES[place]} ${EVENTS[event]}`, link: `https://news.example/${place}-${event}`, at: Date.now() - 20 * MIN });
const page = (event) => PLACES.map((_, i) => story(i, event));

beforeEach(() => {
  mock.timers.enable({ apis: ['Date'], now: START });
  store = { map: new Map(), reads: 0, async get(k) { this.reads++; return structuredClone(this.map.get(k)) ?? null; }, async set(k, v) { this.map.set(k, structuredClone(v)); }, async delete(k) { this.map.delete(k); } };
  setTestRuntimeCache(store);
  background = trackBackground();
  resetKvHealth();
  _resetIngest();
  console.error = () => {};
  wire = page(0);
  globalThis.fetch = async () =>
    new Response(`<rss><channel>${wire.map((s) => `<item><title>${s.title}</title><link>${s.link}</link><pubDate>${new Date(s.at).toUTCString()}</pubDate><description>${`${s.title}, officials said. `.repeat(6)}</description></item>`).join('')}</channel></rss>`, { headers: { 'content-type': 'application/xml' } });
});
afterEach(async () => {
  await background.done(); // or it would write into the next test's store
  background.stop();
  mock.timers.reset();
  setTestRuntimeCache(null);
  globalThis.fetch = real.fetch;
  console.error = real.error;
});
const later = (ms) => mock.timers.setTime(Date.now() + ms);
const build = async () => {
  const brief = await getEditionBrief('geopolitics', { fresh: true });
  await background.done(); // the store is written behind the reply
  return brief;
};

test('a story that drops out of the ranking can still be opened, by its id and by earlier ones', async () => {
  const before = await build();
  assert.ok(before.clusters.length >= 20, `${before.clusters.length} separate stories`);
  later(10 * MIN);
  wire = page(1);
  const after = await build();
  const listed = new Set(after.clusters.map((c) => c.id));
  const gone = before.clusters.filter((c) => !listed.has(c.id));
  assert.ok(gone.length >= 20);
  for (const c of gone) {
    const found = await findClusterById(c.id, 'finance');
    assert.equal(found?.title, c.title);
    assert.equal(clusterVersion(found), clusterVersion(c), 'the same story, so its analysis still fits');
    // Everything a story page is made of works on what was kept.
    assert.deepEqual(buildFallbackIntel(found), buildFallbackIntel(c));
    assert.deepEqual(compareSources(found), compareSources(c));
    assert.deepEqual(detectChanges(found, { clusterId: c.id, articleIds: c.articleIds, lastSeenAt: Date.now() }).changes, []);
    for (const a of found.articles) assert.ok(a.title && a.link && a.sourceName && a.publishedAt);
  }
  assert.ok(!after.articles.some((a) => gone.some((c) => c.id === a.clusterId)), 'and it is listed nowhere');
});

test('another server, hours and many stories later, still opens it; after 72 hours nobody does', async () => {
  const first = await build();
  const old = first.clusters[0];
  for (let i = 1; i <= 4; i++) {
    later(2 * HOUR);
    wire = PLACES.map((p, n) => ({ title: `${p} ${EVENTS[i % 2]} in week ${i * 11}`, link: `https://news.example/${n}-round-${i}`, at: Date.now() - 5 * MIN }));
    const now = await build();
    assert.ok(now.dropped.length <= 60, `${now.dropped.length} stories carried along`);
  }
  _resetIngest(); // a cold start: only the store is left
  assert.equal((await findClusterById(old.id))?.title, old.title);
  later(66 * HOUR);
  wire = page(1);
  _resetIngest();
  assert.equal(await findClusterById(old.id), null);
  assert.equal(isGone(old.id), true);
});

test('a story that comes back is the same story again', async () => {
  const before = await build();
  const old = before.clusters.find((c) => c.title.startsWith('Peru'));
  later(10 * MIN);
  wire = page(1);
  await build();
  later(10 * MIN);
  // Back with a second article that is older, so the id it would get by itself is another one.
  wire = [...page(1).slice(5), { ...story(0, 0), at: Date.now() - 40 * MIN }, { title: `${PLACES[0]} ${EVENTS[0]}, toll rises`, link: 'https://other.example/peru', at: Date.now() - 3 * HOUR }];
  const back = await build();
  assert.ok(back.clusters.some((c) => c.id === old.id && c.title.startsWith('Peru')));
  assert.equal((await findClusterById(old.id)).articles.length, 2, 'the listed story, not the old copy');
});

test('asking for unknown stories over and over costs a handful of reads', async () => {
  await build();
  await findClusterById('cunknown0');
  store.reads = 0;
  await Promise.all(Array.from({ length: 300 }, (_, i) => findClusterById(`cunknown${i}`)));
  assert.ok(store.reads <= 2, `${store.reads} reads`);
});

test('dropped stories: a store that is down loses nothing that is at hand, and junk in it is ignored', async () => {
  const cluster = (i) => ({ id: `c${i}`, title: `T${i}`, articleIds: [`a${i}`], articles: [{ id: `a${i}`, title: `T${i}` }], latestAt: START - HOUR });
  const edition = (from, n) => ({ clusters: Array.from({ length: n }, (_, i) => cluster(from + i)) });
  const dropped = dropStories(edition(0, 50), edition(100, 5));
  assert.equal(dropped.length, 50, 'what is not filed yet is not let go of');
  await fileDropped('geopolitics', dropped);
  assert.ok(dropped.every((c) => c.filed));
  assert.equal(dropStories({ clusters: [], dropped }, edition(100, 5)).length, 32);
  assert.deepEqual(dropStories(null, edition(0, 5)), []);
  assert.deepEqual(dropStories({ clusters: [{ ...cluster(1), latestAt: undefined }, { ...cluster(2), latestAt: START - 80 * HOUR }] }, edition(9, 1)), []);

  _resetDropped();
  store.get = async () => { throw new Error('down'); };
  assert.equal((await findDropped('geopolitics', dropped, 'c7')).title, 'T7');
  assert.equal(await findDropped('geopolitics', undefined, 'c7'), null);
  _resetDropped();
  resetKvHealth();
  store.get = async () => ({ v: [null, 5, [null, { id: 5 }, { id: 'c7' }, { id: 'c7', articles: [] }], { id: 'c8', articles: [{}] }], exp: 0 });
  assert.equal(await findDropped('geopolitics', [], 'c7'), null);
});

test('what a tab remembers: nothing on the server, newest kept, choices only from their list', async () => {
  const visit = await import('../lib/client/visit.js');
  visit.remember('edition', 'finance');
  assert.equal(visit.remembered('edition'), undefined, 'the server is shared by all readers');
  const saved = new Map();
  globalThis.window = { sessionStorage: { getItem: (k) => saved.get(k) ?? null, setItem: (k, v) => void saved.set(k, String(v)) } };
  try {
    visit.rememberChoice('edition', 'finance');
    assert.equal(visit.remembered('edition'), 'finance');
    assert.equal(visit.lastChoice('edition', ['geopolitics', 'finance']), 'finance');
    assert.equal(visit.lastChoice('edition', ['geopolitics']), null);
    saved.set('meridian.market', '__proto__');
    assert.equal(visit.lastChoice('market', ['US', 'India']), null);
    for (let i = 0; i < 200; i++) visit.remember(`story:${i}`, i);
    assert.equal(visit.remembered('story:0'), undefined);
    assert.equal(visit.remembered('story:199'), 199);
    later(HOUR);
    assert.equal(visit.remembered('story:199', 30 * MIN), undefined);
    visit.remember('story:199', undefined);
    assert.equal(visit.remembered('story:199'), undefined);
    visit.forget();
    assert.equal(visit.remembered('edition'), undefined, 'a page that crashed starts clean');
    globalThis.window = { get sessionStorage() { throw new Error('blocked'); } };
    visit.rememberChoice('edition', 'finance');
    assert.equal(visit.remembered('edition'), 'finance');
    assert.equal(visit.lastChoice('market', ['US']), null);
  } finally {
    delete globalThis.window;
  }
});
