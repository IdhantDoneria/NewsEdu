import test from 'node:test';
import assert from 'node:assert/strict';
import { detectMarketAlerts, moveOf, marketScore, isFreshSession, MARKET_THRESHOLDS, MAX_MARKET_ALERTS_PER_DAY } from '../lib/alerts/market.mjs';
import { buildAlertFeed, quotesWithBudget, tierCounts, FEED } from '../lib/alerts/feed.mjs';
import { tierFor } from '../lib/alerts/match.mjs';
import { ASSETS } from '../lib/intelligence/impact.mjs';

const MIN = 60_000;
const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 25, 15, 0); // a Thursday

const asset = (key) => ASSETS.find((a) => a.key === key);
const quote = (over = {}) => ({ price: 91.4, change: 5.3, changePercent: 6.2, change5dPercent: 9.8, asOf: NOW - 2 * MIN, currency: 'USD', ...over });
const pair = (key, over) => [asset(key), quote(over)];

/* ----------------------------------- market alerts ----------------------------------- */

test('market thresholds cover the design doc and nothing else', () => {
  assert.deepEqual(Object.keys(MARKET_THRESHOLDS).sort(), ['brent', 'btc', 'gold', 'ndx', 'spx', 'us10y', 'usdinr', 'vix', 'wti']);
  for (const key of Object.keys(MARKET_THRESHOLDS)) assert.ok(asset(key), `${key} is a priced asset`);
  assert.equal(MARKET_THRESHOLDS.brent.pct, 5);
  assert.equal(MARKET_THRESHOLDS.wti.pct, 5);
  assert.equal(MARKET_THRESHOLDS.gold.pct, 3);
  assert.equal(MARKET_THRESHOLDS.spx.pct, 2.5);
  assert.equal(MARKET_THRESHOLDS.ndx.pct, 3);
  assert.equal(MARKET_THRESHOLDS.vix.pct, 25);
  assert.equal(MARKET_THRESHOLDS.usdinr.pct, 1);
  assert.equal(MARKET_THRESHOLDS.us10y.bp, 12);
  assert.equal(MARKET_THRESHOLDS.btc.pct, 8);
});

test('a Brent move past 5% alerts with the contract shape', () => {
  const [a] = detectMarketAlerts([pair('brent')], { now: NOW });
  assert.equal(a.id, 'mkt:brent:2026-12-25');
  assert.equal(a.kind, 'market');
  assert.equal(a.title, 'Brent crude jumps 6.2% to 91.40');
  assert.equal(a.tier, tierFor(a.score));
  assert.equal(a.tier, 'notable');
  assert.equal(a.edition, 'finance');
  assert.equal(a.clusterId, null);
  assert.equal(a.outlets, 0);
  assert.deepEqual(a.sources, ['Yahoo Finance']);
  assert.match(a.why, /Brent crude is up 6\.2% in a single session and \+9\.8% over five sessions/);
  assert.ok(a.why.length <= 160);
  assert.ok(a.topics.includes('energy'));
  assert.equal(a.firstSeenAt, NOW - 2 * MIN);
  const url = new URL(a.url, 'https://x.test');
  assert.equal(url.pathname, '/');
  assert.equal(url.searchParams.get('edition'), 'finance');
  assert.equal(url.searchParams.get('from'), 'alert');
  assert.equal(url.searchParams.get('aid'), a.id);
  assert.equal(url.searchParams.get('ask'), 'What is driving Brent crude’s 6% move and what could it mean?'.replace('’', "'"));
});

test('moves below the threshold do not alert, either direction', () => {
  assert.deepEqual(detectMarketAlerts([pair('brent', { changePercent: 4.9 }), pair('gold', { changePercent: -2.9 }), pair('spx', { changePercent: 2.4 })], { now: NOW }), []);
  const [down] = detectMarketAlerts([pair('gold', { price: 2310, changePercent: -3.4 })], { now: NOW });
  assert.match(down.title, /^Gold falls 3\.4% to 2,310$/);
  assert.match(down.why, /is down 3\.4%/);
});

