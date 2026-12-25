import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  detectStoryAlerts,
  scoreCluster,
  exclusionReason,
  severityOf,
  surpriseOf,
  deathCount,
  biggestMoneyBn,
  freshnessOf,
  breadthPoints,
  independentReports,
  dedupeAlerts,
  titleTokens,
  jaccard,
  PARAMS,
} from '../lib/alerts/detect.mjs';
import { tierFor, TIER_MIN_SCORE } from '../lib/alerts/match.mjs';
import { clusterArticles } from '../lib/intelligence/cluster.mjs';
import { topicsForCluster } from '../lib/intelligence/topics.mjs';

const MIN = 60_000;
const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 25, 12, 0);
const TIER_RANK = { notable: 1, breaking: 2, critical: 3 };

/* ------------------------------- synthetic clusters ------------------------------- */

let seq = 0;
/**
 * A cluster with `outlets` independent outlets, first reported `ageMin` minutes ago,
 * the others following `gapMin` apart.
 */
function cluster(title, { outlets = 3, ageMin = 30, gapMin = 8, rank = 85, edition = 'geopolitics', id, summary = '', extraTitles = [], topics = ['middle-east'] } = {}) {
  seq++;
  const cid = id || `c${seq.toString(16).padStart(6, '0')}`;
  const names = ['BBC World', 'Reuters', 'Al Jazeera', 'NYT World', 'Guardian World', 'France 24', 'AP', 'DW', 'CNBC Markets', 'Bloomberg'];
  const articles = [];
  for (let i = 0; i < outlets; i++) {
    const at = NOW - ageMin * MIN + i * gapMin * MIN;
    articles.push({
      id: `${cid}-a${i}`,
      title: i === 0 ? title : extraTitles[i - 1] || `${title} (${names[i]})`,
      summary: i === 0 ? summary : '',
      sourceName: names[i % names.length],
      source: { name: names[i % names.length] },
      publishedAt: Math.min(at, NOW),
      rankScore: rank - i,
      score: rank - i,
    });
  }
  const times = articles.map((a) => a.publishedAt);
  return {
    id: cid,
    edition,
    title,
    entities: [],
    eventTerms: [],
    articleIds: articles.map((a) => a.id),
    articles,
    sources: [...new Set(articles.map((a) => a.sourceName))],
    size: articles.length,
    score: rank,
    earliestAt: Math.min(...times),
    latestAt: Math.max(...times),
    breadth: outlets,
    syndicated: [],
    topics,
  };
}

const alertFor = (c, opts = {}) => detectStoryAlerts([c], { now: NOW, ...opts })[0] || null;

/* ------------------------------------ exclusions ------------------------------------ */

test('exclusions: opinion, analysis, explainers, live blogs, podcasts, newsletters and questions never alert', () => {
  const excluded = [
    'Opinion: Why the Fed is wrong',
    'Analysis: Kevin Warsh is keeping Wall Street guessing. It may be his most powerful tool',
    'Analysis-Soy, rare earths and fuels: how Brazil vote impacts the global flow of resources',
    'Live updates: Israeli strikes continue',
    'What we know about the explosion in Beirut',
    'Explainer: what the Fed decision means for your mortgage',
    'Here are five key takeaways from the Fed rate decision and Warsh news conference',
    'Is the era of cheap oil over?',
    'How Israel’s Election Could End',
    '10 ways to save on holiday travel',
    'Podcast: the week in markets',
    'Weekly digest: five stories you missed',
    'Why a $2 trillion deficit is becoming the biggest economic challenge',
    'Is There a ‘Safest Seat’ in a Train Crash? Experts Say It’s Not So Simple.',
  ];
  for (const t of excluded) assert.ok(exclusionReason(t), `should exclude: ${t}`);
});

test('exclusions: sports, entertainment, lifestyle and soft news never alert, but a tragedy in sport still can', () => {
  for (const t of [
    'Manchester United beat Arsenal 2-1 in the Premier League',
    'Bangladesh’s Shadman Islam hits century, but West Indies force collapse',
    'World Cup: Brazil stuns Argentina in historic upset',
    'YouTube star Jake Paul returns to boxing after Joshua loss for Dubai fight',
    'Taylor Swift announces new album',
    'Netflix renews hit series for a fourth season',
    'Does home insurance cover storm damage?',
    'A Marathon Runner’s Hard Lesson',
    'Rising fuel costs force passengers off cruise ship',
  ]) {
    assert.ok(exclusionReason(t), `should exclude: ${t}`);
  }
  assert.equal(exclusionReason('Football team bus crash kills 12 in Peru'), null);
});

