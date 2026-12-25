/**
 * The alert feed: what GET /api/alerts serves and the push dispatcher polls.
 *
 * Gathers both editions (cached by getEditionBrief), runs story detection,
 * peeks the stored story intelligence for `why` WITHOUT generating any (alerts
 * never cost a model call), adds live-price alerts, merges, sorts and caps.
 * Every source is failure tolerant: a dead edition or quote feed shrinks the
 * feed, it never breaks it.
 *
 * Collaborators are injectable (`deps`) so the tests run without Next's `@/`
 * alias or the network; the defaults are loaded lazily on first use.
 */

import { detectStoryAlerts, dedupeAlerts, compareAlerts } from './detect.mjs';
import { detectMarketAlerts } from './market.mjs';

export const FEED = {
  maxAlerts: 12,
  editionBudgetMs: 8000,
  freshBudgetMs: 25_000, // the scheduled run waits for a full rebuild
  quoteBudgetMs: 4000,
  quoteTtlMs: 2 * 60_000,
  quoteStaleMs: 30 * 60_000,
  intelBudgetMs: 1500,
};

const EDITIONS = ['geopolitics', 'finance'];

function withTimeout(promise, ms, fallback = null) {
  let timer;
  const t = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([Promise.resolve(promise).catch(() => fallback), t]).finally(() => clearTimeout(timer));
}

let defaults = null;
async function loadDefaults() {
  if (defaults) return defaults;
  const [ingest, extract, cluster, markets, impact, push] = await Promise.all([
    import('../ingest.js'),
    import('../intelligence/extract.mjs'),
    import('../intelligence/cluster.mjs'),
    import('../markets.mjs'),
    import('../intelligence/impact.mjs'),
    import('./push-server.mjs'),
  ]);
  defaults = {
    getBrief: (edition, opts) => ingest.getEditionBrief(edition, opts),
    getQuotes: () => markets.getAssetQuotes(impact.ASSETS),
    // Stored AI analysis only, and only when it matches the cluster as it is now.
    peekIntel: async (c) => {
      const stored = await extract.getIntelForCluster(c, { allowGenerate: false });
      if (!stored || stored.mode !== 'ai' || stored.version !== cluster.clusterVersion(c)) return null;
      return stored.intel || null;
    },
    pushStatus: () => push.pushStatus(),
  };
  return defaults;
}

const quoteCache = { at: 0, pairs: null };

/** Live quotes, cached 2 min, 4 s budget; falls back to the last good set (<= 30 min old) or nothing. */
export async function quotesWithBudget(getQuotes, now = Date.now(), { cache = quoteCache } = {}) {
  if (cache.pairs && now - cache.at < FEED.quoteTtlMs) return cache.pairs;
  const pairs = await withTimeout(getQuotes(), FEED.quoteBudgetMs, null);
  if (Array.isArray(pairs) && pairs.some(([, q]) => q)) {
    cache.at = now;
    cache.pairs = pairs;
    return pairs;
  }
  return cache.pairs && now - cache.at < FEED.quoteStaleMs ? cache.pairs : [];
}

/** Count alerts by tier, for telemetry and tests. */
export function tierCounts(alerts) {
  const n = { count: alerts.length, critical: 0, breaking: 0, notable: 0 };
  for (const a of alerts) n[a.tier] = (n[a.tier] || 0) + 1;
  return n;
}

/**
 * @param {{now?:number, editions?:string[], deps?:object, fresh?:boolean}} [opts] `fresh`: wait for
 *   current news instead of accepting a stale brief (the scheduled dispatch)
 * @returns {Promise<{generatedAt:number, alerts:object[], push:{available:boolean, publicKey?:string}}>}
 */
export async function buildAlertFeed({ now = Date.now(), editions = EDITIONS, deps, fresh = false } = {}) {
  // Supplied deps replace the defaults wholesale (tests); otherwise load the real ones lazily.
  const d = deps || (await loadDefaults().catch(() => ({})));
  const eds = editions.filter((e) => EDITIONS.includes(e));

  const briefs = await Promise.all(eds.map((ed) => withTimeout(d.getBrief?.(ed, { fresh }), fresh ? FEED.freshBudgetMs : FEED.editionBudgetMs, null)));
  const clusters = [];
  briefs.forEach((b, i) => {
    for (const c of b?.clusters || []) clusters.push(c.edition ? c : { ...c, edition: eds[i] });
  });

  // Pass 1 finds the candidates; their stored intelligence (if any) is then peeked for `why`.
  const first = detectStoryAlerts(clusters, { now });
  const byId = new Map(clusters.map((c) => [c.id, c]));
  const intel = new Map();
  if (d.peekIntel && first.length) {
    await withTimeout(
      Promise.all(
        first.map(async (a) => {
          const c = byId.get(a.clusterId);
          const got = c ? await d.peekIntel(c).catch(() => null) : null;
          if (got) intel.set(a.clusterId, got);
        })
      ),
      FEED.intelBudgetMs,
      null
    );
  }
  const stories = intel.size ? detectStoryAlerts(clusters, { now, intelFor: (c) => intel.get(c.id) || null }) : first;

  let markets = [];
  if (d.getQuotes) {
    const pairs = await quotesWithBudget(d.getQuotes, now, { cache: d.quoteCache || quoteCache });
    markets = detectMarketAlerts(pairs, { now });
  }

  const alerts = dedupeAlerts([...stories, ...markets]).sort(compareAlerts).slice(0, FEED.maxAlerts);
  const push = d.pushStatus ? await withTimeout(d.pushStatus(), 3000, { available: false }) : { available: false };
  return { generatedAt: now, alerts, push: push?.available ? { available: true, publicKey: push.publicKey } : { available: false } };
}
