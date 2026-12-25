/**
 * Server side of background Web Push: a thin, defensive client for the
 * Supabase project that holds subscriptions (supabase/migrations) and runs the
 * dispatcher (supabase/functions/dispatch).
 *
 * Shipped dormant: with `ALERTS_SUPABASE_URL` / `ALERTS_SUPABASE_KEY` unset,
 * `pushAvailable()` is false and every route answers 503. The key is the
 * project's PUBLISHABLE (anon) key; the database only exposes four RPCs to it
 * and re-validates everything. Nothing here ever throws: every call resolves to
 * `{ ok, status?, error?, ... }`.
 */

import { normalizePrefs } from './match.mjs';

const RPC_TIMEOUT_MS = 4000;
const TEST_TIMEOUT_MS = 12000;
const KEY_TTL_MS = 10 * 60_000;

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

/** { url, key } from the environment, or null when push is not configured. */
export function pushConfig(env = process.env) {
  const url = String(env.ALERTS_SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const key = String(env.ALERTS_SUPABASE_KEY || '').trim();
  if (!url || !key) return null;
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && /^(localhost|127\.0\.0\.1)$/.test(u.hostname))) return null;
  } catch {
    return null;
  }
  return { url, key };
}

export const pushAvailable = (env = process.env) => pushConfig(env) !== null;

function headers(cfg) {
  const h = { apikey: cfg.key, 'Content-Type': 'application/json', Accept: 'application/json' };
  // Legacy anon keys are JWTs and go in Authorization too; sb_publishable_* keys are not JWTs and must not.
  if (cfg.key.startsWith('eyJ')) h.Authorization = `Bearer ${cfg.key}`;
  return h;
}

async function call(path, body, { env, fetchImpl = globalThis.fetch, timeoutMs = RPC_TIMEOUT_MS } = {}) {
  const cfg = pushConfig(env);
  if (!cfg) return { ok: false, status: 503, error: 'push-not-configured' };
  try {
    const res = await fetchImpl(`${cfg.url}${path}`, {
      method: 'POST',
      headers: headers(cfg),
      body: JSON.stringify(body ?? {}),
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
    });
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    return { httpOk: res.ok, httpStatus: res.status, data };
  } catch {
    return { ok: false, status: 502, error: 'push-backend-unreachable' };
  }
}

const RPC_ERRORS = {
  'invalid-endpoint': [400, 'invalid-subscription'],
  'invalid-key': [400, 'invalid-subscription'],
  invalid: [400, 'invalid-request'],
  forbidden: [403, 'forbidden'],
  'not-found': [404, 'not-found'],
  capacity: [503, 'push-at-capacity'],
};

/** Map an RPC's `{ok, error}` JSON (or a transport failure) to `{ ok, status, error }`. */
function settle(r) {
  if (r.ok === false) return r; // transport / config failure already shaped
  if (!r.httpOk) return { ok: false, status: r.httpStatus >= 500 ? 502 : 400, error: 'push-backend-error' };
  const d = r.data;
  if (d && typeof d === 'object' && d.ok === true) return { ok: true, status: 200, ...(d.removed !== undefined ? { removed: d.removed } : {}) };
  const [status, error] = RPC_ERRORS[d?.error] || [502, 'push-backend-error'];
  return { ok: false, status, error };
}

/* ---------------------------------- RPCs ---------------------------------- */

let keyCache = { at: 0, key: null, url: null };

/** The VAPID public key (cached 10 min). Null when unavailable. */
export async function pushVapidPublic(opts = {}) {
  const cfg = pushConfig(opts.env);
  if (!cfg) return { ok: false, status: 503, error: 'push-not-configured' };
  const now = Date.now();
  if (keyCache.key && keyCache.url === cfg.url && now - keyCache.at < KEY_TTL_MS) return { ok: true, status: 200, publicKey: keyCache.key };
  const r = await call('/rest/v1/rpc/alerts_vapid_public', {}, opts);
  if (r.ok === false) return r;
  const key = typeof r.data === 'string' ? r.data : null;
  if (!r.httpOk || !key || !validP256dh(key)) return { ok: false, status: 503, error: 'push-not-ready' };
  keyCache = { at: now, key, url: cfg.url };
  return { ok: true, status: 200, publicKey: key };
}

/** Test hook: forget the cached key. */
export function resetPushCache() {
  keyCache = { at: 0, key: null, url: null };
}

/** `{ subscription, prefs, ua }` from the route; every field is validated here, not trusted. */
export async function pushSubscribe({ subscription, prefs, ua }, opts = {}) {
  const sub = parseSubscription(subscription);
  if (!sub) return { ok: false, status: 400, error: 'invalid-subscription' };
  const r = await call(
    '/rest/v1/rpc/alerts_subscribe',
    { p_endpoint: sub.endpoint, p_p256dh: sub.p256dh, p_auth: sub.auth, p_prefs: normalizePrefs(prefs), p_ua: String(ua || '').slice(0, 200) },
    opts
  );
  return settle(r);
}

export async function pushUpdatePrefs({ endpoint, auth, prefs }, opts = {}) {
  if (!validEndpoint(endpoint) || !validAuth(auth)) return { ok: false, status: 400, error: 'invalid-subscription' };
  const r = await call('/rest/v1/rpc/alerts_update_prefs', { p_endpoint: endpoint, p_auth: auth, p_prefs: normalizePrefs(prefs) }, opts);
  return settle(r);
}

export async function pushUnsubscribe({ endpoint, auth }, opts = {}) {
  if (!validEndpoint(endpoint) || !validAuth(auth)) return { ok: false, status: 400, error: 'invalid-subscription' };
  const r = await call('/rest/v1/rpc/alerts_unsubscribe', { p_endpoint: endpoint, p_auth: auth }, opts);
  return settle(r);
}

/** Ask the dispatcher to send one sample alert to this subscription (authorised by the subscription's own auth secret). */
export async function pushTest({ endpoint, auth }, opts = {}) {
  if (!validEndpoint(endpoint) || !validAuth(auth)) return { ok: false, status: 400, error: 'invalid-subscription' };
  const r = await call('/functions/v1/dispatch', { action: 'test', endpoint, auth }, { ...opts, timeoutMs: TEST_TIMEOUT_MS });
  if (r.ok === false) return r;
  const d = r.data;
  if (r.httpOk && d?.ok === true) return { ok: true, status: 200 };
  if (r.httpStatus === 429 || d?.error === 'rate-limited') return { ok: false, status: 429, error: 'rate-limited' };
  if (r.httpStatus === 403 || d?.error === 'forbidden') return { ok: false, status: 403, error: 'forbidden' };
  if (d?.gone) return { ok: false, status: 410, error: 'subscription-expired' };
  return { ok: false, status: 502, error: 'push-send-failed' };
}

/**
 * What the feed advertises: push is `available` only when configured AND the
 * backend can hand out its public key (it mints one on the first dispatch run).
 */
export async function pushStatus(opts = {}) {
  if (!pushAvailable(opts.env)) return { available: false };
  const r = await pushVapidPublic(opts);
  return r.ok ? { available: true, publicKey: r.publicKey } : { available: false };
}