test('exclusions: routine scheduled data and rate decisions never alert, an emergency one does', () => {
  for (const t of [
    'Third-quarter U.S. GDP increases a better-than-expected 3.4% as September inflation accelerates',
    'European Central Bank keeps key interest rate on hold at 2.5%',
    'UK inflation jumps to 3.5% — cementing rate hike expectations',
    'Wholesale prices jumped 6.3% annually in September, biggest gain since 2022',
    'Jobless claims near the lowest since the 1960s as low-fire trend continues',
    'Fed holds rates steady, signals patience',
    'U.S. budget deficit swells to almost $2 trillion for fiscal 2026, up 12% in a single year',
    'Trump’s approval rating on economy hits all-time low as midterm looms: CNBC survey',
  ]) {
    assert.equal(exclusionReason(t), 'routine-data', `routine: ${t}`);
  }
  assert.equal(exclusionReason('Fed cuts rates in emergency move after markets seize up'), null);
  assert.equal(exclusionReason('Bank of Japan shocks markets with surprise rate hike'), null);
});

test('exclusions: real news headlines pass', () => {
  for (const t of [
    'At least 14 people killed in attack on Ukraine train station',
    'Coup attempt in Bolivia as soldiers storm palace',
    'Prime Minister resigns after mass protests',
    'Acme Corp files for Chapter 11 bankruptcy protection',
    'Microsoft to buy gaming giant for $68.7 billion',
  ]) {
    assert.equal(exclusionReason(t), null, t);
  }
});

/* --------------------------------------- severity --------------------------------------- */

const sev = (t) => severityOf([{ title: t }]).score;

test('severity: ambiguous words only count in the context that makes them events', () => {
  // "fired": tear gas is violence, a CEO is a dismissal, "fired up" and "fires back" are neither
  assert.ok(sev('Police fired tear gas at protesters outside parliament') >= 24);
  assert.ok(sev('Board fired the CEO after accounting scandal') >= 24);
  assert.ok(sev('Trump fires top general in surprise Pentagon shake-up') >= 24);
  assert.equal(sev('Fired up: Democrats rally ahead of midterms'), 0);
  assert.equal(sev('Trump fires back at critics'), 0);
  assert.equal(sev('Biden fired up over healthcare plan'), 0);
  // "strikes": military versus a deal, a court ruling or industrial action
  assert.ok(sev('US launches strikes on Houthi targets in Yemen') >= 24);
  assert.ok(sev('Israeli strikes hit Gaza City, killing 12') >= 30);
  assert.equal(sev('Trump strikes deal with Xi on chips'), 0);
  assert.equal(sev('Court strikes down law on abortion'), 0);
  assert.equal(sev('Workers strike over pay as rail services halt'), 0);
  // "attack", "bomb", "blast"
  assert.ok(sev('Russia launches massive drone attack on Kyiv') >= 26);
  assert.equal(sev('Heart attack kills former mayor'), 0);
  assert.equal(sev('Attack ads flood airwaves in tight Senate race'), 0);
  assert.equal(sev('Smoke bombs thrown at rally'), 0);
  assert.equal(sev('Senator blasts White House over budget plan'), 0);
  // "crash"
  assert.ok(sev('Plane crash kills 40 in Nepal') >= 40);
  assert.equal(sev('Crash course: how to learn Python'), 0);
  // "collapse"
  assert.ok(sev('Bridge collapse leaves dozens dead') >= 30);
  assert.equal(sev('Peace talks collapse as sides trade blame'), 22);
  // "invasion" outside war
  assert.equal(sev('Pitch invasion halts the derby'), 0);
  assert.equal(sev('Home invasion suspect arrested'), 0);
});

test('severity: the top-class events are strong', () => {
  assert.ok(sev('Coup attempt in Bolivia as soldiers storm palace') >= 40);
  assert.ok(sev('Russia declares war on neighbour') >= 40);
  assert.ok(sev('North Korea conducts nuclear test') >= 40);
  assert.ok(sev('Magnitude 7.1 earthquake strikes off Japan, tsunami warning issued') >= 38);
  assert.ok(sev('Pope Francis dies at 88') >= 38);
  assert.ok(sev('Gunmen kill 30 in church attack in Nigeria') >= 40);
});

test('severity: weak cases stay below the impact gate', () => {
  assert.ok(sev('Magnitude 4.1 quake shakes California, no damage') < PARAMS.impactGate);
  assert.ok(sev('Cuauhtémoc Cárdenas dies at 92') < PARAMS.impactGate);
  assert.ok(sev('Morgan Stanley downgrades Tesla') < PARAMS.impactGate);
  assert.ok(sev('Startup raises $20 million Series A') < PARAMS.impactGate);
  assert.ok(sev('Oil prices rise on supply worries') < PARAMS.impactGate);
  assert.ok(sev('Nasdaq falls as tech earnings disappoint') < PARAMS.impactGate);
  assert.equal(sev('Scientists find new dinosaur species'), 0);
});

