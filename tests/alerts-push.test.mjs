import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validEndpoint,
  validP256dh,
  validAuth,
  parseSubscription,
  pushAvailable,
  pushVapidPublic,
  pushSubscribe,
  pushUpdatePrefs,
  pushUnsubscribe,
  pushTest,
  pushStatus,
  resetPushCache,
  runDispatch,
  subscriptionId,
  MIN_RUN_GAP_MS,
} from '../lib/alerts/push-server.mjs';
import { encryptPayload, decryptPayload, vapidHeaders, sendPush, generateVapidKeys, b64urlDecode, b64urlEncode, MAX_PLAINTEXT } from '../lib/alerts/webpush.mjs';
import { selectAlerts, renotifyDue, planForSubscription, planDispatch, payloadFor, capJobs, batches, nextHealth, PLAN } from '../lib/alerts/plan.mjs';
import { setTestRuntimeCache, kvGet } from '../lib/store/kv.mjs';
import { normalizePrefs, DEFAULT_PREFS, tierFor } from '../lib/alerts/match.mjs';

const HOUR = 3_600_000;
const MIN = 60_000;
const NOW = Date.UTC(2026, 11, 25, 12, 0);

const P256 = 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4';
const AUTH = 'BTBZMqHH6r4Tts7J_aSIgg';
const FCM = 'https://fcm.googleapis.com/fcm/send/dq3A9-xyz:APA91bH';
/* ---------------------------------- input validation ---------------------------------- */

test('endpoints must be https and on the allow-list of real push services', () => {
  for (const ok of [
    FCM,
    'https://updates.push.services.mozilla.com/wpush/v2/gAAAA',
    'https://updates-autopush.push.services.mozilla.com/wpush/v2/x',
    'https://wns2-par02p.notify.windows.com/w/?token=BQYAAAB',
    'https://web.push.apple.com/QAbcdef',
    'https://api.web.push.apple.com/QAbcdef',
  ]) {
    assert.equal(validEndpoint(ok), ok, ok);
  }
  for (const bad of [
    'http://fcm.googleapis.com/fcm/send/x', // not https
    'https://evil.example.com/fcm/send/x',
    'https://fcm.googleapis.com.evil.com/x',
    'https://evilfcm.googleapis.com/x',
    'https://fcm.googleapis.com@evil.com/x',
    'https://user:pw@fcm.googleapis.com/x',
    'https://fcm.googleapis.com:8443/x',
    'https://web.push.apple.com.evil.io/x',
    'https://notify.windows.com/x', // bare apex is not a WNS host
    'https://push.services.mozilla.com/x',
    'https://169.254.169.254/latest/meta-data',
    'https://localhost/x',
    'ftp://fcm.googleapis.com/x',
    'https://fcm.googleapis.com/' + 'a'.repeat(1000),
    'https://fcm.googleapis.com/x y',
    'javascript:alert(1)',
    '',
    null,
    42,
    {},
  ]) {
    assert.equal(validEndpoint(bad), null, String(bad).slice(0, 60));
  }
});

test('key lengths: p256dh is a 65-byte point, auth a 16-byte secret', () => {
  assert.equal(validP256dh(P256), true);
  assert.equal(validAuth(AUTH), true);
  assert.equal(validP256dh(AUTH), false);
  assert.equal(validAuth(P256), false);
  assert.equal(validP256dh(P256 + '!'), false);
  assert.equal(validP256dh(null), false);
  assert.equal(validAuth('short'), false);
});

test('parseSubscription accepts a browser PushSubscription JSON and nothing weaker', () => {
  const good = { endpoint: FCM, expirationTime: null, keys: { p256dh: P256, auth: AUTH } };
  assert.deepEqual(parseSubscription(good), { endpoint: FCM, p256dh: P256, auth: AUTH });
  assert.equal(parseSubscription({ ...good, endpoint: 'https://evil.test/x' }), null);
  assert.equal(parseSubscription({ endpoint: FCM }), null);
  assert.equal(parseSubscription({ ...good, keys: { p256dh: P256 } }), null);
  assert.equal(parseSubscription(null), null);
  assert.equal(parseSubscription('x'), null);
});

/* ------------------------------------ config & dormancy ------------------------------------ */

/* --------------------------------- Web Push crypto (RFC 8291/8292) --------------------------------- */

