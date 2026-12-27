/**
 * Outages: when the wire, a source or a model fails, readers keep what they had
 * and are never told something untrue.
 */
import test, { beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';

import { _resetIngest, findClusterById, getEditionBrief, isDegraded, isGone } from '../lib/ingest.js';
import { fetchPool } from '../lib/ingestion/build.mjs';
import { framingNarrative } from '../lib/intelligence/compare.mjs';
import { resetLlmState, setTestModels } from '../lib/intelligence/llm.mjs';
import { fetchAssetQuote, fetchIndexSnapshot } from '../lib/quotes.js';
import { fetchMarketHeadlines, marketKeyOf } from '../lib/markets.mjs';

const MIN = 60_000;
const real = { fetch: globalThis.fetch, error: console.error };
const START = Date.UTC(2026, 11, 27, 12);
let wire; // 'up' | 'down' | 'partial'
let requests;

const HEADLINES = [
  'Russia launches missile strike on Kyiv power grid',
  'European Union approves new sanctions package on Moscow',
  'Taiwan reports Chinese warships near the strait',
  'Iran nuclear talks collapse after weapons dispute',
  'NATO allies agree defence spending increase at summit',
];
const rss = () =>
  `<rss><channel>${HEADLINES.map((t, i) => `<item><title>${t}</title><link>https://news.example/${i}</link><pubDate>${new Date(Date.now() - (i + 1) * 20 * MIN).toUTCString()}</pubDate><description>${`${t}, officials said on Sunday. `.repeat(6)}</description></item>`).join('')}</channel></rss>`;

beforeEach(() => {
  mock.timers.enable({ apis: ['Date'], now: START });
  _resetIngest();
  resetLlmState();
  wire = 'up';
  requests = 0;
  console.error = () => {};
  globalThis.fetch = async () => {
    requests++;
    if (wire === 'down') throw new TypeError('fetch failed');
    return new Response(rss(), { headers: { 'content-type': 'application/xml' } });
  };
});
afterEach(() => {
  mock.timers.reset();
  setTestModels(null);
  globalThis.fetch = real.fetch;
  console.error = real.error;
});
const later = (ms) => mock.timers.setTime(Date.now() + ms);

/* --------------------------------- editions -------------------------------- */

test('the wire goes down: the last good edition stays, marked stale, for a day', async () => {
  const good = await getEditionBrief('geopolitics');
  assert.ok(good.articles.length >= 3 && !good.stale);

  wire = 'down';
  later(40 * MIN);
  const during = await getEditionBrief('geopolitics');
  assert.equal(during.stale, true);
  assert.deepEqual(during.articles.map((a) => a.id), good.articles.map((a) => a.id));

  const before = requests;
  for (let i = 0; i < 10; i++) await getEditionBrief('geopolitics');
  assert.equal(requests, before, 'readers must not each retry a dead wire');

  later(25 * 60 * MIN);
  assert.equal((await getEditionBrief('geopolitics')).articles.length, 0, 'day-old news is not passed off as news');
});

test('the wire comes back: the next edition is fresh', async () => {
  wire = 'down';
  assert.equal((await getEditionBrief('geopolitics')).articles.length, 0);
  wire = 'up';
  later(MIN);
  const back = await getEditionBrief('geopolitics');
  assert.ok(back.articles.length >= 3 && !back.stale);
});

test('pressing Refresh repeatedly does not rebuild repeatedly', async () => {
  await getEditionBrief('geopolitics');
  const before = requests;
  await Promise.all(Array.from({ length: 20 }, () => getEditionBrief('geopolitics', { force: true })));
  assert.equal(requests, before);
});

test('a build missing most sources does not replace a full one, unless the full one is old', () => {
  const brief = (n, ok, generatedAt = START) => ({ generatedAt, articles: Array(n).fill({}), feeds: Array.from({ length: 50 }, (_, i) => ({ ok: i < ok })) });
  assert.equal(isDegraded(brief(0, 0), null, START), true);
  assert.equal(isDegraded(brief(5, 5), brief(60, 48), START), true);
  assert.equal(isDegraded(brief(55, 40), brief(60, 48), START), false);
  assert.equal(isDegraded(brief(5, 5), brief(60, 48, START - 4 * 60 * MIN), START), false);
  assert.equal(isDegraded(brief(5, 5), null, START), false);
});

test('a story is "gone" only when every edition is loaded without it', async () => {
  wire = 'down';
  assert.equal(await findClusterById('cdeadbeef0'), null);
  assert.equal(isGone('cdeadbeef0'), false, 'nothing is loaded, so nobody can say');
  assert.equal(isGone('../etc'), true, 'not a story link at all');
  wire = 'up';
  later(MIN);
  assert.equal(await findClusterById('cdeadbeef0'), null);
  assert.equal(isGone('cdeadbeef0'), true);
  const [cluster] = (await getEditionBrief('geopolitics')).clusters;
  assert.equal((await findClusterById(cluster.id)).id, cluster.id);
  for (const bad of [null, {}, '', '__proto__/x', 'x'.repeat(65)]) assert.equal(await findClusterById(bad), null);
});

/* ----------------------------------- pool ---------------------------------- */

const outlets = (n) => Array.from({ length: n }, (_, i) => ({ name: `S${i}`, url: `https://s${i}.example` }));
const pool = (dead, opts) => {
  const t0 = performance.now();
  const fetchSource = async (s) => (Number(s.name.slice(1)) < dead ? new Promise(() => {}) : [{ title: s.name }]);
  return fetchPool('geopolitics', { sources: outlets(10), fetchSource, quickMs: 40, deadlineMs: 400, ...opts }).then((r) => ({ ...r, ms: performance.now() - t0 }));
};

test('a waiting reader is not held up by one hanging source; a background build gives it time', async () => {
  const quick = await pool(1, { quick: true });
  assert.ok(quick.ms < 250, `${quick.ms}`);
  assert.equal(quick.pool.length, 9);
  assert.deepEqual(quick.feeds.filter((f) => !f.ok).map((f) => f.reason), ['timed out']);
  const patient = await pool(1, { quick: false });
  assert.ok(patient.ms >= 380, `${patient.ms}`);
});

test('with too few answers a waiting reader waits for more, up to the deadline', async () => {
  const r = await pool(4, { quick: true });
  assert.ok(r.ms >= 380 && r.ms < 1500, `${r.ms}`);
  assert.equal(r.pool.length, 6);
  const healthy = await pool(0, { quick: true });
  assert.ok(healthy.ms < 200, 'nobody waits when everything answered');
});

/* ---------------------------------- models --------------------------------- */

const story = (id) => ({
  id,
  title: 'Oil rises',
  sources: ['A', 'B'],
  articleIds: ['1', '2'],
  articles: [{ id: '1', title: 'Oil rises', summary: 'x', sourceName: 'A' }, { id: '2', title: 'Oil jumps', summary: 'y', sourceName: 'B' }],
});

test('ten readers opening one story cost one model call; a failure is not repeated for a while', async () => {
  let calls = 0;
  let good = true;
  setTestModels([{ provider: 'gemini', model: 'm', call: async () => (calls++, await new Promise((r) => setTimeout(r, 20)), good ? { agreement: 'Prices rose.', differences: [] } : { agreement: 5, differences: 'x' }) }]);
  const all = await Promise.all(Array.from({ length: 10 }, () => framingNarrative(story('cshared1'))));
  assert.equal(calls, 1);
  assert.ok(all.every((n) => n.agreement === 'Prices rose.'));

  good = false;
  calls = 0;
  for (let i = 0; i < 5; i++) assert.equal(await framingNarrative(story('cshared2')), null);
  assert.equal(calls, 1);
  later(4 * MIN);
  await framingNarrative(story('cshared2'));
  assert.equal(calls, 2);
});

/* --------------------------------- markets --------------------------------- */

test('quotes: malformed numbers, dates and currencies never reach the page', async () => {
  const reply = (meta, close) => void (globalThis.fetch = async () => Response.json({ chart: { result: [{ meta, indicators: { quote: [{ close }] } }] } }));
  reply({ regularMarketPrice: 'NaN' });
  assert.equal(await fetchIndexSnapshot('India'), null);
  assert.equal(await fetchAssetQuote('CL=F', 'Oil'), null);
  reply({ regularMarketPrice: 80, regularMarketTime: 1e15, currency: '<b>' }, [null, 'x', 70, 80]);
  const q = await fetchAssetQuote('CL=F', 'Oil');
  assert.equal(q.price, 80);
  assert.ok(Number.isFinite(q.changePercent) && q.asOf === Date.now() && q.currency === null);
  reply(null);
  assert.equal(await fetchIndexSnapshot('India'), null);
  globalThis.fetch = async () => new Response('<html>blocked</html>');
  assert.equal(await fetchIndexSnapshot('India'), null);
});

test('markets: names from the URL that exist on every object are not markets', async () => {
  for (const bad of ['constructor', '__proto__', 'toString', '', null, {}, undefined]) {
    assert.equal(marketKeyOf(bad), 'US');
    assert.equal(await fetchIndexSnapshot(bad), null);
    await assert.rejects(fetchMarketHeadlines(bad), /Unknown market/);
  }
  assert.equal(marketKeyOf('India'), 'India');
});
