/**
 * Hostile input: feeds, page HTML, request bodies and model output are written
 * by strangers. Each case here once crashed, hung or slipped markup through.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import nextConfig from '../next.config.mjs';
import { decodeEntities, firstImageSrc, plainText, stripTags } from '../lib/markup.mjs';
import { readCapped } from '../lib/readcapped.mjs';
import { fetchFeed } from '../lib/rss.js';
import { scoreArticle } from '../lib/score.js';
import { isoDate, stripTrailingSource } from '../lib/text.mjs';
import { asNumber, asText, asTextList, parseUntrustedJson, readJsonBounded } from '../lib/intelligence/http.mjs';

const NOW = Date.UTC(2026, 11, 27, 12);
const fast = (fn, ms = 1500) => {
  const t0 = performance.now();
  const out = fn();
  assert.ok(performance.now() - t0 < ms, `took ${Math.round(performance.now() - t0)} ms`);
  return out;
};

/* ---------------------------------- markup --------------------------------- */

test('entities: impossible code points are dropped instead of throwing', () => {
  for (const bad of ['&#x110000;', '&#99999999999;', '&#xD800;', '&#0;']) {
    assert.doesNotThrow(() => decodeEntities(`a${bad}b`));
    assert.doesNotMatch(plainText(`a${bad}b`), /[\u0000\ud800-\udfff]/);
  }
  assert.equal(plainText('Tom &amp; Jerry&#8217;s &lt;b&gt;big&lt;/b&gt; day'), 'Tom & Jerry’s big day');
});

test('tags: script bodies go, comparisons stay, unclosed tags do not hang', () => {
  assert.equal(plainText('a<script>alert(1)</script>b'), 'a b');
  assert.equal(plainText('growth < 2% and > 1%'), 'growth < 2% and > 1%');
  assert.equal(plainText('&lt;img src=x onerror=alert(1)&gt;hello'), 'hello');
  fast(() => stripTags('<'.repeat(300_000)));
  fast(() => stripTags('<!--'.repeat(80_000)));
  fast(() => stripTags('<script>'.repeat(40_000)));
  fast(() => plainText('&lt;'.repeat(100_000)));
});

test('images: attributes are read without backtracking', () => {
  assert.equal(firstImageSrc('<p><img alt="x" src="https://i.example/a.jpg?a=1&amp;b=2"></p>'), 'https://i.example/a.jpg?a=1&b=2');
  assert.equal(firstImageSrc(null), null);
  fast(() => firstImageSrc(`<img ${'a="'.repeat(50_000)}`));
});

test('plainText: length cap, non-text values', () => {
  assert.ok(plainText('word '.repeat(5000), 200).length <= 200);
  for (const v of [null, undefined, {}, [], true]) assert.equal(plainText(v), '');
  assert.equal(plainText(2026), '2026');
});

test('dates and titles that are not dates or titles', () => {
  for (const v of [null, undefined, 'soon', NaN, Infinity, {}, 1e18]) assert.equal(isoDate(v), '');
  assert.equal(isoDate(NOW), '2026-12-27T12:00:00.000Z');
  assert.equal(stripTrailingSource('Oil jumps - Reuters', 'Reuters'), 'Oil jumps');
  assert.doesNotThrow(() => stripTrailingSource('Oil', { a: 1 }));
  assert.doesNotThrow(() => stripTrailingSource('Oil (', '(['));
});

test('an article whose fields are not text is dropped or emptied, never kept as an object', () => {
  const src = { name: 'X', trust: 10, authority: 5 };
  for (const title of [null, 5, {}, [], '  ']) assert.equal(scoreArticle({ title, link: 'https://x.example/1' }, src, 'geopolitics', NOW), null);
  const a = scoreArticle({ title: 'Russia and Ukraine agree ceasefire', link: 'https://x.example/1', summary: {}, image: 5, publishedAt: 'x' }, src, 'geopolitics', NOW);
  assert.deepEqual([a.summary, a.image, a.publishedAt], ['', null, NOW]);
});

/* ----------------------------------- feeds --------------------------------- */

const rss = (items) => `<?xml version="1.0"?><rss version="2.0"><channel><title>t</title>${items}</channel></rss>`;
const item = (over = {}) => {
  const f = { title: 'Headline', link: 'https://x.example/1', pubDate: new Date(NOW - 3600e3).toUTCString(), description: 'Text', ...over };
  return `<item>${Object.entries(f).map(([k, v]) => `<${k}>${v}</${k}>`).join('')}</item>`;
};
const feed = (body, headers = { 'content-type': 'application/xml' }) =>
  fetchFeed('https://x.example/rss', { fetchImpl: async () => new Response(body, { headers }), now: NOW });

test('feed: one broken item does not cost the rest', async () => {
  const items = await feed(rss(item({ title: 'Bad &#x110000; one', link: 'https://x.example/a' }) + item({ link: 'javascript:alert(1)' }) + item({ title: 'Good', link: 'https://x.example/b' })));
  assert.deepEqual(items.map((i) => i.link), ['https://x.example/a', 'https://x.example/b']);
});