// RFC 8291 Appendix A
const A = {
  plaintext: 'When I grow up, I want to be a watermelon',
  asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  asPublic: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
  uaPrivate: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
  uaPublic: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  body:
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
};

test('RFC 8291 Appendix A: encryption reproduces the published ciphertext byte for byte', async () => {
  const body = await encryptPayload(A.plaintext, { p256dh: A.uaPublic, auth: A.auth }, { salt: b64urlDecode(A.salt), serverKey: { privateRaw: b64urlDecode(A.asPrivate), publicRaw: b64urlDecode(A.asPublic) } });
  assert.equal(b64urlEncode(body), A.body);
});

test('RFC 8291 Appendix A: the published ciphertext decrypts to the published plaintext', async () => {
  const plain = await decryptPayload(b64urlDecode(A.body), { uaPrivateRaw: A.uaPrivate, uaPublic: A.uaPublic, authSecret: A.auth });
  assert.equal(new TextDecoder().decode(plain), A.plaintext);
});

test('random-key encryption round-trips, uses a fresh key and salt each time, and refuses oversize payloads', async () => {
  const keys = { p256dh: A.uaPublic, auth: A.auth };
  const text = JSON.stringify({ id: 'c1', title: 'Ünïcode ✓ headline', body: 'x'.repeat(500) });
  const one = await encryptPayload(text, keys);
  const two = await encryptPayload(text, keys);
  assert.notEqual(b64urlEncode(one), b64urlEncode(two));
  const back = await decryptPayload(one, { uaPrivateRaw: A.uaPrivate, uaPublic: A.uaPublic, authSecret: A.auth });
  assert.equal(new TextDecoder().decode(back), text);
  assert.equal(one[20], 65, 'keyid length');
  assert.equal(new DataView(one.buffer, one.byteOffset).getUint32(16), 4096, 'record size');
  await assert.rejects(() => encryptPayload('x'.repeat(MAX_PLAINTEXT + 1), keys), /too large/);
  await assert.rejects(() => encryptPayload('hi', { p256dh: 'AAAA', auth: A.auth }), /bad p256dh/);
  await assert.rejects(() => encryptPayload('hi', { p256dh: A.uaPublic, auth: 'AAAA' }), /bad auth/);
  // tampering is detected
  const bad = new Uint8Array(one);
  bad[bad.length - 1] ^= 1;
  await assert.rejects(() => decryptPayload(bad, { uaPrivateRaw: A.uaPrivate, uaPublic: A.uaPublic, authSecret: A.auth }));
});

test('VAPID: the JWT is a valid ES256 signature over the right claims for the push service origin', async () => {
  const keys = await generateVapidKeys();
  assert.equal(b64urlDecode(keys.publicKey).length, 65);
  const { Authorization } = await vapidHeaders({ endpoint: `${FCM}?x=1`, subject: 'mailto:ops@example.org', publicKey: keys.publicKey, privateJwk: keys.privateJwk, now: NOW });
  const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(\S+)$/.exec(Authorization);
  assert.ok(m, Authorization);
  const [, h, c, sig, k] = m;
  assert.equal(k, keys.publicKey);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(b64urlDecode(h))), { typ: 'JWT', alg: 'ES256' });
  const claims = JSON.parse(new TextDecoder().decode(b64urlDecode(c)));
  assert.equal(claims.aud, 'https://fcm.googleapis.com');
  assert.equal(claims.sub, 'mailto:ops@example.org');
  assert.equal(claims.exp, Math.floor(NOW / 1000) + 12 * 3600);
  assert.ok(claims.exp - Math.floor(NOW / 1000) <= 24 * 3600);
  assert.equal(b64urlDecode(sig).length, 64, 'raw r||s, not DER');

  const pub = await crypto.subtle.importKey('raw', b64urlDecode(keys.publicKey), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, b64urlDecode(sig), new TextEncoder().encode(`${h}.${c}`));
  assert.equal(ok, true);
  const tampered = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, b64urlDecode(sig), new TextEncoder().encode(`${h}.${c}x`));
  assert.equal(tampered, false);
});