test('severity: market and economy vocabulary', () => {
  assert.ok(sev('Stocks crash as Wall Street suffers worst day since 2020') >= 24);
  assert.ok(sev('Sensex plunges 8% as foreign investors flee') >= 28);
  assert.ok(sev('Oil soars 9% after attack on Saudi facility') >= 30);
  assert.ok(sev('Acme Corp files for Chapter 11 bankruptcy protection') >= 34);
  assert.ok(sev('Exchange halts trading after circuit breaker triggered') >= 34);
  assert.ok(sev('Moody’s downgrades US credit rating') >= 26);
  assert.ok(sev('Fed cuts rates in emergency move') >= 28);
  assert.ok(sev('Amazon to lay off 14,000 corporate workers') >= 22);
  assert.ok(sev('Microsoft to buy gaming giant for $68.7 billion') >= 30);
  // a single company's share move is capped well below a market-wide one
  assert.ok(sev('Tesla shares plunge 15% after recall') <= 22);
  assert.ok(sev('Tesla shares plunge 15% after recall') < sev('Sensex plunges 15% as foreign investors flee'));
  // small deal, large deal
  assert.ok(sev('Guidewire buys Hyperexponential for $1.7B in cash') < PARAMS.impactGate);
});

test('severity: deaths scale with the toll, ages and years are not tolls', () => {
  assert.equal(deathCount('Pope Francis dies at 88'), 0);
  assert.equal(deathCount('Actor, 54, dies after long illness'), 0);
  assert.equal(deathCount('Hong Kong fire that killed 168 as housing secretary resigns'), 168);
  assert.equal(deathCount('At least 14 people killed in attack on Ukraine train station'), 14);
  assert.equal(deathCount('Niger: 33 die in detention'), 33);
  assert.equal(deathCount('Death toll from floods rises to 120'), 120);
  assert.equal(deathCount('Bus plunges into gorge killing 25 in India'), 25);
  assert.equal(deathCount('Dozens killed in blast'), 24);
  assert.equal(deathCount('Rebuilt in 2019, bridge kills nobody'), 0);
  assert.ok(sev('Shooting at school kills 5') < sev('Shooting at school kills 25'));
  assert.ok(sev('Death toll from floods rises to 120') > sev('Two killed in flash flood'));
});

test('severity: a death count in a relative clause is background, not today’s toll', () => {
  const today = sev('Fire kills 168 in Hong Kong apartment block');
  const background = sev('Hong Kong leader apologizes for fire that killed 168');
  assert.ok(background < today);
});

test('money amounts parse in billions across units', () => {
  assert.equal(biggestMoneyBn('$68.7 billion deal'), 68.7);
  assert.equal(biggestMoneyBn('a $1.7B takeover'), 1.7);
  assert.equal(biggestMoneyBn('$2 trillion deficit'), 2000);
  assert.equal(biggestMoneyBn('raises $540m'), 0.54);
  assert.equal(biggestMoneyBn('£10bn rescue'), 10);
  assert.equal(biggestMoneyBn('no numbers here'), 0);
});

test('surprise: sudden, unprecedented and shock cues score, plain headlines do not', () => {
  assert.ok(surpriseOf([{ title: 'Prime minister quits in shock resignation' }]).score >= 9);
  assert.ok(surpriseOf([{ title: 'First-ever strike on the capital, officials say' }]).score >= 9);
  assert.ok(surpriseOf([{ title: 'Central bank governor to step down early' }]).score >= 7);
  assert.equal(surpriseOf([{ title: 'Budget talks continue in parliament' }]).score, 0);
  assert.ok(surpriseOf([{ title: 'Unprecedented and sudden: markets halt' }]).score <= PARAMS.maxSurprise);
});

/* ---------------------------------------- signals ---------------------------------------- */

test('freshness: decreasing with age, negative once a story is continuing', () => {
  const pts = [0.2, 1, 2, 5, 9, 15, 20, 40, 90].map(freshnessOf);
  for (let i = 1; i < pts.length; i++) assert.ok(pts[i] <= pts[i - 1], `freshness not monotonic at ${i}`);
  assert.ok(freshnessOf(1) > 0);
  assert.ok(freshnessOf(PARAMS.continuingAfterH + 1) < 0);
  assert.ok(freshnessOf(500) >= -30);
});

test('velocity: more independent outlets score more, syndicated copies do not count', () => {
  const pts = [1, 2, 3, 4, 5, 6, 12].map(breadthPoints);
  for (let i = 1; i < pts.length; i++) assert.ok(pts[i] >= pts[i - 1]);
  assert.equal(breadthPoints(1), 0);

  const c = cluster('Earthquake kills 30', { outlets: 3 });
  c.syndicated = [c.articles[1].id, c.articles[2].id];
  assert.equal(independentReports(c).length, 1);
  assert.ok(scoreCluster(c, NOW).score < scoreCluster(cluster('Earthquake kills 30', { outlets: 3 }), NOW).score);
});