test('VIX only alerts on a spike, not a collapse', () => {
  assert.equal(detectMarketAlerts([pair('vix', { price: 12, changePercent: -30 })], { now: NOW }).length, 0);
  const [a] = detectMarketAlerts([pair('vix', { price: 24.8, changePercent: 31 })], { now: NOW });
  assert.match(a.title, /^VIX volatility index spikes 31\.0% to 24\.80$/);
});

test('US 10-year yield is judged in basis points, whichever way Yahoo scales it', () => {
  assert.equal(detectMarketAlerts([pair('us10y', { price: 4.5, change: 0.11, changePercent: 2.5 })], { now: NOW }).length, 0);
  const [a] = detectMarketAlerts([pair('us10y', { price: 4.62, change: 0.14, changePercent: 3.1 })], { now: NOW });
  assert.match(a.title, /^US 10-year yield jumps 14 bp to 4\.62%$/);
  const [legacy] = detectMarketAlerts([pair('us10y', { price: 46.2, change: 1.4, changePercent: 3.1 })], { now: NOW });
  assert.match(legacy.title, /14 bp to 4\.62%/);
});

test('tier follows the size of the move relative to its threshold', () => {
  assert.equal(marketScore(1), 56);
  assert.equal(tierFor(marketScore(1)), 'notable');
  assert.equal(tierFor(marketScore(1.5)), 'breaking');
  assert.equal(tierFor(marketScore(2.1)), 'critical');
  assert.ok(marketScore(50) <= 96);
  assert.equal(detectMarketAlerts([pair('brent', { changePercent: 7.6 })], { now: NOW })[0].tier, 'breaking');
  assert.equal(detectMarketAlerts([pair('brent', { changePercent: 11 })], { now: NOW })[0].tier, 'critical');
  assert.match(detectMarketAlerts([pair('brent', { changePercent: -11 })], { now: NOW })[0].title, /plunges 11\.0%/);
});

test('only the current or last session counts: stale quotes never alert', () => {
  assert.equal(isFreshSession(NOW - 3 * HOUR, NOW), true);
  assert.equal(isFreshSession(NOW - 30 * HOUR, NOW), true);
  assert.equal(isFreshSession(NOW - 50 * HOUR, NOW), false); // Tuesday's move on Thursday
  assert.equal(isFreshSession(undefined, NOW), false);
  assert.equal(isFreshSession(NOW + HOUR, NOW), false);
  assert.equal(detectMarketAlerts([pair('brent', { asOf: NOW - 3 * 24 * HOUR })], { now: NOW }).length, 0);
  // Friday's close seen on Saturday, Sunday and Monday morning is the last session
  const fri = Date.UTC(2026, 11, 25, 21, 0);
  assert.equal(isFreshSession(Date.UTC(2026, 11, 18, 21, 0), Date.UTC(2026, 11, 19, 12, 0)), true); // Fri close, Sat noon
  assert.equal(isFreshSession(Date.UTC(2026, 11, 18, 21, 0), Date.UTC(2026, 11, 21, 9, 0)), true); // Mon 9:00
  assert.equal(isFreshSession(Date.UTC(2026, 11, 18, 21, 0), Date.UTC(2026, 11, 22, 21, 0)), false); // Tuesday
  assert.ok(fri > 0);
});

test('the id carries the session date so the same move never alerts twice', () => {
  const a = detectMarketAlerts([pair('brent', { asOf: NOW - 2 * HOUR })], { now: NOW })[0];
  const later = detectMarketAlerts([pair('brent', { asOf: NOW - 2 * HOUR })], { now: NOW + 3 * HOUR })[0];
  assert.equal(a.id, later.id);
});

test('at most two market alerts, the largest relative moves first', () => {
  const alerts = detectMarketAlerts(
    [pair('brent', { changePercent: 5.5 }), pair('wti', { changePercent: 9 }), pair('gold', { price: 2400, changePercent: 4.5 }), pair('btc', { price: 61000, changePercent: -9 }), pair('spx', { price: 5000, changePercent: -2.6 })],
    { now: NOW }
  );
  assert.equal(alerts.length, MAX_MARKET_ALERTS_PER_DAY);
  assert.deepEqual(alerts.map((a) => a.id.split(':')[1]), ['wti', 'gold']);
  assert.ok(alerts[0].score >= alerts[1].score);
});

