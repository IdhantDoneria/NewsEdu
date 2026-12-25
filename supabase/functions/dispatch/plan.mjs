/**
 * The dispatcher's decisions, as pure functions so they can be tested without
 * a database or a push service: which alerts are still worth sending, which
 * subscriptions get which alert, and the per-subscription caps.
 *
 * index.ts does the I/O (Postgres, the feed, the push services) around this.
 */

import { shouldNotify, normalizePrefs } from './match.mjs';

const HOUR = 3_600_000;

export const PLAN = {
  maxStoryAgeMs: 4 * HOUR, // an alert first seen longer ago is history, not news
  maxMarketAgeMs: 10 * HOUR,
  renotifyScoreRise: 15, // a story re-notifies only if its score rose by this much ...
  renotifyAfterMs: 6 * HOUR, // ... and this long passed since the last push of it
  maxPerRunPerSub: 2, // never burst more than this at one reader in a single run
  maxFeedAlerts: 24,
  maxSendsPerRun: 250, // Edge Functions have a small CPU budget (one push is a few ms of crypto); the rest goes out next run
};

/** Keep only well-formed alerts, strongest first, one per id, no stale ones. */
export function selectAlerts(feed, now) {
  const list = Array.isArray(feed?.alerts) ? feed.alerts : [];
  const seen = new Set();
  const out = [];
  for (const a of list) {
    if (!a || typeof a.id !== 'string' || !a.id || a.id.length > 80 || seen.has(a.id)) continue;
    if (!['critical', 'breaking', 'notable'].includes(a.tier)) continue;
    if (!Number.isFinite(a.score) || typeof a.title !== 'string' || !a.title.trim()) continue;
    const first = Number.isFinite(a.firstSeenAt) ? a.firstSeenAt : now;
    const limit = a.kind === 'market' ? PLAN.maxMarketAgeMs : PLAN.maxStoryAgeMs;
    if (now - first > limit) continue;
    seen.add(a.id);
    out.push(a);
  }
  return out.sort((x, y) => y.score - x.score || (x.id < y.id ? -1 : 1)).slice(0, PLAN.maxFeedAlerts);
}

/** Has a story escalated enough, and rested long enough, to be pushed again? */
export function renotifyDue(prev, alert, now) {
  if (!prev) return true;
  return alert.score >= (prev.score ?? 0) + PLAN.renotifyScoreRise && now - prev.sentAt >= PLAN.renotifyAfterMs;
}

/** The notification the service worker receives (contract: docs/alerts-design.md). */
export function payloadFor(alert, now, extra = {}) {
  return {
    id: alert.id,
    tier: alert.tier,
    title: String(alert.title).slice(0, 140),
    body: String(alert.why || (alert.reasons || []).join(' · ') || '').slice(0, 160),
    url: typeof alert.url === 'string' && alert.url.startsWith('/') ? alert.url : '/',
    tag: alert.id,
    ts: now,
    ...extra,
  };
}

/**
 * What to send one subscription now.
 *
 * @param {{sub:{prefs?:object, tz_offset?:number, paused_until?:number|null}, alerts:object[], history:Map<string,{sentAt:number,score:number}>,
 *          sentLast24h:number, now:number, interests?:string[]}} input
 * @returns {{send:{alert:object, reason:string}[], skipped:Record<string,number>}}
 */
export function planForSubscription({ sub, alerts, history, sentLast24h, now, interests = [] }) {
  const prefs = normalizePrefs({ tzOffset: sub.tz_offset, ...(sub.prefs || {}) });
  if (sub.paused_until && sub.paused_until > prefs.pausedUntil) prefs.pausedUntil = sub.paused_until;
  const send = [];
  const skipped = {};
  const skip = (why) => {
    skipped[why] = (skipped[why] || 0) + 1;
  };
  let sent = sentLast24h;
  for (const alert of alerts) {
    const prev = history.get(alert.id);
    if (prev && !renotifyDue(prev, alert, now)) {
      skip('already-sent');
      continue;
    }
    if (send.length >= PLAN.maxPerRunPerSub) {
      skip('run-cap');
      continue;
    }
    const d = shouldNotify({ alert, prefs, now, sentLast24h: sent, interests });
    if (!d.notify) {
      skip(d.reason);
      continue;
    }
    send.push({ alert, reason: d.reason });
    if (alert.tier !== 'critical') sent++; // critical alerts do not count against the daily cap
  }
  return { send, skipped };
}

/**
 * Plan one dispatch run.
 *
 * @param {{alerts:object[], subs:object[], deliveries:{sub_id:number, alert_id:string, sent_at:number, score:number}[], now:number}} input
 *   `subs` are active rows; `deliveries` are the rows from the last 24 h.
 * @returns {{jobs:{sub:object, alert:object, reason:string}[], skipped:Record<string,number>}}
 */
export function planDispatch({ alerts, subs, deliveries, now }) {
  const bySub = new Map();
  for (const d of deliveries) {
    if (!bySub.has(d.sub_id)) bySub.set(d.sub_id, []);
    bySub.get(d.sub_id).push(d);
  }
  const jobs = [];
  const skipped = {};
  for (const sub of subs) {
    const rows = bySub.get(sub.id) || [];
    const history = new Map(rows.map((r) => [r.alert_id, { sentAt: r.sent_at, score: r.score }]));
    const plan = planForSubscription({ sub, alerts, history, sentLast24h: rows.filter((r) => r.tier !== 'critical').length, now });
    for (const j of plan.send) jobs.push({ sub, alert: j.alert, reason: j.reason });
    for (const [k, v] of Object.entries(plan.skipped)) skipped[k] = (skipped[k] || 0) + v;
  }
  return { jobs, skipped };
}

/** Most urgent first (critical, then score), cut to what one run may send. */
export function capJobs(jobs, max = PLAN.maxSendsPerRun) {
  const rank = { critical: 3, breaking: 2, notable: 1 };
  const ordered = [...jobs].sort((a, b) => (rank[b.alert.tier] || 0) - (rank[a.alert.tier] || 0) || b.alert.score - a.alert.score || a.sub.id - b.sub.id);
  return { jobs: ordered.slice(0, max), deferred: Math.max(0, ordered.length - max) };
}

/** Split `list` into batches of `size` (the dispatcher sends 10 at a time). */
export function batches(list, size = 10) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/** Subscription health after a send attempt: remove when gone, deactivate after 5 straight failures. */
export function nextHealth(sub, result) {
  if (result.ok) return { failures: 0, active: true };
  if (result.gone) return { failures: (sub.failures || 0) + 1, active: false };
  const failures = (sub.failures || 0) + 1;
  return { failures, active: failures < 5 };
}
