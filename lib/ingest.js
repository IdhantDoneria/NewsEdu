/**
 * Shared ingestion entry point for The Meridian Brief.
 *
 * The ranking pipeline itself lives in lib/ingestion/ (build.mjs orchestrates,
 * pipeline.mjs holds the pure stages) so it can be tested offline. This module
 * adds what must be stateful: the per-edition cache with stale-while-revalidate,
 * coalescing of concurrent builds, stable cluster identity across rebuilds,
 * the fire-and-forget archive snapshot and ingest telemetry.
 *
 * It also decides what readers see when the wire is down. A build that comes
 * back empty, or with most of its sources missing, never replaces a good
 * edition: the last good one is kept for a day and served marked `stale`. And a
 * story that drops out of the ranking can still be opened (lib/dropped.mjs).
 *
 * /api/news remains a thin wrapper around getEditionBrief(); the payload is
 * backward compatible (new optional fields only: rankScore, region, stats, stale).
 */

import { buildBrief } from './ingestion/build.mjs';
import { packBrief, unpackBrief } from './ingestion/pack.mjs';
import { dropStories, fileDropped, findDropped, matchesId, _resetDropped } from './dropped.mjs';
import { clusterSummary } from './intelligence/cluster.mjs';
import { keepAlive } from './keepalive.mjs';
import { kvAvailable, kvGet, kvSet } from './store/kv.mjs';
import { archiveBrief } from './archive.mjs';
import { recordEvent } from './telemetry.mjs';

// Per-edition in-memory cache so a burst of clients doesn't hammer the feeds.
const cache = new Map(); // edition -> { at, payload }
const CACHE_TTL_MS = 5 * 60_000; // fresh: served as is
const STALE_MAX_MS = 30 * 60_000; // served at once while a rebuild runs behind it
const LAST_GOOD_MS = 24 * 3600_000; // kept for when the feeds are down
const PATIENCE_MS = 6_000; // how long a reader waits for a rebuild when an older edition exists
const FORCE_PATIENCE_MS = 12_000; // the same, for someone who pressed Refresh
const FORCE_GAP_MS = 2 * 60_000; // Refresh rebuilds at most this often, however many people press it
const RETRY_MS = 45_000; // pause after a failed build, so an outage is not hammered

const failures = new Map(); // edition -> { at, payload } of the last failed build

// Coalesce concurrent cold-cache requests into one feed pass.
const inflight = new Map(); // edition -> Promise<payload>

// Compact previous clusters ({ id, articleIds, aliases }) used to keep story
// ids stable across rebuilds. Memory first; a KV snapshot survives cold starts
// and is shared across instances when KV is configured.
const identityMem = new Map(); // edition -> compact[]
const IDENTITY_TTL_SEC = 24 * 3600;
const identityKey = (ed) => `identity:${ed}`;

function compactClusters(clusters) {
  return (clusters || []).map((c) => ({
    id: c.id,
    articleIds: c.articleIds || [],
    aliases: c.aliases || [],
  }));
}

async function loadPrevClusters(ed) {
  const prev = new Map();
  const add = (list) => {
    for (const c of list || []) if (c?.id && !prev.has(c.id)) prev.set(c.id, c);
  };
  const last = cache.get(ed)?.payload;
  add(compactClusters(last?.clusters));
  add(compactClusters(last?.dropped)); // a story that returns gets its id back
  add(identityMem.get(ed));
  if (kvAvailable()) {
    const stored = await kvGet(identityKey(ed));
    if (Array.isArray(stored)) add(stored);
  }
  return [...prev.values()];
}

function saveIdentity(ed, clusters) {
  const compact = compactClusters(clusters);
  identityMem.set(ed, compact);
  if (kvAvailable()) keepAlive(kvSet(identityKey(ed), compact, { ttlSec: IDENTITY_TTL_SEC }).catch(() => {}));
}

// The last built brief, shared between instances: a cold start then opens with
// the current news instead of fetching ~58 feeds first.
const briefKey = (ed) => `brief:${ed}`;
const sharedInflight = new Map(); // edition -> Promise<cached|undefined>