test('velocity: outlets reporting right now add points', () => {
  const slow = cluster('Gunmen kill 20 in market attack', { outlets: 4, ageMin: 600, gapMin: 100 });
  const fast = cluster('Gunmen kill 20 in market attack', { outlets: 4, ageMin: 40, gapMin: 8 });
  assert.ok(scoreCluster(fast, NOW).velocity.points > scoreCluster(slow, NOW).velocity.points);
});

/* ---------------------------------------- scoring ---------------------------------------- */

test('a single outlet can never be breaking or critical, fewer than three can never be critical', () => {
  const one = cluster('Coup attempt in Bolivia as soldiers storm palace, sudden and unprecedented', { outlets: 1, ageMin: 10, rank: 100 });
  assert.ok(scoreCluster(one, NOW).score <= PARAMS.singleOutletCap);
  assert.equal(alertFor(one).tier, 'notable');
  const two = cluster('Coup attempt in Bolivia as soldiers storm palace, sudden and unprecedented', { outlets: 2, ageMin: 10, rank: 100 });
  assert.notEqual(alertFor(two).tier, 'critical');
  const six = cluster('Coup attempt in Bolivia as soldiers storm palace, sudden and unprecedented', { outlets: 6, ageMin: 10, rank: 100 });
  assert.equal(alertFor(six).tier, 'critical');
});

test('critical needs a top-class event: a mid-size attack with many outlets stays breaking', () => {
  const c = cluster('Drone attack on train station kills at least 14', { outlets: 7, ageMin: 20, rank: 98 });
  assert.equal(alertFor(c).tier, 'breaking');
  assert.ok(alertFor(c).score <= TIER_MIN_SCORE.critical - 1);
});

test('a story first reported long ago is continuing and penalised, unless it is escalating right now', () => {
  const fresh = cluster('Airstrikes hit capital, killing 12', { outlets: 4, ageMin: 60 });
  const old = cluster('Airstrikes hit capital, killing 12', { outlets: 4, ageMin: 40 * 60, gapMin: 120 });
  // yesterday's story with one new report this hour: it can be judged, and it is penalised for being old news
  old.articles[3].publishedAt = NOW - 30 * MIN;
  old.latestAt = NOW - 30 * MIN;
  assert.ok(scoreCluster(old, NOW));
  assert.ok(scoreCluster(fresh, NOW).score - scoreCluster(old, NOW).score >= 25);
  // with nothing new at all there is nothing to alert about
  const stale = cluster('Airstrikes hit capital, killing 12', { outlets: 4, ageMin: 40 * 60, gapMin: 120 });
  assert.equal(scoreCluster(stale, NOW), null);

  // old story, but four outlets published in the last 2 hours: escalating
  const esc = cluster('Airstrikes hit capital, killing 12', { outlets: 4, ageMin: 40 * 60, gapMin: 0 });
  esc.articles.forEach((a, i) => {
    a.publishedAt = i === 0 ? NOW - 40 * HOUR : NOW - (20 + i * 10) * MIN;
  });
  esc.earliestAt = NOW - 40 * HOUR;
  esc.latestAt = NOW - 30 * MIN;
  const s = scoreCluster(esc, NOW);
  assert.equal(s.escalating, true);
  assert.ok(s.score > scoreCluster(old, NOW).score + 15);
  assert.ok(alertFor(esc).reasons.includes('Escalating'));
});

test('no impact, no alert: a widely covered but non-severe story stays below notable', () => {
  const c = cluster('Parliament debates budget amendments as coalition partners negotiate', { outlets: 8, ageMin: 20, rank: 100 });
  assert.equal(scoreCluster(c, NOW), null);
  assert.equal(alertFor(c), null);
});

test('an opinion piece in a cluster lends no severity; the news article in it does', () => {
  const c = cluster('Opinion: the attack on the capital changes everything', { outlets: 3, ageMin: 30 });
  assert.equal(alertFor(c), null);
  const mixed = cluster('Opinion: the attack on the capital changes everything', { outlets: 3, ageMin: 30, extraTitles: ['Gunmen attack capital, killing 12', 'Capital attack: 12 dead, hospitals overwhelmed'] });
  const a = alertFor(mixed);
  assert.ok(a);
  assert.ok(!/^Opinion/i.test(a.title), 'headline must come from a news article, not the opinion piece');
});

test('surprise lifts a story over the line that severity alone would not cross', () => {
  const plain = cluster('Prime minister resigns', { outlets: 2, ageMin: 400, rank: 70 });
  const shock = cluster('Prime minister quits in shock resignation', { outlets: 2, ageMin: 400, rank: 70 });
  assert.ok(scoreCluster(shock, NOW).score > scoreCluster(plain, NOW).score + 6);
});

