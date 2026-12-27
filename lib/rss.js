import { XMLParser } from 'fast-xml-parser';
import { normalizeHeadline, stripTrailingSource } from './text.mjs';
import { firstImageSrc, plainText } from './markup.mjs';
import { readCapped } from './readcapped.mjs';

// Real feeds run to about 350 KB. Anything past the cap is cut at the last complete item.
const MAX_FEED_BYTES = 3 * 1024 * 1024;
const MAX_ITEMS = 150;
const MAX_TITLE = 300;
const MAX_SUMMARY = 2000;
// Outlets that label local time as GMT run hours ahead; a date further out than this is junk.
const MAX_AHEAD_MS = 26 * 3600e3;

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  parseTagValue: false, // a headline of "2026" or "1e999" is text, not a number
  // Large feeds (e.g. Dawn) legitimately contain >1000 entity references and
  // tripped the default expansion cap; keep bounded limits (still a guard
  // against entity-bomb payloads) but sized for real feeds.
  processEntities: {
    enabled: true,
    maxTotalExpansions: 50000,
    maxExpandedLength: 2_000_000,
    maxEntityCount: 1000,
    maxExpansionDepth: 10,
    maxEntitySize: 10000,
  },
});

const FETCH_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36 MeridianBrief/1.0',
  Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*',
};

function text(node) {
  if (node == null) return '';
  if (typeof node === 'string') return node;
  if (typeof node === 'number') return String(node);
  if (Array.isArray(node)) return text(node[0]);
  if (typeof node === 'object') return text(node['#text'] ?? node['@_href'] ?? '');
  return '';
}

/** A field's text as one clean line: no markup, no control characters, bounded length. */
const clean = (node, max) => plainText(text(node), max);

/** Epoch ms, or null when the date is missing, unreadable or in the far future (which would rank as "just now" forever). */
function feedDate(node, now) {
  const ms = Date.parse(text(node));
  return Number.isFinite(ms) && ms > 0 && ms <= now + MAX_AHEAD_MS ? ms : null;
}

function atomLink(entry) {
  const links = Array.isArray(entry.link) ? entry.link : [entry.link];
  const alternate =
    links.find((l) => l && l['@_rel'] === 'alternate') ||
    links.find((l) => l && l['@_href']) ||
    links[0];
  return text(alternate);
}

/**
 * Feed content is untrusted; anything rendered into an href/src must be a
 * real http(s) URL. Returns the URL string or null.
 */
export function safeHttpUrl(url) {
  if (!url || typeof url !== 'string') return null;
  try {
    const u = new URL(url.trim());
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.href.length <= 2048 ? u.href : null;
  } catch {
    return null;
  }
}

/** Best-effort image extraction: media:content, media:thumbnail, enclosure, or first <img> in the body HTML. */
function extractImage(it) {
  const media = it['media:content'];
  const mediaList = Array.isArray(media) ? media : media ? [media] : [];
  const mediaImg = mediaList.find(
    (m) => m && (!m['@_medium'] || m['@_medium'] === 'image') && m['@_url']
  );
  if (mediaImg) return mediaImg['@_url'];

  const thumb = it['media:thumbnail'];
  const thumbList = Array.isArray(thumb) ? thumb : thumb ? [thumb] : [];
  if (thumbList[0]?.['@_url']) return thumbList[0]['@_url'];

  const enclosure = it.enclosure;
  const enclosureList = Array.isArray(enclosure) ? enclosure : enclosure ? [enclosure] : [];
  const enclosureImg = enclosureList.find(
    (e) => e && e['@_url'] && /^image\//.test(e['@_type'] || '')
  );
  if (enclosureImg) return enclosureImg['@_url'];

  return firstImageSrc(text(it.description ?? it['content:encoded'] ?? ''));
}

/** Drop the half-received item at the end of a feed that was cut at the size cap. */
function cutAtLastItem(xml) {
  const end = Math.max(xml.lastIndexOf('</item>') + 7, xml.lastIndexOf('</entry>') + 8);
  if (end < 9) throw new Error('feed too large');
  return xml.slice(0, end);
}

