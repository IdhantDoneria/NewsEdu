/**
 * Server side of background Web Push: who is subscribed, and sending to them.
 *
 * Everything lives in the Meridian Store (lib/store/kv.mjs):
 *   push:vapid        the site's VAPID key pair, minted on first use
 *   push:subs:<n>     hash of subscriptions, sharded by id
 *   push:sent:<n>     hash of what each subscription got in the last 24 h, plus health
 *   push:run          when the last dispatch ran and what it did
 *
 * The store's keyless driver may evict entries, so each reader's browser holds
 * the master copy of its own subscription and re-registers it on a visit
 * (lib/client/alerts.js reconcilePush). Losing an entry costs a reader their
 * background alerts until their next visit, never anything permanent.
 *
 * GET /api/alerts/tick calls runDispatch on a schedule. Nothing here throws:
 * calls resolve to `{ ok, status?, error?, ... }`.
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import { kvAvailable, kvGet, kvSet, kvHGetAll, kvHSet, kvHDel } from '../store/kv.mjs';
import { normalizePrefs } from './match.mjs';
import { batches, capJobs, nextHealth, payloadFor, planDispatch, selectAlerts } from './plan.mjs';
import { generateVapidKeys, sendPush } from './webpush.mjs';

const SHARDS = 8;
const MAX_SUBSCRIPTIONS = 2000;
const DAY_MS = 24 * 3_600_000;
const KEY_TTL_MS = 10 * 60_000;
const TEST_COOLDOWN_MS = 60_000;
const SEND_TIMEOUT_MS = 8000;
/** Runs closer together than this are skipped, so the public tick URL cannot be used to burn compute. */
export const MIN_RUN_GAP_MS = 8 * 60_000;

/** Real push services only (anything else would let a client aim our dispatcher at arbitrary URLs). */
const ENDPOINT_HOSTS = [
  /^fcm\.googleapis\.com$/, // Chrome, Edge, Brave, Opera, Samsung Internet (FCM)
  /^(?:[a-z0-9-]+\.)+push\.services\.mozilla\.com$/, // Firefox (updates.push.services.mozilla.com)
  /^(?:[a-z0-9-]+\.)+notify\.windows\.com$/, // WNS (wns2-*.notify.windows.com)
  /^(?:[a-z0-9-]+\.)*web\.push\.apple\.com$/, // Safari / iOS web push
];

const MAX_ENDPOINT = 1000;
const B64URL = /^[A-Za-z0-9_-]+$/;

/** `https://host/path` on the allow-list, no credentials, default port. Returns the URL string or null. */
export function validEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length > MAX_ENDPOINT || /\s/.test(endpoint)) return null;
  let u;
  try {
    u = new URL(endpoint);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return null;
  if (!ENDPOINT_HOSTS.some((re) => re.test(u.hostname))) return null;
  if (u.pathname.length < 2 && !u.search) return null;
  return endpoint;
}

/** p256dh: 65-byte uncompressed point (87 base64url chars). */
export const validP256dh = (v) => typeof v === 'string' && B64URL.test(v) && v.length >= 86 && v.length <= 88;
/** auth: 16-byte secret (22 base64url chars). */
export const validAuth = (v) => typeof v === 'string' && B64URL.test(v) && v.length >= 22 && v.length <= 24;

/**
 * Validate a browser `PushSubscription.toJSON()` and return the parts we store.
 * @returns {{endpoint:string, p256dh:string, auth:string}|null}
 */
export function parseSubscription(sub) {
  if (!sub || typeof sub !== 'object') return null;
  const endpoint = validEndpoint(sub.endpoint);
  const p256dh = sub.keys?.p256dh;
  const auth = sub.keys?.auth;
  if (!endpoint || !validP256dh(p256dh) || !validAuth(auth)) return null;
  return { endpoint, p256dh, auth };
}

/* --------------------------------- config --------------------------------- */

/** Push needs a store every server instance can see. `ALERTS_PUSH=0` switches it off. */
export const pushAvailable = (env = process.env) => env.ALERTS_PUSH !== '0' && kvAvailable();