test('scoring is monotonic in outlets, freshness and significance', () => {
  const base = { outlets: 3, ageMin: 120, rank: 80 };
  const t = 'Gunmen attack hotel, killing 15';
  const s = (o) => scoreCluster(cluster(t, { ...base, ...o }), NOW).score;
  assert.ok(s({ outlets: 5 }) >= s({ outlets: 3 }));
  assert.ok(s({ outlets: 3 }) >= s({ outlets: 2 }));
  assert.ok(s({ ageMin: 30 }) >= s({ ageMin: 300 }));
  assert.ok(s({ ageMin: 300 }) >= s({ ageMin: 900 }));
  assert.ok(s({ rank: 95 }) >= s({ rank: 70 }));
});

/* --------------------------------- the Alert contract --------------------------------- */

test('alert objects match the contract', () => {
  const c = cluster('Russian drone attack on Ukrainian train station kills at least 14, officials say', {
    outlets: 4,
    ageMin: 45,
    edition: 'geopolitics',
    topics: ['russia-ukraine', 'defense-security'],
  });
  const a = alertFor(c);
  assert.ok(a);
  assert.equal(a.id, c.id);
  assert.equal(a.kind, 'story');
  assert.equal(a.tier, tierFor(a.score));
  assert.ok(a.score >= TIER_MIN_SCORE.notable && a.score <= 100);
  assert.ok(a.title.length <= 140);
  assert.ok(a.why && a.why.length <= 160);
  assert.ok(a.reasons.length >= 1 && a.reasons.length <= 4 && a.reasons.every((r) => typeof r === 'string' && r.length <= 40));
  assert.deepEqual(a.topics, ['russia-ukraine', 'defense-security']);
  assert.equal(a.edition, 'geopolitics');
  assert.equal(a.clusterId, c.id);
  assert.equal(a.outlets, 4);
  assert.ok(a.sources.length <= 4 && a.sources.every((s) => typeof s === 'string'));
  assert.equal(a.firstSeenAt, c.earliestAt);
  assert.equal(a.updatedAt, c.latestAt);
  assert.equal(a.url, `/story/${c.id}?edition=geopolitics&from=alert&aid=${c.id}`);
  assert.ok(a.reasons.some((r) => /4 outlets in/.test(r)), a.reasons.join('|'));
});

test('long headlines are clipped to 140 characters', () => {
  const t = `Gunmen attack hotel, killing 15, ${'as the government vows a swift response and opposition calls for calm '.repeat(5)}`;
  assert.ok(alertFor(cluster(t, { outlets: 3 })).title.length <= 140);
});

test('the template "why" states only cluster facts; stored intelligence replaces it', () => {
  const c = cluster('Gunmen attack hotel, killing 15', { outlets: 3, ageMin: 40, topics: ['africa'] });
  const t = alertFor(c);
  assert.match(t.why, /^Confirmed by BBC World, Reuters and Al Jazeera/);
  assert.match(t.why, /first reported 40 min ago/);
  assert.match(t.why, /Touches Africa/);

  const single = alertFor(cluster('Gunmen attack hotel, killing 15', { outlets: 1, ageMin: 40 }));
  assert.match(single.why, /^Reported by BBC World, first seen 40 min ago and not yet widely confirmed/);

  const stored = alertFor(c, { intelFor: () => ({ whyItMatters: [{ text: 'It is the third such attack on tourist sites this year, which threatens the sector’s recovery.' }] }) });
  assert.match(stored.why, /third such attack/);
  const asString = alertFor(c, { intelFor: () => ({ whyItMatters: 'A plain string works too.' }) });
  assert.equal(asString.why, 'A plain string works too.');
  const longer = alertFor(c, { intelFor: () => ({ whyItMatters: [{ text: 'x '.repeat(200) }] }) });
  assert.ok(longer.why.length <= 160);
  // a throwing or empty intelFor falls back to the template
  assert.equal(alertFor(c, { intelFor: () => { throw new Error('boom'); } }).why, t.why);
  assert.equal(alertFor(c, { intelFor: () => ({ whyItMatters: [] }) }).why, t.why);
  assert.equal(alertFor(c, { intelFor: () => null }).why, t.why);
});