test('market alerts tolerate missing and malformed quotes', () => {
  assert.deepEqual(detectMarketAlerts(null), []);
  assert.deepEqual(detectMarketAlerts([[asset('brent'), null], [null, quote()], [asset('brent'), { price: 'x' }], [{ key: 'unknown' }, quote()], [asset('dxy'), quote({ changePercent: 9 })], 'junk'], { now: NOW }), []);
  assert.equal(moveOf(asset('brent'), quote({ changePercent: NaN })), null);
});

/* --------------------------------------- the feed --------------------------------------- */

let n = 0;
function cl(title, { outlets = 3, ageMin = 40, edition = 'geopolitics', rank = 85, id, topics = [], entities = [] } = {}) {
  n++;
  const cid = id || `f${n.toString(16).padStart(5, '0')}`;
  const names = ['BBC World', 'Reuters', 'Al Jazeera', 'NYT World', 'AP', 'DW'];
  const articles = Array.from({ length: outlets }, (_, i) => ({
    id: `${cid}-${i}`,
    title: i ? `${title} (${names[i]})` : title,
    summary: '',
    sourceName: names[i % names.length],
    publishedAt: NOW - ageMin * MIN + i * 6 * MIN,
    score: rank,
    rankScore: rank,
  }));
  return { id: cid, edition, title, entities, articleIds: articles.map((a) => a.id), articles, sources: [], size: outlets, score: rank, earliestAt: articles[0].publishedAt, latestAt: articles.at(-1).publishedAt, breadth: outlets, syndicated: [], topics };
}

const briefs = (geo, fin) => async (ed) => ({ clusters: ed === 'finance' ? fin : geo });
const deps = (over = {}) => ({
  getBrief: briefs([cl('Gunmen attack hotel, killing 15', { id: 'cgun' }), cl('Parliament debates amendments', { id: 'cdull' })], [cl('Airline files for Chapter 11 bankruptcy protection', { edition: 'finance', id: 'cbk' })]),
  getQuotes: async () => [pair('brent')],
  peekIntel: async () => null,
  pushStatus: async () => ({ available: false }),
  quoteCache: { at: 0, pairs: null },
  ...over,
});

test('the feed merges both editions and live prices, sorted by score', async () => {
  const feed = await buildAlertFeed({ now: NOW, deps: deps() });
  assert.equal(feed.generatedAt, NOW);
  assert.deepEqual(feed.push, { available: false });
  const ids = feed.alerts.map((a) => a.id);
  assert.ok(ids.includes('cgun') && ids.includes('cbk') && ids.includes('mkt:brent:2026-12-25'));
  assert.ok(!ids.includes('cdull'));
  for (let i = 1; i < feed.alerts.length; i++) assert.ok(feed.alerts[i - 1].score >= feed.alerts[i].score);
  assert.deepEqual(feed.alerts.map((a) => a.kind).sort(), ['market', 'story', 'story']);
});

test('the feed attaches push availability and the public key', async () => {
  const feed = await buildAlertFeed({ now: NOW, deps: deps({ pushStatus: async () => ({ available: true, publicKey: 'BKEY' }) }) });
  assert.deepEqual(feed.push, { available: true, publicKey: 'BKEY' });
  const broken = await buildAlertFeed({ now: NOW, deps: deps({ pushStatus: async () => { throw new Error('down'); } }) });
  assert.deepEqual(broken.push, { available: false });
});

test('stored AI intelligence replaces the template `why`, and is only peeked, never generated', async () => {
  const peeked = [];
  const feed = await buildAlertFeed({
    now: NOW,
    deps: deps({
      peekIntel: async (c) => {
        peeked.push(c.id);
        return c.id === 'cgun' ? { whyItMatters: [{ text: 'Attacks on hotels have preceded two earlier crackdowns in the region.' }] } : null;
      },
    }),
  });
  assert.match(feed.alerts.find((a) => a.id === 'cgun').why, /Attacks on hotels/);
  assert.match(feed.alerts.find((a) => a.id === 'cbk').why, /^Confirmed by/);
  assert.ok(peeked.includes('cgun'));
  assert.ok(!peeked.includes('cdull'), 'intel is only looked up for clusters that already alert');
});