test('sendPush posts an encrypted body with VAPID, TTL and urgency, and classifies the answer', async () => {
  const keys = await generateVapidKeys();
  const vapid = { publicKey: keys.publicKey, privateJwk: keys.privateJwk, subject: 'mailto:ops@example.org' };
  const subscription = { endpoint: FCM, keys: { p256dh: A.uaPublic, auth: A.auth } };
  let seen;
  const reply = (status) => async (url, init) => {
    seen = { url, init };
    return { status, arrayBuffer: async () => new ArrayBuffer(0) };
  };
  const ok = await sendPush({ subscription, payload: { id: 'c1', title: 'T' }, vapid, urgency: 'high', ttl: 120, fetchImpl: reply(201), now: NOW });
  assert.deepEqual(ok, { ok: true, status: 201, gone: false });
  assert.equal(seen.url, FCM);
  assert.equal(seen.init.method, 'POST');
  assert.equal(seen.init.cache, 'no-store');
  assert.equal(seen.init.headers['Content-Encoding'], 'aes128gcm');
  assert.equal(seen.init.headers.TTL, '120');
  assert.equal(seen.init.headers.Urgency, 'high');
  assert.match(seen.init.headers.Authorization, /^vapid t=.+, k=/);
  const plain = await decryptPayload(seen.init.body, { uaPrivateRaw: A.uaPrivate, uaPublic: A.uaPublic, authSecret: A.auth });
  assert.deepEqual(JSON.parse(new TextDecoder().decode(plain)), { id: 'c1', title: 'T' });

  assert.equal((await sendPush({ subscription, payload: 'x', vapid, fetchImpl: reply(410) })).gone, true);
  assert.equal((await sendPush({ subscription, payload: 'x', vapid, fetchImpl: reply(404) })).gone, true);
  const limited = await sendPush({ subscription, payload: 'x', vapid, fetchImpl: reply(429) });
  assert.deepEqual([limited.ok, limited.gone, limited.status], [false, false, 429]);
  const boom = await sendPush({ subscription, payload: 'x', vapid, fetchImpl: async () => { throw new Error('timeout'); } });
  assert.deepEqual([boom.ok, boom.gone, boom.status], [false, false, 0]);
  const badKeys = await sendPush({ subscription: { endpoint: FCM, keys: { p256dh: 'x', auth: 'y' } }, payload: 'x', vapid, fetchImpl: reply(201) });
  assert.equal(badKeys.ok, false);
});

/* ------------------------------------ dispatcher decisions ------------------------------------ */

const alert = (id, over = {}) => ({ id, kind: 'story', tier: 'breaking', score: 75, title: `Story ${id}`, why: 'Because.', url: `/story/${id}?edition=geopolitics&from=alert&aid=${id}`, topics: ['china'], firstSeenAt: NOW - 30 * MIN, ...over });
const sub = (id, over = {}) => ({ id, endpoint: `${FCM}${id}`, p256dh: A.uaPublic, auth: A.auth, prefs: { quiet: { on: false } }, tz_offset: 0, paused_until: null, failures: 0, ...over });

test('selectAlerts keeps well-formed, recent, unique alerts, strongest first', () => {
  const feed = {
    alerts: [
      alert('a', { score: 60, tier: 'notable' }),
      alert('b', { score: 90, tier: 'critical' }),
      alert('b', { score: 99 }), // duplicate id
      alert('old', { firstSeenAt: NOW - 5 * HOUR }), // history, not news
      alert('mkt:brent:2026-12-25', { kind: 'market', firstSeenAt: NOW - 8 * HOUR, score: 70 }), // markets live longer
      alert('oldmkt', { kind: 'market', firstSeenAt: NOW - 11 * HOUR }),
      { id: 'x', tier: 'huge', score: 80, title: 't' },
      { tier: 'notable', score: 60, title: 't' },
      { id: 'n', tier: 'notable', score: 'x', title: 't' },
      { id: 'e', tier: 'notable', score: 60, title: ' ' },
      null,
    ],
  };
  assert.deepEqual(selectAlerts(feed, NOW).map((a) => a.id), ['b', 'mkt:brent:2026-12-25', 'a']);
  assert.deepEqual(selectAlerts(null, NOW), []);
  assert.deepEqual(selectAlerts({ alerts: 'x' }, NOW), []);
  assert.ok(selectAlerts({ alerts: Array.from({ length: 60 }, (_, i) => alert(`z${i}`, { score: 60 + (i % 30) })) }, NOW).length <= PLAN.maxFeedAlerts);
});