test('output is deterministic, order independent and never mutates its input', () => {
  const list = [
    cluster('Gunmen attack hotel, killing 15', { outlets: 4, ageMin: 50 }),
    cluster('Plane crash kills 40 in Nepal', { outlets: 5, ageMin: 90, edition: 'finance' }),
    cluster('Coup attempt in Bolivia as soldiers storm palace', { outlets: 3, ageMin: 20 }),
    cluster('Tesla unveils new battery', { outlets: 3, ageMin: 20 }),
    cluster('Rock collapse kills two at tourist site', { outlets: 2, ageMin: 200 }),
  ];
  const snapshot = JSON.stringify(list);
  const base = detectStoryAlerts(list, { now: NOW });
  assert.equal(JSON.stringify(list), snapshot, 'input mutated');
  assert.ok(base.length >= 3);
  // sorted by score desc
  for (let i = 1; i < base.length; i++) assert.ok(base[i - 1].score >= base[i].score);

  // seeded shuffles of clusters and of each cluster's articles
  let s = 12345;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  for (let k = 0; k < 25; k++) {
    const shuffled = list.map((c) => ({ ...c, articles: [...c.articles].sort(() => rnd() - 0.5) })).sort(() => rnd() - 0.5);
    assert.deepEqual(detectStoryAlerts(shuffled, { now: NOW }), base);
  }
  assert.deepEqual(detectStoryAlerts(list, { now: NOW }), base);
});

test('bad input never throws', () => {
  assert.deepEqual(detectStoryAlerts(null, { now: NOW }), []);
  assert.deepEqual(detectStoryAlerts([null, {}, { id: 'x' }, { id: 'y', title: 5, articles: 'nope' }], { now: NOW }), []);
  const c = cluster('Plane crash kills 40 in Nepal', { outlets: 3 });
  const damaged = { ...c, articles: c.articles.map((a) => ({ ...a, publishedAt: undefined, sourceName: undefined, source: undefined })), earliestAt: NaN, latestAt: undefined, breadth: 'x' };
  assert.doesNotThrow(() => detectStoryAlerts([damaged], { now: NOW }));
  // a cluster summary without articles still works from its title
  const { articles, ...summary } = c;
  assert.doesNotThrow(() => detectStoryAlerts([summary], { now: NOW }));
});

test('edition filter and cross-edition dedupe keep the higher score', () => {
  const geo = cluster('Plane crash kills 40 in Nepal', { outlets: 5, ageMin: 30, edition: 'geopolitics', id: 'cgeo' });
  const fin = cluster('Plane crash kills 40 in Nepal, airline shares fall', { outlets: 2, ageMin: 30, edition: 'finance', id: 'cfin' });
  const both = detectStoryAlerts([geo, fin], { now: NOW });
  assert.equal(both.length, 1);
  assert.equal(both[0].id, 'cgeo');
  assert.equal(detectStoryAlerts([geo, fin], { now: NOW, edition: 'finance' })[0].id, 'cfin');
  // different stories are not merged
  const other = cluster('Coup attempt in Bolivia as soldiers storm palace', { outlets: 3, ageMin: 30, edition: 'finance' });
  assert.equal(detectStoryAlerts([geo, other], { now: NOW }).length, 2);
  // the same headline template about different places is two stories; the same entity is one
  const peru = cluster('Gunmen attack market in Peru, killing 12 people', { outlets: 3, id: 'cperu' });
  const chad = cluster('Gunmen attack market in Chad, killing 14 people', { outlets: 3, id: 'cchad' });
  peru.entities = ['peru'];
  chad.entities = ['chad'];
  assert.equal(detectStoryAlerts([peru, chad], { now: NOW }).length, 2);
  chad.entities = ['peru'];
  assert.equal(detectStoryAlerts([peru, chad], { now: NOW }).length, 1);
  // same id twice
  assert.equal(dedupeAlerts([{ id: 'a', kind: 'story', title: 'x y z', score: 60, updatedAt: 1 }, { id: 'a', kind: 'story', title: 'q w e', score: 70, updatedAt: 1 }]).length, 1);
  assert.ok(jaccard(titleTokens('Plane crash kills 40 in Nepal'), titleTokens('Nepal plane crash kills 40')) >= 0.5);
});

/* ------------------------------ fixtures: real production output ------------------------------ */

const SNAP_ROOT = new URL('./fixtures/snapshots/', import.meta.url);

function loadFixture(dir) {
  const out = { name: dir, clusters: [], now: 0, raw: [] };
  for (const edition of ['geopolitics', 'finance']) {
    const file = new URL(`${dir}/news-${edition}.json`, SNAP_ROOT);
    if (!fs.existsSync(file)) continue;
    const news = JSON.parse(fs.readFileSync(file, 'utf8'));
    out.now = Math.max(out.now, news.generatedAt || 0);
    const articles = news.articles.map(({ clusterId, ...a }) => ({ ...a, rankScore: a.scoreBreakdown.reduce((t, l) => t + l.delta, 0) }));
    const cs = clusterArticles(articles, edition, { now: news.generatedAt });
    for (const c of cs) c.topics = topicsForCluster(c);
    out.clusters.push(...cs);

    // The raw pool: every feed item before ranking and the 60-article cap, unscored (neutral rank 62).
    const rawFile = new URL(`${dir}/raw-${edition}.json`, SNAP_ROOT);
    if (fs.existsSync(rawFile)) {
      const raw = JSON.parse(fs.readFileSync(rawFile, 'utf8'));
      const items = raw.items.map((a) => ({ ...a, id: a.link, rankScore: 62, score: 62 }));
      const rc = clusterArticles(items, edition, { now: raw.capturedAt });
      for (const c of rc) c.topics = topicsForCluster(c);
      out.raw.push(...rc);
    }
  }
  return out;
}