/** Adopt the shared brief if it is newer than ours. Resolves to the best cache entry we then hold. */
function loadShared(ed) {
  if (!kvAvailable()) return Promise.resolve(cache.get(ed));
  if (!sharedInflight.has(ed)) {
    const p = kvGet(briefKey(ed))
      .then((packed) => {
        const payload = unpackBrief(packed);
        if (payload?.articles.length && payload.generatedAt > (cache.get(ed)?.at || 0)) {
          cache.set(ed, { at: payload.generatedAt, payload });
        }
      })
      .catch(() => {})
      .then(() => cache.get(ed))
      .finally(() => sharedInflight.delete(ed));
    sharedInflight.set(ed, p);
  }
  return sharedInflight.get(ed);
}

async function build(ed, quick) {
  const prevClusters = await loadPrevClusters(ed);
  return buildBrief(ed, { prevClusters, quick });
}

const feedsUp = (payload) => (payload.feeds || []).filter((f) => f.ok).length;

/** True when a build should not replace `last`: nothing came back, or most sources were missing. */
export function isDegraded(next, last, now = Date.now()) {
  if (!next?.articles?.length) return true;
  // Compared with an edition from the last 3 hours; anything older loses to whatever is new.
  if (!last?.articles?.length || now - last.generatedAt > 3 * 3600_000) return false;
  return feedsUp(next) < feedsUp(last) * 0.4 && next.articles.length < last.articles.length * 0.5;
}

const asStale = (c) => ({ ...c.payload, stale: true });
const ageOf = (c) => (c ? Date.now() - c.at : Infinity);
const emptyBrief = (ed) => ({ edition: ed, generatedAt: Date.now(), noiseFloor: 0, feeds: [], articles: [], clusters: [], stats: {} });

/** File a finished build and return what readers should get: the build, or the last good edition. */
function settle(ed, payload, ms) {
  recordEvent('ingest', {
    edition: ed,
    ms,
    articles: payload.articles.length,
    clusters: payload.clusters.length,
    feedsOk: feedsUp(payload),
    feedsFailed: payload.feeds.length - feedsUp(payload),
  });
  const last = ageOf(cache.get(ed)) < LAST_GOOD_MS ? cache.get(ed) : null;
  if (isDegraded(payload, last?.payload)) {
    console.error(`[ingest] ${ed}: only ${feedsUp(payload)}/${payload.feeds.length} sources and ${payload.articles.length} stories; ${last ? 'keeping the last good edition' : 'no earlier edition to fall back on'}`);
    const served = last ? asStale(last) : payload;
    failures.set(ed, { at: Date.now(), payload: served });
    return served;
  }
  failures.delete(ed);
  payload.dropped = dropStories(last?.payload, payload);
  cache.set(ed, { at: payload.generatedAt, payload });
  saveIdentity(ed, payload.clusters);
  // Fire and forget: none of this may delay or fail the response.
  keepAlive(
    fileDropped(ed, payload.dropped)
      .then(() => kvAvailable() && kvSet(briefKey(ed), packBrief(payload), { ttlSec: LAST_GOOD_MS / 1000 }))
      .catch(() => {})
  );
  keepAlive(archiveBrief(ed, payload).catch(() => {}));
  return payload;
}

/** Start a build, or join the one already running. Never rejects. */
function startBuild(ed, { quick = false } = {}) {
  if (inflight.has(ed)) return inflight.get(ed);
  const t0 = Date.now();
  const p = build(ed, quick)
    .catch((err) => {
      console.error(`[ingest] ${ed} build failed: ${String(err?.message || err).slice(0, 200)}`);
      return emptyBrief(ed);
    })
    .then((payload) => settle(ed, payload, Date.now() - t0))
    .finally(() => inflight.delete(ed));
  inflight.set(ed, p);
  return p;
}

/**
 * The ranked brief for an edition. "Cached" means this instance's copy or the
 * shared one, whichever is newer.
 *
 *   under 5 minutes old   returned as is
 *   under 30 minutes      returned at once, rebuilt in the background
 *   older, up to a day    a rebuild gets a few seconds; if it is slow or fails,
 *                         the old edition is returned with `stale: true`
 *   nothing cached        waits for the build, but not for its slowest sources
 *
 * `force` (the Refresh button) skips the 5-minute rule but rebuilds at most every
 * two minutes. `fresh` (the alert check) waits for the rebuild to finish.
 * Never rejects; with nothing to show, `articles` is empty.
 */