test('a story re-notifies only when its score rose by 15 and 6 hours have passed', () => {
  const a = alert('s', { score: 90 });
  assert.equal(renotifyDue(undefined, a, NOW), true);
  assert.equal(renotifyDue({ sentAt: NOW - 7 * HOUR, score: 70 }, a, NOW), true); // +20, 7 h
  assert.equal(renotifyDue({ sentAt: NOW - 2 * HOUR, score: 70 }, a, NOW), false); // rose but too soon
  assert.equal(renotifyDue({ sentAt: NOW - 7 * HOUR, score: 80 }, a, NOW), false); // rested but only +10
  assert.equal(renotifyDue({ sentAt: NOW - 6 * HOUR, score: 75 }, a, NOW), true); // exactly +15 and 6 h
});

test('per-subscription planning applies mode, caps, history, pause and the per-run limit', () => {
  const alerts = [alert('crit', { tier: 'critical', score: 92 }), alert('brk', { score: 78 }), alert('nota', { tier: 'notable', score: 60, topics: ['china'] }), alert('nota2', { tier: 'notable', score: 58, topics: ['health'] })];
  const plan = (s, over = {}) => planForSubscription({ sub: s, alerts, history: new Map(), sentLast24h: 0, now: NOW, ...over });

  // balanced: critical + breaking always, notable only when it touches the reader's topics; at most 2 per run
  const bal = plan(sub(1, { prefs: { quiet: { on: false }, topics: ['china'] } }));
  assert.deepEqual(bal.send.map((j) => j.alert.id), ['crit', 'brk']);
  assert.equal(bal.skipped['run-cap'], 2);
  const bal2 = plan(sub(1, { prefs: { quiet: { on: false }, topics: ['china'] } }), { alerts: alerts.slice(2) });
  assert.deepEqual(bal2.send.map((j) => j.alert.id), ['nota']);
  assert.equal(bal2.skipped['not-wanted'], 1);

  // breaking mode never sends a notable; more mode sends everything (still 2 per run)
  assert.deepEqual(plan(sub(2, { prefs: { quiet: { on: false }, mode: 'breaking' } }), { alerts: alerts.slice(2) }).send, []);
  assert.equal(plan(sub(3, { prefs: { quiet: { on: false }, mode: 'more' } }), { alerts: alerts.slice(2) }).send.length, 2);

  // history: already pushed stories are skipped
  const sent = plan(sub(4), { history: new Map([['crit', { sentAt: NOW - HOUR, score: 92 }]]) });
  assert.deepEqual(sent.send.map((j) => j.alert.id), ['brk']);
  assert.equal(sent.skipped['already-sent'], 1);

  // pause (prefs and column), daily cap (critical ignores it) and quiet hours (critical bypasses)
  assert.equal(plan(sub(5, { paused_until: NOW + HOUR })).send.length, 0);
  assert.equal(plan(sub(5, { prefs: { quiet: { on: false }, pausedUntil: NOW + HOUR } })).send.length, 0);
  assert.deepEqual(plan(sub(6, { prefs: { quiet: { on: false }, dailyCap: 2 } }), { sentLast24h: 2 }).send.map((j) => j.alert.id), ['crit']);
  const night = Date.UTC(2026, 11, 25, 2, 0);
  const quiet = planForSubscription({ sub: sub(7, { prefs: { quiet: { on: true, start: '23:00', end: '07:00' } } }), alerts, history: new Map(), sentLast24h: 0, now: night });
  assert.deepEqual(quiet.send.map((j) => j.alert.id), ['crit']);
  // the reader's own timezone decides quiet hours: 02:00 UTC is 07:30 in India, past the end
  const ist = planForSubscription({ sub: sub(8, { tz_offset: 330, prefs: { quiet: { on: true, start: '23:00', end: '07:00' } } }), alerts, history: new Map(), sentLast24h: 0, now: night });
  assert.equal(ist.send.length, 2);
});