const FIXTURES = ['2026-10-29', '2026-10-29-1841'].filter((d) => fs.existsSync(new URL(`${d}/news-geopolitics.json`, SNAP_ROOT))).map(loadFixture);
const titles = (alerts) => alerts.map((a) => a.title);
const find = (alerts, re) => alerts.find((a) => re.test(a.title));

for (const fx of FIXTURES) {
  const alerts = detectStoryAlerts(fx.clusters, { now: fx.now });
  const byTier = (t) => alerts.filter((a) => a.tier === t).length;

  test(`fixture ${fx.name}: a normal day stays within the alert budget (<=1 critical, <=3 breaking, <=8 notable)`, () => {
    assert.ok(alerts.length > 0, 'a day with a deadly attack and a train crash must alert');
    assert.ok(byTier('critical') <= 1, `critical: ${byTier('critical')}`);
    assert.ok(byTier('breaking') <= 3, `breaking: ${byTier('breaking')}`);
    assert.ok(byTier('notable') <= 8, `notable: ${byTier('notable')}`);
    assert.ok(alerts.length <= 12);
  });

  test(`fixture ${fx.name}: the stories an editor would interrupt for are there at the right tier`, () => {
    const attack = find(alerts, /train station/i);
    assert.ok(attack, `missing the Ukraine train-station attack in: ${titles(alerts).join(' | ')}`);
    assert.ok(TIER_RANK[attack.tier] >= TIER_RANK.breaking, `train-station attack is ${attack.tier}`);
    assert.ok(attack.outlets >= 3);
    assert.match(attack.why, /Confirmed by/);

    const rock = find(alerts, /rock collapse/i);
    assert.ok(rock, 'missing the deadly rock collapse');
    assert.ok(TIER_RANK[rock.tier] >= TIER_RANK.notable);

    const spain = find(alerts, /spain/i);
    assert.ok(spain, 'missing the Spanish train crash');
    assert.ok(TIER_RANK[spain.tier] >= TIER_RANK.notable);
  });

  test(`fixture ${fx.name}: the top of the list is the most important story`, () => {
    assert.match(alerts[0].title, /train station/i);
  });

  test(`fixture ${fx.name}: routine, soft, opinion, sports and continuing stories never alert`, () => {
    const mustNot = [
      /GDP increases/i, // scheduled data release
      /keeps key interest rate on hold/i, // routine rate decision
      /UK inflation jumps/i,
      /Wholesale prices jumped/i,
      /Consumer prices rose/i,
      /Jobless claims/i,
      /five key takeaways/i,
      /Kevin Warsh is keeping/i, // analysis
      /Shadman Islam/i, // cricket
      /Marathon Runner/i,
      /Trip Around a Running Race/i,
      /Reese/i,
      /Mark Cuban/i,
      /Fractile raises/i, // funding round
      /Series (?:A|B)/i,
      /Founder Summit/i,
      /Netanyahu.s bloc leading Israel election/i, // scheduled election count, not an interruption
      /How Israel.s Election Could End/i,
      /Decoding Israel.s Election/i,
      /dividend stocks/i,
      /credit card is the/i,
      /Ireland becomes refuge/i,
      /Putin seeks to expand ties/i,
      /Microsoft expects to raise \$25 billion/i,
      /GM to pay \$220 million/i,
      /Guidewire buys/i,
      /Hello Kitty/i,
      /Sun Wukong/i,
    ];
    for (const re of mustNot) assert.equal(find(alerts, re), undefined, `must not alert: ${re}`);
  });

  test(`fixture ${fx.name}: nothing from yesterday’s news alerts a day later`, () => {
    assert.deepEqual(detectStoryAlerts(fx.clusters, { now: fx.now + 30 * HOUR }), []);
  });

  test(`fixture ${fx.name}: the unranked raw pool stays quiet and clean too`, () => {
    if (!fx.raw.length) return;
    const raw = detectStoryAlerts(fx.raw, { now: fx.now });
    const n = (t) => raw.filter((a) => a.tier === t).length;
    assert.ok(n('critical') <= 1 && n('breaking') <= 3 && raw.length <= 12, `raw pool: ${raw.map((a) => `${a.tier}:${a.title}`).join(' | ')}`);
    for (const re of [/GDP/i, /keeps key interest/i, /Jake Paul/i, /Mbappe/i, /Carrick/i, /Founder Summit/i, /Series (?:A|B|C|E)/i, /bequest/i, /Reese/i, /Real Madrid/i]) {
      assert.equal(find(raw, re), undefined, `raw pool must not alert: ${re}`);
    }
  });

  test(`fixture ${fx.name}: every alert is well formed and ordered`, () => {
    const seen = new Set();
    for (let i = 0; i < alerts.length; i++) {
      const a = alerts[i];
      assert.ok(!seen.has(a.id));
      seen.add(a.id);
      assert.equal(a.tier, tierFor(a.score));
      assert.ok(a.title.length > 10 && a.title.length <= 140);
      assert.ok(a.why.length > 10 && a.why.length <= 160);
      assert.ok(a.url.startsWith(`/story/${a.id}?edition=${a.edition}&from=alert&aid=${a.id}`));
      if (i) assert.ok(alerts[i - 1].score >= a.score);
    }
  });
}