test('feed: far-future and unreadable dates are rejected; a clock a few hours ahead is not', async () => {
  const at = (d, n) => item({ pubDate: d, link: `https://x.example/${n}` });
  const items = await feed(rss(at('Fri, 01 Jan 2100 00:00:00 GMT', 1) + at('soon', 2) + at('', 3) + at(new Date(NOW + 5 * 3600e3).toUTCString(), 4)));
  assert.deepEqual(items.map((i) => i.link), ['https://x.example/4']);
});

test('feed: numeric headlines stay text', async () => {
  const [a] = await feed(rss(item({ title: '1e999' })));
  assert.equal(a.title, '1e999');
});

test('feed: an endless download is cut at the cap and its complete items are used', async () => {
  let sent = 0;
  let cancelled = false;
  const one = new TextEncoder().encode(item({ description: 'x'.repeat(20_000) }));
  const body = new ReadableStream({
    start: (c) => c.enqueue(new TextEncoder().encode('<rss><channel>')),
    pull(c) {
      sent += one.length;
      c.enqueue(one);
    },
    cancel: () => void (cancelled = true),
  });
  const items = await feed(body);
  assert.ok(items.length > 50 && items.length <= 150, String(items.length));
  assert.ok(cancelled && sent < 5e6, `${sent} bytes read`);
});

test('feed: Windows-1252 text is decoded, whatever the label says', async () => {
  const bytes = Buffer.from(rss(item({ title: 'Caf\xe9 \x96 S\xe3o Paulo' })), 'latin1');
  const [a] = await feed(bytes, { 'content-type': 'application/xml; charset=utf-8' });
  assert.equal(a.title.normalize(), 'Café – São Paulo');
});

test('readCapped stops at the limit and says so', async () => {
  assert.deepEqual(await readCapped(new Response('hello'), 100), { text: 'hello', truncated: false });
  assert.deepEqual(await readCapped(new Response('hello'), 3), { text: 'hel', truncated: true });
  const cutInHalf = await readCapped(new Response('é'.repeat(10)), 5);
  assert.equal(cutInHalf.text, 'éé');
});

/* ------------------------------ request bodies ----------------------------- */

const post = (body, headers) => new Request('https://x.example', { method: 'POST', body, headers });

test('bodies: too large, malformed and empty', async () => {
  assert.equal((await readJsonBounded(post('x'.repeat(200)), 100)).status, 413);
  assert.equal((await readJsonBounded(post('{"a":'), 100)).status, 400);
  assert.deepEqual(await readJsonBounded(post(''), 100), { body: {} });
  assert.deepEqual((await readJsonBounded(post('{"a":1}'), 100)).body, { a: 1 });
});

test('bodies: 5000 levels of nesting are refused, not walked', async () => {
  assert.equal((await readJsonBounded(post('['.repeat(5000) + ']'.repeat(5000)))).status, 400);
  assert.equal((await readJsonBounded(post('{"a":'.repeat(5000) + '1' + '}'.repeat(5000)))).status, 400);
  assert.deepEqual(parseUntrustedJson('{"s":"[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[["}').s.length, 45);
});

test('bodies: keys that hijack prototypes or String() are removed', () => {
  const v = parseUntrustedJson('{"__proto__":{"polluted":1},"constructor":2,"toString":3,"valueOf":4,"ok":{"__proto__":{"x":1}}}');
  assert.deepEqual(Object.keys(v), ['ok']);
  assert.equal(v.polluted, undefined);
  assert.equal(`${v}`, '[object Object]');
  assert.equal({}.polluted, undefined);
});

test('fields: a wrong type becomes an empty value', () => {
  assert.deepEqual([null, {}, [], true, NaN].map((v) => asText(v)), ['', '', '', '', '']);
  assert.equal(asText('x'.repeat(900), 10).length, 10);
  assert.deepEqual([asNumber('12'), asNumber('x', 7), asNumber(Infinity, 7), asNumber([5], 7)], [12, 7, 7, 7]);
  assert.deepEqual(asTextList(['a', null, {}, 5, ''], { max: 5 }), ['a', '5']);
  assert.deepEqual(asTextList('abc'), []);
});

test('addresses: one that cannot be decoded leads to "no such story", real ones are left alone', async () => {
  const { getPathMatch } = createRequire(import.meta.url)('next/dist/shared/lib/router/utils/path-match');
  const rules = (await nextConfig.redirects()).map((r) => ({ ...r, match: getPathMatch(r.source) }));
  const target = (path) => rules.find((r) => r.match(path))?.destination;
  for (const bad of ['%ff', '%', '%E0%A4%A', 'c1gek0xj%ff', '%ff/more']) assert.equal(target(`/story/${bad}`), '/story/unknown', bad);
  for (const bad of ['%ff', '%ff/ask', '%ff/framing']) assert.equal(target(`/api/intel/${bad}`), '/api/intel/unknown', bad);
  for (const ok of ['/story/c1gek0xj', '/story/unknown', '/api/intel', '/api/intel/c1gek0xj/ask', '/briefing', '/']) assert.equal(target(ok), undefined, ok);
});