test('a failing, slow or empty edition shrinks the feed but never breaks it', async () => {
  const geoOnly = await buildAlertFeed({ now: NOW, deps: deps({ getBrief: async (ed) => { if (ed === 'finance') throw new Error('feed down'); return { clusters: [cl('Gunmen attack hotel, killing 15', { id: 'cg2' })] }; } }) });
  assert.ok(geoOnly.alerts.some((a) => a.id === 'cg2'));
  assert.ok(!geoOnly.alerts.some((a) => a.id === 'cbk'));

  const nothing = await buildAlertFeed({ now: NOW, deps: deps({ getBrief: async () => { throw new Error('all down'); }, getQuotes: async () => { throw new Error('no quotes'); } }) });
  assert.deepEqual(nothing.alerts, []);
  assert.deepEqual(nothing.push, { available: false });

  const nulls = await buildAlertFeed({ now: NOW, deps: deps({ getBrief: async () => null, getQuotes: async () => null }) });
  assert.deepEqual(nulls.alerts, []);
});

test('a quote feed that hangs costs at most its 4 s budget and the stories still come through', async () => {
  const t0 = Date.now();
  const feed = await buildAlertFeed({ now: NOW, deps: deps({ getQuotes: () => new Promise(() => {}) }) });
  assert.ok(Date.now() - t0 < FEED.quoteBudgetMs + 1500);
  assert.ok(feed.alerts.some((a) => a.id === 'cgun'));
  assert.ok(!feed.alerts.some((a) => a.kind === 'market'));
});

test('quotes are cached for two minutes, kept as a fallback when the feed fails', async () => {
  const cache = { at: 0, pairs: null };
  let calls = 0;
  const getQuotes = async () => {
    calls++;
    if (calls === 3) return null;
    return [pair('brent')];
  };
  await quotesWithBudget(getQuotes, NOW, { cache });
  await quotesWithBudget(getQuotes, NOW + MIN, { cache });
  assert.equal(calls, 1, 'second call inside two minutes is served from cache');
  await quotesWithBudget(getQuotes, NOW + 3 * MIN, { cache });
  assert.equal(calls, 2);
  const stale = await quotesWithBudget(getQuotes, NOW + 6 * MIN, { cache });
  assert.equal(calls, 3);
  assert.equal(stale.length, 1, 'the last good set is used when the refresh fails');
  const expired = await quotesWithBudget(getQuotes, NOW + 60 * MIN, { cache: { at: NOW, pairs: [pair('brent')] } });
  assert.equal(expired.length, 1, 'a fresh fetch wins');
  const gone = await quotesWithBudget(async () => null, NOW + 120 * MIN, { cache: { at: NOW, pairs: [pair('brent')] } });
  assert.deepEqual(gone, [], 'a fallback older than 30 minutes is dropped');
});

test('the feed is capped at 12 alerts, strongest first', async () => {
  const places = ['Peru', 'Nepal', 'Chile', 'Kenya', 'Egypt', 'Haiti', 'Sudan', 'Syria', 'Yemen', 'Burma', 'Libya', 'Mali', 'Niger', 'Iraq', 'Cuba', 'Fiji', 'Laos', 'Togo', 'Chad', 'Oman'];
  const many = places.map((p, i) => cl(`Gunmen attack market in ${p}, killing ${10 + i} people`, { id: `cm${i}`, outlets: 2 + (i % 4), ageMin: 20 + i * 10, entities: [p.toLowerCase()] }));
  const feed = await buildAlertFeed({ now: NOW, deps: deps({ getBrief: briefs(many, []), getQuotes: async () => [] }) });
  assert.equal(feed.alerts.length, FEED.maxAlerts);
  for (let i = 1; i < feed.alerts.length; i++) assert.ok(feed.alerts[i - 1].score >= feed.alerts[i].score);
});

test('tierCounts tallies alerts by tier', () => {
  assert.deepEqual(tierCounts([{ tier: 'critical' }, { tier: 'notable' }, { tier: 'notable' }]), { count: 3, critical: 1, breaking: 0, notable: 2 });
  assert.deepEqual(tierCounts([]), { count: 0, critical: 0, breaking: 0, notable: 0 });
});