test('planning counts what it plans toward the daily cap, but not critical alerts', () => {
  const alerts = [alert('a', { score: 79 }), alert('b', { score: 78 }), alert('c', { score: 77 })];
  const s = sub(1, { prefs: { quiet: { on: false }, dailyCap: 1 } });
  const p = planForSubscription({ sub: s, alerts, history: new Map(), sentLast24h: 0, now: NOW });
  assert.deepEqual(p.send.map((j) => j.alert.id), ['a']);
  assert.equal(p.skipped['daily-cap'], 2);
  const crit = planForSubscription({ sub: s, alerts: [alert('c1', { tier: 'critical', score: 90 }), alert('c2', { tier: 'critical', score: 88 })], history: new Map(), sentLast24h: 5, now: NOW });
  assert.equal(crit.send.length, 2);
});

test('planDispatch plans every subscription from its own delivery history', () => {
  const alerts = [alert('x', { score: 80 }), alert('y', { score: 76 })];
  const subs = [sub(1), sub(2), sub(3, { prefs: { quiet: { on: false }, mode: 'breaking', dailyCap: 1 } })];
  const deliveries = [
    { sub_id: 1, alert_id: 'x', sent_at: NOW - HOUR, score: 80, tier: 'breaking' },
    { sub_id: 3, alert_id: 'old1', sent_at: NOW - 3 * HOUR, score: 70, tier: 'breaking' },
  ];
  const { jobs, skipped } = planDispatch({ alerts, subs, deliveries, now: NOW });
  const by = (id) => jobs.filter((j) => j.sub.id === id).map((j) => j.alert.id);
  assert.deepEqual(by(1), ['y']);
  assert.deepEqual(by(2), ['x', 'y']);
  assert.deepEqual(by(3), [], 'daily cap of 1 already used');
  assert.equal(skipped['already-sent'], 1);
  assert.equal(skipped['daily-cap'], 2);
});

test('capJobs sends critical first and defers the rest; batches split lists in tens', () => {
  const jobs = [
    { sub: { id: 3 }, alert: alert('n', { tier: 'notable', score: 60 }) },
    { sub: { id: 2 }, alert: alert('b', { score: 80 }) },
    { sub: { id: 1 }, alert: alert('c', { tier: 'critical', score: 88 }) },
  ];
  const r = capJobs(jobs, 2);
  assert.deepEqual(r.jobs.map((j) => j.alert.id), ['c', 'b']);
  assert.equal(r.deferred, 1);
  assert.equal(capJobs(jobs).deferred, 0);
  assert.deepEqual(batches(Array.from({ length: 25 }, (_, i) => i), 10).map((b) => b.length), [10, 10, 5]);
  assert.deepEqual(batches([], 10), []);
});

test('subscription health: success resets, gone deactivates at once, other failures deactivate after five', () => {
  assert.deepEqual(nextHealth({ failures: 3 }, { ok: true }), { failures: 0, active: true });
  assert.deepEqual(nextHealth({ failures: 0 }, { ok: false, gone: true }), { failures: 1, active: false });
  assert.deepEqual(nextHealth({ failures: 1 }, { ok: false, gone: false }), { failures: 2, active: true });
  assert.deepEqual(nextHealth({ failures: 4 }, { ok: false, gone: false }), { failures: 5, active: false });
});

test('the notification payload follows the service worker contract', () => {
  const p = payloadFor(alert('c1', { title: 'T'.repeat(300), why: 'W'.repeat(300), url: '/story/c1?edition=geopolitics&from=alert&aid=c1' }), NOW);
  assert.deepEqual(Object.keys(p).sort(), ['body', 'id', 'tag', 'tier', 'title', 'ts', 'url']);
  assert.equal(p.tag, 'c1');
  assert.equal(p.title.length, 140);
  assert.equal(p.body.length, 160);
  assert.equal(p.ts, NOW);
  assert.equal(payloadFor(alert('c2', { url: 'https://evil.test/' }), NOW).url, '/', 'absolute URLs are never pushed');
  assert.equal(payloadFor(alert('c3', { why: null, reasons: ['3 outlets', 'Deaths reported'] }), NOW).body, '3 outlets · Deaths reported');
  assert.equal(payloadFor(alert('c4'), NOW, { test: true }).test, true);
});

test('default prefs and tiers line up with what the dispatcher assumes', () => {
  assert.equal(DEFAULT_PREFS.dailyCap, 4);
  assert.equal(tierFor(PLAN.renotifyScoreRise + 55), 'breaking');
});

/* ---------------------------------- the store-backed service ---------------------------------- */