/**
 * Fetch and normalise one RSS 2.0 / Atom 1.0 / RDF feed into
 * { title, link, summary, publishedAt } items. Throws on network or
 * parse failure — callers aggregate with Promise.allSettled.
 */
export async function fetchFeed(url, { timeoutMs = 8000, fetchImpl = fetch, maxItems = 0, signal, now = Date.now() } = {}) {
  const timeout = AbortSignal.timeout(timeoutMs);
  // No `next.revalidate` here: it would store every raw feed in Vercel's metered
  // cache (~430 units per rebuild, the free monthly allowance in under a week).
  // The finished brief is what gets cached and shared (lib/ingest.js).
  const res = await fetchImpl(url, {
    headers: FETCH_HEADERS,
    redirect: 'follow',
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const { text: xml, truncated } = await readCapped(res, MAX_FEED_BYTES);
  const doc = parser.parse(truncated ? cutAtLastItem(xml) : xml);

  const list = (v) => (Array.isArray(v) ? v : v ? [v] : []).filter((it) => it && typeof it === 'object').slice(0, MAX_ITEMS);
  // Per-item isolation: one malformed entry must not cost the whole outlet.
  const each = (entries, read) =>
    entries.flatMap((it) => {
      try {
        const r = read(it);
        const item = { ...r, title: normalizeHeadline(r.title), link: safeHttpUrl(r.link), image: safeHttpUrl(extractImage(it)) };
        return item.title && item.link && item.publishedAt ? [item] : [];
      } catch {
        return [];
      }
    });

  let items = [];
  if (doc.rss?.channel) {
    const channel = Array.isArray(doc.rss.channel) ? doc.rss.channel[0] : doc.rss.channel;
    items = each(list(channel?.item), (it) => ({
      title: clean(it.title, MAX_TITLE),
      link: text(it.link),
      summary: clean(it.description ?? it['content:encoded'], MAX_SUMMARY),
      publishedAt: feedDate(it.pubDate ?? it['dc:date'], now),
      ...(it.source !== undefined && { publisher: clean(it.source, 80) }), // Google News names the outlet here
    }));
  } else if (doc.feed?.entry) {
    items = each(list(doc.feed.entry), (it) => ({
      title: clean(it.title, MAX_TITLE),
      link: atomLink(it),
      summary: clean(it.summary ?? it.content, MAX_SUMMARY),
      publishedAt: feedDate(it.published ?? it.updated, now),
    }));
  } else if (doc['rdf:RDF']?.item) {
    items = each(list(doc['rdf:RDF'].item), (it) => ({
      title: clean(it.title, MAX_TITLE),
      link: text(it.link),
      summary: clean(it.description, MAX_SUMMARY),
      publishedAt: feedDate(it['dc:date'], now),
    }));
  }
  return maxItems > 0 ? items.slice(0, maxItems) : items;
}

/**
 * Fetch one registry source: its primary URL, then each `altUrls` entry until
 * one yields items. Throws the first error only if every URL fails, so a source
 * with a working fallback is reported as healthy. Applies the source's
 * `maxItems`, and its Google-News-style cleanups (`stripSource`, `noSummary`).
 */
export async function fetchSourceFeed(source, opts = {}) {
  const urls = [source.url, ...(source.altUrls || [])];
  let firstError = null;
  for (let i = 0; i < urls.length; i++) {
    if (opts.signal?.aborted) break;
    try {
      const items = await fetchFeed(urls[i], { ...opts, maxItems: source.maxItems || 0 });
      if (items.length === 0 && i < urls.length - 1) continue;
      return items.map((it) => ({
        ...it,
        title: source.stripSource ? stripTrailingSource(it.title, source.stripSource) : it.title,
        summary: source.noSummary ? '' : it.summary,
      }));
    } catch (err) {
      firstError ??= err;
    }
  }
  if (firstError) throw firstError;
  return [];
}