const OFF = { ok: false, status: 503, error: 'push-not-configured' };
const BAD_SUB = { ok: false, status: 400, error: 'invalid-subscription' };

/** VAPID wants a contact for the sender: the site itself. */
function vapidSubject(env = process.env) {
  const host = env.VERCEL_PROJECT_PRODUCTION_URL;
  return host ? `https://${host}` : 'https://news-edu-doneriaidhant-4248s-projects.vercel.app';
}

/* -------------------------------- VAPID key ------------------------------- */

const VAPID_KEY = 'push:vapid';
let keyCache = { at: 0, keys: null };
let minting = null;

/** Test hook: forget the key this instance holds. */
export function resetPushCache() {
  keyCache = { at: 0, keys: null };
  minting = null;
}

const validKeys = (k) => Boolean(k && validP256dh(k.publicKey) && k.privateJwk?.d);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * The site's key pair. Replacing it silences every existing subscription until
 * its reader's next visit, so a missing key is looked for repeatedly, and
 * restored from this instance's memory if it has one, before a new one is made.
 */
async function vapidKeys() {
  if (keyCache.keys && Date.now() - keyCache.at < KEY_TTL_MS) return keyCache.keys;
  if (minting) return minting;
  minting = (async () => {
    for (let i = 0; i < 4; i++) {
      const stored = await kvGet(VAPID_KEY);
      if (validKeys(stored)) return stored;
      await pause(120 * (i + 1));
    }
    const keys = keyCache.keys || (await generateVapidKeys());
    if (!(await kvSet(VAPID_KEY, keys))) return null;
    // Two instances may mint at once: after a moment, both use whichever write won.
    await pause(300);
    const winner = await kvGet(VAPID_KEY);
    return validKeys(winner) ? winner : keys;
  })()
    .catch(() => null)
    .then((keys) => {
      if (keys) keyCache = { at: Date.now(), keys };
      return keys;
    })
    .finally(() => {
      minting = null;
    });
  return minting;
}

export async function pushVapidPublic() {
  if (!pushAvailable()) return OFF;
  const keys = await vapidKeys();
  return keys ? { ok: true, status: 200, publicKey: keys.publicKey } : { ok: false, status: 503, error: 'push-not-ready' };
}

/** What the feed advertises to browsers. */
export async function pushStatus() {
  const r = await pushVapidPublic();
  return r.ok ? { available: true, publicKey: r.publicKey } : { available: false };
}

/* ------------------------------ subscriptions ------------------------------ */

export const subscriptionId = (endpoint) => createHash('sha256').update(endpoint).digest('hex').slice(0, 32);
const shardOf = (id) => parseInt(id.slice(0, 2), 16) % SHARDS;
const subsKey = (n) => `push:subs:${n}`;
const sentKey = (n) => `push:sent:${n}`;
const everyShard = Array.from({ length: SHARDS }, (_, i) => i);

function sameSecret(a, b) {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  return x.length === y.length && timingSafeEqual(x, y);
}

async function readAll(keyOf) {
  return Object.assign({}, ...(await Promise.all(everyShard.map((n) => kvHGetAll(keyOf(n))))));
}

/** The stored record for a caller who knows its `auth` secret, or an error result. */
async function owned(endpoint, auth) {
  if (!validEndpoint(endpoint) || !validAuth(auth)) return { error: BAD_SUB };
  const id = subscriptionId(endpoint);
  const sub = (await kvHGetAll(subsKey(shardOf(id))))[id];
  if (!sub) return { error: { ok: false, status: 404, error: 'not-found' } };
  if (!sameSecret(sub.auth, auth)) return { error: { ok: false, status: 403, error: 'forbidden' } };
  return { id, sub };
}