/** A stand-in for Vercel's Runtime Cache. */
function fakeCache() {
  const map = new Map();
  return {
    map,
    writes: 0,
    async get(k) {
      return map.has(k) ? structuredClone(map.get(k)) : null;
    },
    async set(k, v) {
      this.writes++;
      map.set(k, structuredClone(v));
    },
    async delete(k) {
      map.delete(k);
    },
  };
}

const SUB = (n = 0) => ({ endpoint: `${FCM}-${n}`, keys: { p256dh: P256, auth: AUTH } });
const OPEN = { mode: 'more', quiet: { on: false } };
const FEED = (now, list = [{}]) => async () => ({
  alerts: list.map((a, i) => ({ id: `c${i}`, tier: 'breaking', score: 80, title: `Story ${i}`, why: 'Because', topics: [], firstSeenAt: now - 10 * MIN, url: `/story/c${i}`, ...a })),
});
const okSend = (log) => async (m) => {
  log.push(m);
  return { ok: true, status: 201, gone: false };
};

async function withStore(fn) {
  const cache = fakeCache();
  setTestRuntimeCache(cache);
  resetPushCache();
  try {
    await fn(cache);
  } finally {
    setTestRuntimeCache(null);
    resetPushCache();
  }
}

test('without a shared store (local dev) push is off and every call says so', async () => {
  assert.equal(pushAvailable(), false);
  assert.deepEqual(await pushStatus(), { available: false });
  for (const r of [await pushSubscribe({ subscription: SUB() }), await pushTest({ endpoint: FCM, auth: AUTH }), await pushVapidPublic()]) {
    assert.equal(r.status, 503);
    assert.equal(r.error, 'push-not-configured');
  }
});

test('the site key is minted once, shared, and restored from memory if the store loses it', () =>
  withStore(async (cache) => {
    const a = await pushVapidPublic();
    assert.equal(a.ok, true);
    assert.equal(validP256dh(a.publicKey), true);
    resetPushCache(); // another instance
    assert.equal((await pushVapidPublic()).publicKey, a.publicKey);
    assert.deepEqual(await pushStatus(), { available: true, publicKey: a.publicKey });
    cache.map.clear(); // evicted while this instance still holds it
    const realNow = Date.now;
    Date.now = () => realNow() + 11 * MIN;
    try {
      assert.equal((await pushVapidPublic()).publicKey, a.publicKey);
    } finally {
      Date.now = realNow;
    }
    assert.equal((await kvGet('push:vapid')).publicKey, a.publicKey);
  }));

test('a slow read that looks like a miss never replaces the site key', () =>
  withStore(async (cache) => {
    const { publicKey } = await pushVapidPublic();
    resetPushCache();
    const get = cache.get;
    let misses = 2;
    cache.get = async (k) => (misses-- > 0 ? null : get.call(cache, k));
    assert.equal((await pushVapidPublic()).publicKey, publicKey);
  }));

test('subscribe, change prefs, unsubscribe; only the owner can', () =>
  withStore(async (cache) => {
    assert.equal((await pushSubscribe({ subscription: SUB(), prefs: OPEN })).ok, true);
    const writes = cache.writes;
    assert.equal((await pushSubscribe({ subscription: SUB(), prefs: OPEN })).ok, true);
    assert.equal(cache.writes, writes, 'an unchanged re-registration writes nothing');

    const other = 'AAAAAAAAAAAAAAAAAAAAAA';
    assert.equal((await pushSubscribe({ subscription: { ...SUB(), keys: { p256dh: P256, auth: other } } })).status, 403);
    assert.equal((await pushUpdatePrefs({ endpoint: SUB().endpoint, auth: other, prefs: {} })).status, 403);
    assert.equal((await pushUnsubscribe({ endpoint: SUB().endpoint, auth: other })).status, 403);

    assert.equal((await pushUpdatePrefs({ endpoint: SUB().endpoint, auth: AUTH, prefs: { mode: 'breaking', evil: 1 } })).ok, true);
    // the service worker re-registers without prefs: the stored ones stay
    await pushSubscribe({ subscription: SUB() });
    const id = subscriptionId(SUB().endpoint);
    const stored = (await kvGet(`push:subs:${parseInt(id.slice(0, 2), 16) % 8}`))[id];
    assert.equal(stored.prefs.mode, 'breaking');
    assert.equal('evil' in stored.prefs, false);

    assert.deepEqual(await pushUnsubscribe({ endpoint: SUB().endpoint, auth: AUTH }), { ok: true, status: 200, removed: true });
    assert.equal((await pushUpdatePrefs({ endpoint: SUB().endpoint, auth: AUTH, prefs: {} })).status, 404);
    assert.equal((await pushSubscribe({ subscription: { ...SUB(), endpoint: 'https://evil.example/x' } })).status, 400);
  }));