export async function getEditionBrief(edition, { force = false, fresh = false } = {}) {
  const ed = edition === 'finance' ? 'finance' : 'geopolitics';
  const maxAge = force ? FORCE_GAP_MS : CACHE_TTL_MS;

  let cached = cache.get(ed);
  if (ageOf(cached) >= maxAge && !inflight.has(ed)) cached = await loadShared(ed);
  if (ageOf(cached) < maxAge) return cached.payload;
  if (ageOf(cached) >= LAST_GOOD_MS) cached = null;

  // The last try failed moments ago: serve what there is instead of making
  // every reader wait for another attempt.
  const failed = failures.get(ed);
  if (failed && Date.now() - failed.at < RETRY_MS) return cached ? asStale(cached) : failed.payload;

  const building = startBuild(ed, { quick: !cached && !fresh });
  if (!cached || fresh) return building;
  keepAlive(building);
  if (!force && ageOf(cached) < STALE_MAX_MS) return cached.payload;

  let timer;
  const patience = new Promise((resolve) => {
    timer = setTimeout(() => resolve(asStale(cached)), force ? FORCE_PATIENCE_MS : PATIENCE_MS);
  });
  return Promise.race([building, patience]).finally(() => clearTimeout(timer));
}

/** Full cluster objects (with member article refs) for an edition. */
export async function getEditionClusters(edition, opts = {}) {
  const brief = await getEditionBrief(edition, opts);
  return { generatedAt: brief.generatedAt, clusters: brief.clusters || [] };
}

// The shared identity snapshot, re-read at most every 5 minutes: a crawler asking
// for expired stories must not turn into one metered store read per request.
const identityShared = new Map(); // edition -> { at, list }
async function sharedIdentity(ed) {
  if (!kvAvailable()) return [];
  const hit = identityShared.get(ed);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.list;
  const stored = await kvGet(identityKey(ed));
  const list = Array.isArray(stored) ? stored : [];
  identityShared.set(ed, { at: Date.now(), list });
  return list;
}

const isStoryId = (id) => typeof id === 'string' && /^[\w-]{1,64}$/.test(id);

/** The listed story that holds at least half of these articles, or null. */
function holderOf(articleIds, clusters) {
  if (!articleIds?.length) return null;
  const want = new Set(articleIds);
  let best = null;
  let bestShare = 0;
  for (const c of clusters) {
    const share = c.articleIds.filter((a) => want.has(a)).length / want.size;
    if (share > bestShare) {
      best = c;
      bestShare = share;
    }
  }
  return bestShare >= 0.5 ? best : null;
}

/**
 * Locate one story by id, in the requested edition first, then the other:
 *   1. listed now under this id, or under one that inherited it;
 *   2. re-keyed since the link was shared: the identity snapshot knows which
 *      articles the id covered, and the listed story holding most of them is it;
 *   3. dropped out of the ranking: the story as it last was, unless it lives on
 *      inside a listed one.
 */
export async function findClusterById(id, editionHint) {
  if (!isStoryId(id)) return null;
  const order =
    editionHint === 'finance' ? ['finance', 'geopolitics'] : ['geopolitics', 'finance'];
  const loads = order.map((ed) => getEditionBrief(ed)); // both at once; they never reject
  for (const load of loads) {
    const hit = (await load).clusters.find((c) => matchesId(c, id));
    if (hit) return hit;
  }
  for (const [i, ed] of order.entries()) {
    const { clusters, dropped } = await loads[i];
    const known = [...(identityMem.get(ed) || []), ...(await sharedIdentity(ed))].find((c) => c && matchesId(c, id));
    const now = holderOf(known?.articleIds, clusters);
    if (now) return now;
    const old = await findDropped(ed, dropped, id);
    if (old) return holderOf(old.articleIds, clusters) || old;
  }
  return null;
}

/**
 * After findClusterById() found nothing: is the story really gone? Not while an
 * edition could not be loaded, because it may still be in there.
 */
export function isGone(id) {
  return !isStoryId(id) || ['geopolitics', 'finance'].every((ed) => ageOf(cache.get(ed)) < LAST_GOOD_MS);
}

export { clusterSummary };

/** Forget everything this instance holds (tests). */
export function _resetIngest() {
  for (const m of [cache, inflight, identityMem, identityShared, sharedInflight, failures]) m.clear();
  _resetDropped();
}