/** Add or refresh a subscription. Unchanged records are not rewritten, so browsers can re-register freely. */
export async function pushSubscribe({ subscription, prefs }) {
  if (!pushAvailable()) return OFF;
  const parts = parseSubscription(subscription);
  if (!parts) return BAD_SUB;
  const id = subscriptionId(parts.endpoint);
  const key = subsKey(shardOf(id));
  const shard = await kvHGetAll(key);
  const old = shard[id];
  if (old && !sameSecret(old.auth, parts.auth)) return { ok: false, status: 403, error: 'forbidden' };
  if (!old && Object.keys(shard).length >= MAX_SUBSCRIPTIONS / SHARDS) return { ok: false, status: 503, error: 'push-at-capacity' };
  // The service worker re-subscribes without prefs (it cannot read them): keep the stored ones.
  const next = { ...parts, prefs: normalizePrefs(prefs || old?.prefs), at: old?.at || Date.now() };
  if (old && JSON.stringify(old) === JSON.stringify(next)) return { ok: true, status: 200 };
  return (await kvHSet(key, { [id]: next })) ? { ok: true, status: 200 } : { ok: false, status: 502, error: 'push-backend-error' };
}

export async function pushUpdatePrefs({ endpoint, auth, prefs }) {
  if (!pushAvailable()) return OFF;
  const { id, sub, error } = await owned(endpoint, auth);
  if (error) return error;
  await kvHSet(subsKey(shardOf(id)), { [id]: { ...sub, prefs: normalizePrefs(prefs) } });
  return { ok: true, status: 200 };
}

export async function pushUnsubscribe({ endpoint, auth }) {
  if (!pushAvailable()) return OFF;
  const { id, error } = await owned(endpoint, auth);
  if (error) return error.status === 404 ? { ok: true, status: 200, removed: false } : error;
  await drop([id]);
  return { ok: true, status: 200, removed: true };
}

async function drop(ids) {
  await Promise.all(
    everyShard.map(async (n) => {
      const mine = ids.filter((id) => shardOf(id) === n);
      if (mine.length) await Promise.all([kvHDel(subsKey(n), mine), kvHDel(sentKey(n), mine)]);
    })
  );
}

/* ---------------------------------- sending --------------------------------- */

const ttlFor = (tier) => (tier === 'critical' ? 4 * 3600 : tier === 'breaking' ? 2 * 3600 : 3600);