test('a test alert goes to the caller only, once a minute, and removes a dead subscription', () =>
  withStore(async () => {
    await pushSubscribe({ subscription: SUB(1), prefs: OPEN });
    await pushSubscribe({ subscription: SUB(2), prefs: OPEN });
    const log = [];
    const me = { endpoint: SUB(1).endpoint, auth: AUTH };
    assert.equal((await pushTest(me, { send: okSend(log) })).ok, true);
    assert.deepEqual(log.map((m) => m.subscription.endpoint), [SUB(1).endpoint]);
    assert.equal(log[0].payload.test, true);
    assert.match(log[0].vapid.subject, /^https:\/\//);
    assert.equal((await pushTest(me, { send: okSend(log) })).status, 429);
    const dead = await pushTest({ endpoint: SUB(2).endpoint, auth: AUTH }, { send: async () => ({ ok: false, status: 410, gone: true }) });
    assert.equal(dead.status, 410);
    assert.equal((await pushTest({ endpoint: SUB(2).endpoint, auth: AUTH }, { send: okSend(log) })).status, 404);
  }));

test('a run sends each reader each story once, and runs are spaced out', () =>
  withStore(async () => {
    for (const n of [1, 2, 3]) await pushSubscribe({ subscription: SUB(n), prefs: OPEN });
    const log = [];
    const t = Date.now();
    const deps = { feed: (now) => FEED(now)(), send: okSend(log) };
    const first = await runDispatch({ now: t, deps });
    assert.deepEqual([first.subscriptions, first.sent, first.failed], [3, 3, 0]);
    assert.equal(first.lastScheduled, null);
    assert.equal((await runDispatch({ now: t + MIN, scheduled: true, deps })).skipped, 'recent');
    assert.equal((await runDispatch({ now: t + 2 * MIN, deps })).lastScheduled, t + MIN, 'a skipped scheduled call is still on record');
    const second = await runDispatch({ now: t + MIN_RUN_GAP_MS, deps });
    assert.equal(second.sent, 0);
    const third = await runDispatch({ now: t + 2 * MIN_RUN_GAP_MS, deps: { ...deps, feed: (now) => FEED(now, [{}, { id: 'new' }])() } });
    assert.equal(third.sent, 3);
    assert.equal(log.length, 6);
    assert.equal(JSON.stringify(third).includes('fcm'), false, 'the public summary carries no subscriber data');
  }));

test('dead subscriptions are dropped at once, flaky ones after five failures', () =>
  withStore(async () => {
    await pushSubscribe({ subscription: SUB(1), prefs: OPEN });
    await pushSubscribe({ subscription: SUB(2), prefs: OPEN });
    let t = Date.now();
    const send = async (m) => (m.subscription.endpoint === SUB(1).endpoint ? { ok: false, status: 410, gone: true } : { ok: false, status: 500, gone: false });
    const deps = { feed: (now) => FEED(now)(), send };
    const first = await runDispatch({ now: t, deps });
    assert.deepEqual([first.failed, first.removed], [2, 1]);
    for (let i = 0; i < 4; i++) await runDispatch({ now: (t += MIN_RUN_GAP_MS), deps });
    const after = await runDispatch({ now: t + MIN_RUN_GAP_MS, deps });
    assert.equal(after.subscriptions, 0);
  }));

test('if the store loses a reader, their next visit restores them', () =>
  withStore(async (cache) => {
    await pushSubscribe({ subscription: SUB(), prefs: OPEN });
    cache.map.clear();
    const t = Date.now();
    assert.equal((await runDispatch({ now: t, deps: { feed: (now) => FEED(now)(), send: okSend([]) } })).subscriptions, 0);
    await pushSubscribe({ subscription: SUB(), prefs: OPEN });
    const log = [];
    await runDispatch({ now: t + MIN_RUN_GAP_MS, deps: { feed: (now) => FEED(now)(), send: okSend(log) } });
    assert.equal(log.length, 1);
  }));