/* ------------- fixture: a live production capture (2026-12-25), real clusters with real breadth ------------- */

const LIVE = JSON.parse(fs.readFileSync(new URL('./fixtures/alerts/live-2026-12-25.json', import.meta.url), 'utf8'));
const liveClusters = Object.values(LIVE.editions).flat();
const liveAlerts = detectStoryAlerts(liveClusters, { now: LIVE.capturedAt });
const liveByTitle = (re) => liveClusters.find((c) => re.test(c.title));

test('live capture: the day’s one big story alerts, and the list stays inside the budget', () => {
  const khyber = find(liveAlerts, /funeral prayers/i);
  assert.ok(khyber, `missing the Khyber suicide attack in: ${titles(liveAlerts).join(' | ')}`);
  assert.equal(khyber.tier, 'breaking');
  assert.ok(khyber.outlets >= 5);
  assert.equal(liveAlerts[0].id, khyber.id);
  const count = (t) => liveAlerts.filter((a) => a.tier === t).length;
  assert.ok(count('critical') <= 1 && count('breaking') <= 3 && count('notable') <= 8, liveAlerts.map((a) => `${a.tier}:${a.title}`).join(' | '));
  assert.ok(liveAlerts.length >= 1 && liveAlerts.length <= 6, `${liveAlerts.length} alerts`);
});

test('live capture: explainers, market wraps, hedged and background stories do not alert, however widely covered', () => {
  for (const re of [
    /Christmas ceasefire holds, a look at/i, // explainer; the deadly attacks inside the cluster are a day old
    /Wall Street ends higher on Christmas Eve/i, // routine market wrap
    /Wall Street higher, dollar dips as Trump to sign chip crackdown/i, // "crackdown" on chips is not unrest
    /Rubio talks to Cuba/i, // an invasion mentioned as a hypothetical
    /rejects cyberattack accusations/i, // an accusation, not an incident
    /Haftar formally hands command/i, // "overthrow of Gaddafi in 2011" is background
    /pancreatic cancer treatment/i, // "mobilisation of a patient"
    /Dollar eases as China trade truce/i, // "held hostage" is an idiom
    /Oil steady as Iran fears ease/i, // "40% annual gain" is not a one-day move
    /Trump to sign bill restricting China/i, // a three-day-old saga
    /Meta ordered to halt sales/i,
    /Astronauts spacewalk/i,
    /Hezbollah pauses protests/i,
    /UN approves caretaker secretary-general/i,
  ]) {
    assert.ok(liveByTitle(re), `fixture should contain: ${re}`);
    assert.equal(find(liveAlerts, re), undefined, `must not alert: ${re}`);
  }
});

test('live capture: a continuing story is judged on what is new, not on its first day', () => {
  const ceasefire = liveByTitle(/Christmas ceasefire holds/i);
  assert.ok(ceasefire.articles.some((a) => /kill at least 20/.test(a.title)), 'the cluster still carries the old deadly attack');
  assert.equal(scoreCluster(ceasefire, LIVE.capturedAt), null);
  // ... but had the same cluster been reported an hour ago, the attack would have been the news
  const shift = LIVE.capturedAt - Math.min(...ceasefire.articles.map((a) => a.publishedAt)) - 40 * MIN;
  const replay = { ...ceasefire, articles: ceasefire.articles.map((a) => ({ ...a, publishedAt: a.publishedAt + shift })), earliestAt: ceasefire.earliestAt + shift, latestAt: ceasefire.latestAt + shift };
  const replayed = scoreCluster(replay, LIVE.capturedAt);
  assert.ok(replayed && replayed.score >= 70, `replayed score ${replayed?.score}`);
});

test('live capture: output is stable under input order', () => {
  const rev = detectStoryAlerts([...liveClusters].reverse(), { now: LIVE.capturedAt });
  assert.deepEqual(rev, liveAlerts);
});

test('fixtures were found', () => {
  assert.ok(FIXTURES.length >= 1, 'no snapshot fixtures');
});