function send(sub, payload, keys, { ttl, urgency = 'normal', deps = {} }) {
  return (deps.send || sendPush)({
    subscription: { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
    payload,
    vapid: { ...keys, subject: vapidSubject() },
    ttl,
    urgency,
    timeoutMs: SEND_TIMEOUT_MS,
  }).catch(() => ({ ok: false, status: 0, gone: false }));
}

/** Send one sample alert to the caller's own subscription, at most once a minute. */
export async function pushTest({ endpoint, auth }, deps) {
  if (!pushAvailable()) return OFF;
  const { id, sub, error } = await owned(endpoint, auth);
  if (error) return error;
  const keys = await vapidKeys();
  if (!keys) return { ok: false, status: 503, error: 'push-not-ready' };
  const now = Date.now();
  const state = (await kvHGetAll(sentKey(shardOf(id))))[id] || {};
  if (state.test && now - state.test < TEST_COOLDOWN_MS) return { ok: false, status: 429, error: 'rate-limited' };
  await kvHSet(sentKey(shardOf(id)), { [id]: { ...state, test: now } });
  const payload = {
    id: `test-${now}`,
    tier: 'notable',
    title: 'Meridian Alerts are on',
    body: 'This is a test. Real alerts only come when something important, new or unexpected happens.',
    url: '/alerts',
    tag: 'meridian-test',
    ts: now,
    test: true,
  };
  const r = await send(sub, payload, keys, { ttl: 300, urgency: 'high', deps });
  if (r.ok) return { ok: true, status: 200 };
  if (r.gone) {
    await drop([id]);
    return { ok: false, status: 410, error: 'subscription-expired' };
  }
  return { ok: false, status: 502, error: 'push-send-failed' };
}

/* --------------------------------- dispatch --------------------------------- */

const RUN_KEY = 'push:run';
const SCHEDULE_KEY = 'push:scheduled';

/** The feed built from news no older than its cache window; also what keeps the archive and shared brief filled. */
async function freshFeed(now) {
  const { buildAlertFeed } = await import('./feed.mjs');
  return buildAlertFeed({ now, fresh: true });
}

/**
 * One scheduled run: build the feed, decide who gets what (plan.mjs), send,
 * and remember it. Returns a summary with counts only, plus `lastScheduled`:
 * when the scheduler (not a person) last called, even if that run was skipped.
 */
export async function runDispatch({ now = Date.now(), scheduled = false, deps = {} } = {}) {
  const lastScheduled = scheduled ? now : (await kvGet(SCHEDULE_KEY)) || null;
  if (scheduled) await kvSet(SCHEDULE_KEY, now);
  const last = await kvGet(RUN_KEY);
  if (last?.at && now - last.at < MIN_RUN_GAP_MS) return { ok: true, skipped: 'recent', last, lastScheduled };
  await kvSet(RUN_KEY, { ...last, at: now }); // claim the slot before the slow part

  const feed = await (deps.feed || freshFeed)(now);
  const alerts = selectAlerts(feed, now);
  const summary = { at: now, alerts: alerts.length, subscriptions: 0, sent: 0, failed: 0, removed: 0, deferred: 0 };

  if (pushAvailable()) {
    // Every shard is read on every run, which also keeps them warm in the store.
    const [subs, states, keys] = await Promise.all([readAll(subsKey), readAll(sentKey), vapidKeys()]);
    const rows = Object.entries(subs)
      .filter(([, s]) => validEndpoint(s?.endpoint))
      .map(([id, s]) => ({ ...s, id, failures: states[id]?.failures || 0 }));
    summary.subscriptions = rows.length;
    if (keys && rows.length && alerts.length) Object.assign(summary, await deliver({ alerts, rows, states, keys, now, deps }));
  }
  summary.ms = Date.now() - now;
  await kvSet(RUN_KEY, summary);
  return { ok: true, ...summary, lastScheduled };
}

async function deliver({ alerts, rows, states, keys, now, deps }) {
  const deliveries = Object.entries(states).flatMap(([sub_id, s]) =>
    Object.entries(s.got || {}).map(([alert_id, [sent_at, score, tier]]) => ({ sub_id, alert_id, sent_at, score, tier }))
  );
  const plan = planDispatch({ alerts, subs: rows, deliveries: deliveries.filter((d) => now - d.sent_at < DAY_MS), now });
  const { jobs, deferred } = capJobs(plan.jobs);

  const changed = {}; // id -> new state
  const gone = new Set();
  let sent = 0;
  let failed = 0;
  for (const group of batches(jobs)) {
    const results = await Promise.all(
      group.map(({ sub, alert }) =>
        send(sub, payloadFor(alert, now), keys, { ttl: ttlFor(alert.tier), urgency: alert.tier === 'critical' ? 'high' : 'normal', deps })
      )
    );
    results.forEach((r, i) => {
      const { sub, alert } = group[i];
      const state = changed[sub.id] || {
        ...states[sub.id],
        got: Object.fromEntries(Object.entries(states[sub.id]?.got || {}).filter(([, [at]]) => now - at < DAY_MS)),
      };
      const health = nextHealth({ failures: state.failures || 0 }, r);
      changed[sub.id] = { ...state, failures: health.failures };
      if (r.ok) {
        sent++;
        changed[sub.id].got = { ...state.got, [alert.id]: [now, Math.round(alert.score), alert.tier] };
      } else {
        failed++;
        if (!health.active) gone.add(sub.id);
      }
    });
  }

  await Promise.all(
    everyShard.map((n) => kvHSet(sentKey(n), Object.fromEntries(Object.entries(changed).filter(([id]) => shardOf(id) === n && !gone.has(id)))))
  );
  await drop([...gone]);
  return { sent, failed, removed: gone.size, deferred };
}
