import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  validEndpoint,
  validP256dh,
  validAuth,
  parseSubscription,
  pushConfig,
  pushAvailable,
  pushVapidPublic,
  pushSubscribe,
  pushUpdatePrefs,
  pushUnsubscribe,
  pushTest,
  pushStatus,
  resetPushCache,
} from '../lib/alerts/push-server.mjs';
import { encryptPayload, decryptPayload, vapidHeaders, sendPush, generateVapidKeys, b64urlDecode, b64urlEncode, MAX_PLAINTEXT } from '../supabase/functions/dispatch/webpush.mjs';
import { selectAlerts, renotifyDue, planForSubscription, planDispatch, payloadFor, capJobs, batches, nextHealth, PLAN } from '../supabase/functions/dispatch/plan.mjs';
import { normalizePrefs, DEFAULT_PREFS, tierFor } from '../lib/alerts/match.mjs';

const HOUR = 3_600_000;
const MIN = 60_000;
const NOW = Date.UTC(2026, 11, 25, 12, 0);

const P256 = 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4';
const AUTH = 'BTBZMqHH6r4Tts7J_aSIgg';
const FCM = 'https://fcm.googleapis.com/fcm/send/dq3A9-xyz:APA91bH';
const ENV = { ALERTS_SUPABASE_URL: 'https://abcdefgh.supabase.co/', ALERTS_SUPABASE_KEY: 'sb_publishable_test' };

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

test('push is dormant without configuration and every call says so', async () => {
  assert.equal(pushConfig({}), null);
  assert.equal(pushAvailable({}), false);
  assert.equal(pushConfig({ ALERTS_SUPABASE_URL: 'https://x.supabase.co' }), null, 'key missing');
  assert.equal(pushConfig({ ALERTS_SUPABASE_KEY: 'k' }), null, 'url missing');
  assert.equal(pushConfig({ ALERTS_SUPABASE_URL: 'http://evil.example.com', ALERTS_SUPABASE_KEY: 'k' }), null, 'plain http refused');
  assert.equal(pushConfig({ ALERTS_SUPABASE_URL: 'not a url', ALERTS_SUPABASE_KEY: 'k' }), null);
  assert.equal(pushConfig({ ALERTS_SUPABASE_URL: 'http://localhost:54321', ALERTS_SUPABASE_KEY: 'k' }).url, 'http://localhost:54321');
  assert.deepEqual(pushConfig(ENV), { url: 'https://abcdefgh.supabase.co', key: 'sb_publishable_test' });

  let called = false;
  const fetchImpl = async () => {
    called = true;
    throw new Error('must not be called');
  };
  const opts = { env: {}, fetchImpl };
  const dormant = { ok: false, status: 503, error: 'push-not-configured' };
  assert.deepEqual(await pushVapidPublic(opts), dormant);
  assert.deepEqual(await pushSubscribe({ subscription: { endpoint: FCM, keys: { p256dh: P256, auth: AUTH } } }, opts), dormant);
  assert.deepEqual(await pushUpdatePrefs({ endpoint: FCM, auth: AUTH, prefs: {} }, opts), dormant);
  assert.deepEqual(await pushUnsubscribe({ endpoint: FCM, auth: AUTH }, opts), dormant);
  assert.deepEqual(await pushTest({ endpoint: FCM, auth: AUTH }, opts), dormant);
  assert.deepEqual(await pushStatus(opts), { available: false });
  assert.equal(called, false);
});

/** A fake PostgREST / Edge Function endpoint that records what it was sent. */
function backend(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    calls.push({ url, headers: init.headers, body, method: init.method });
    const { status = 200, json } = await handler(new URL(url).pathname, body, init);
    return { ok: status >= 200 && status < 300, status, json: async () => json };
  };
  return { fetchImpl, calls };
}

test('subscribe sends validated, normalised data to the RPC and never the raw prefs', async () => {
  resetPushCache();
  const b = backend(() => ({ json: { ok: true } }));
  const r = await pushSubscribe(
    { subscription: { endpoint: FCM, keys: { p256dh: P256, auth: AUTH } }, prefs: { mode: 'loud', topics: ['china', 'BAD!'], dailyCap: 99, evil: 1 }, ua: 'x'.repeat(500) },
    { env: ENV, fetchImpl: b.fetchImpl }
  );
  assert.deepEqual(r, { ok: true, status: 200 });
  const c = b.calls[0];
  assert.equal(c.url, 'https://abcdefgh.supabase.co/rest/v1/rpc/alerts_subscribe');
  assert.equal(c.headers.apikey, 'sb_publishable_test');
  assert.equal(c.headers.Authorization, undefined, 'sb_publishable keys are not JWTs');
  assert.deepEqual(c.body.p_prefs, normalizePrefs({ mode: 'loud', topics: ['china'], dailyCap: 99 }));
  assert.equal(c.body.p_prefs.dailyCap, 8);
  assert.equal(c.body.p_ua.length, 200);
  assert.equal('evil' in c.body.p_prefs, false);

  const jwt = backend(() => ({ json: { ok: true } }));
  await pushUnsubscribe({ endpoint: FCM, auth: AUTH }, { env: { ...ENV, ALERTS_SUPABASE_KEY: 'eyJhbGciOi.payload.sig' }, fetchImpl: jwt.fetchImpl });
  assert.equal(jwt.calls[0].headers.Authorization, 'Bearer eyJhbGciOi.payload.sig');
});

test('invalid input is rejected before any network call', async () => {
  const b = backend(() => ({ json: { ok: true } }));
  const o = { env: ENV, fetchImpl: b.fetchImpl };
  assert.equal((await pushSubscribe({ subscription: { endpoint: 'https://evil.test/x', keys: { p256dh: P256, auth: AUTH } } }, o)).status, 400);
  assert.equal((await pushSubscribe({ subscription: null }, o)).error, 'invalid-subscription');
  assert.equal((await pushUpdatePrefs({ endpoint: FCM, auth: 'x', prefs: {} }, o)).status, 400);
  assert.equal((await pushUnsubscribe({ endpoint: 'nope', auth: AUTH }, o)).status, 400);
  assert.equal((await pushTest({ endpoint: FCM }, o)).status, 400);
  assert.equal(b.calls.length, 0);
});

test('backend answers map to clean statuses', async () => {
  const sub = { subscription: { endpoint: FCM, keys: { p256dh: P256, auth: AUTH } } };
  const run = async (json, status = 200) => pushSubscribe(sub, { env: ENV, fetchImpl: backend(() => ({ status, json })).fetchImpl });
  assert.deepEqual(await run({ ok: false, error: 'capacity' }), { ok: false, status: 503, error: 'push-at-capacity' });
  assert.deepEqual(await run({ ok: false, error: 'forbidden' }), { ok: false, status: 403, error: 'forbidden' });
  assert.deepEqual(await run({ ok: false, error: 'invalid-endpoint' }), { ok: false, status: 400, error: 'invalid-subscription' });
  assert.equal((await run({ message: 'boom' }, 500)).status, 502);
  assert.equal((await run({ message: 'bad' }, 400)).error, 'push-backend-error');
  assert.equal((await run(null, 200)).ok, false);

  const throwing = async () => {
    throw new Error('network down');
  };
  assert.deepEqual(await pushSubscribe(sub, { env: ENV, fetchImpl: throwing }), { ok: false, status: 502, error: 'push-backend-unreachable' });
  const upd = backend(() => ({ json: { ok: false, error: 'not-found' } }));
  assert.equal((await pushUpdatePrefs({ endpoint: FCM, auth: AUTH, prefs: {} }, { env: ENV, fetchImpl: upd.fetchImpl })).status, 404);
  const un = backend(() => ({ json: { ok: true, removed: 1 } }));
  assert.deepEqual(await pushUnsubscribe({ endpoint: FCM, auth: AUTH }, { env: ENV, fetchImpl: un.fetchImpl }), { ok: true, status: 200, removed: 1 });
});

test('public key: fetched once, cached, validated; the feed only advertises push when it is ready', async () => {
  resetPushCache();
  const b = backend(() => ({ json: P256 }));
  const o = { env: ENV, fetchImpl: b.fetchImpl };
  assert.deepEqual(await pushVapidPublic(o), { ok: true, status: 200, publicKey: P256 });
  await pushVapidPublic(o);
  assert.equal(b.calls.length, 1);
  assert.deepEqual(await pushStatus(o), { available: true, publicKey: P256 });

  resetPushCache();
  const notReady = backend(() => ({ json: null }));
  assert.deepEqual(await pushVapidPublic({ env: ENV, fetchImpl: notReady.fetchImpl }), { ok: false, status: 503, error: 'push-not-ready' });
  assert.deepEqual(await pushStatus({ env: ENV, fetchImpl: notReady.fetchImpl }), { available: false });
  const junk = backend(() => ({ json: 'not-a-key' }));
  assert.equal((await pushVapidPublic({ env: ENV, fetchImpl: junk.fetchImpl })).ok, false);
  resetPushCache();
});

test('test sends go to the dispatch function with the subscription auth as proof', async () => {
  const b = backend(() => ({ json: { ok: true, status: 201 } }));
  assert.deepEqual(await pushTest({ endpoint: FCM, auth: AUTH }, { env: ENV, fetchImpl: b.fetchImpl }), { ok: true, status: 200 });
  assert.equal(b.calls[0].url, 'https://abcdefgh.supabase.co/functions/v1/dispatch');
  assert.deepEqual(b.calls[0].body, { action: 'test', endpoint: FCM, auth: AUTH });
  const limited = backend(() => ({ status: 429, json: { ok: false, error: 'rate-limited' } }));
  assert.equal((await pushTest({ endpoint: FCM, auth: AUTH }, { env: ENV, fetchImpl: limited.fetchImpl })).status, 429);
  const forbidden = backend(() => ({ status: 403, json: { ok: false, error: 'forbidden' } }));
  assert.equal((await pushTest({ endpoint: FCM, auth: AUTH }, { env: ENV, fetchImpl: forbidden.fetchImpl })).status, 403);
  const failed = backend(() => ({ status: 502, json: { ok: false, status: 400 } }));
  assert.equal((await pushTest({ endpoint: FCM, auth: AUTH }, { env: ENV, fetchImpl: failed.fetchImpl })).error, 'push-send-failed');
});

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

/* ---------------------------------------- deployment files ---------------------------------------- */

test('the dispatcher’s match.mjs is a byte-identical copy of lib/alerts/match.mjs', () => {
  const a = fs.readFileSync(new URL('../lib/alerts/match.mjs', import.meta.url));
  const b = fs.readFileSync(new URL('../supabase/functions/dispatch/match.mjs', import.meta.url));
  assert.ok(a.equals(b), 'run: cp lib/alerts/match.mjs supabase/functions/dispatch/match.mjs');
});

test('the migration locks the private schema down and exposes only the four RPCs', () => {
  const sql = fs.readFileSync(new URL('../supabase/migrations/0001_meridian_alerts.sql', import.meta.url), 'utf8');
  for (const t of ['subscriptions', 'alerts', 'deliveries', 'config', 'dispatch_state']) {
    assert.match(sql, new RegExp(`create table if not exists meridian\\.${t}\\b`), `table ${t}`);
    assert.match(sql, new RegExp(`alter table meridian\\.${t}\\s+enable row level security`), `RLS on ${t}`);
  }
  assert.doesNotMatch(sql, /create policy/i, 'no policies: nothing is reachable through the Data API');
  assert.match(sql, /revoke all on schema meridian from public, anon, authenticated/);
  assert.match(sql, /revoke all on all tables\s+in schema meridian from public, anon, authenticated/);
  for (const f of ['alerts_vapid_public', 'alerts_subscribe', 'alerts_update_prefs', 'alerts_unsubscribe']) {
    const m = new RegExp(`create or replace function public\\.${f}\\([^)]*\\)[\\s\\S]*?\\$\\$;`).exec(sql);
    assert.ok(m, `function ${f}`);
    assert.match(m[0], /security definer/);
    assert.match(m[0], /set search_path = ''/);
    assert.match(sql, new RegExp(`grant execute on function public\\.${f}\\([^)]*\\)\\s+to anon`));
    assert.match(sql, new RegExp(`revoke all on function public\\.${f}\\([^)]*\\)\\s+from public`));
  }
  // every definer function pins search_path
  for (const m of sql.matchAll(/create or replace function ([\w.]+)\(([\s\S]*?)\$\$;/g)) assert.match(m[0], /set search_path = ''/, `${m[1]} pins search_path`);
  // the public surface exposes nothing else
  assert.deepEqual([...sql.matchAll(/create or replace function (public\.\w+)/g)].map((m) => m[1]).sort(), ['public.alerts_subscribe', 'public.alerts_unsubscribe', 'public.alerts_update_prefs', 'public.alerts_vapid_public']);
  assert.match(sql, /20000/);
  assert.match(sql, /\*\/2 \* \* \* \*/);
  assert.match(sql, /create extension if not exists pg_cron/);
  assert.match(sql, /create extension if not exists pg_net/);
  assert.match(sql, /on conflict \(key\) do nothing/);
  // the endpoint allow-list in SQL covers the same services as the app
  for (const host of ['fcm.googleapis.com', 'push.services.mozilla.com', 'notify.windows.com', 'web.push.apple.com']) assert.ok(sql.includes(host.replace(/\./g, '\\.')), host);
});

test('the Edge Function is wired to the pure plan and the crypto module', () => {
  const ts = fs.readFileSync(new URL('../supabase/functions/dispatch/index.ts', import.meta.url), 'utf8');
  for (const needle of ['x-dispatch-key', "action === 'test'", 'SUPABASE_DB_URL', 'planDispatch', 'sendPush', 'generateVapidKeys', 'dispatch_state', 'locked_until', 'feed_url', 'BATCH_SIZE = 10', 'SEND_TIMEOUT_MS = 8000']) assert.ok(ts.includes(needle), needle);
  const cfg = fs.readFileSync(new URL('../supabase/config.toml', import.meta.url), 'utf8');
  assert.match(cfg, /\[functions\.dispatch\][\s\S]*verify_jwt = false/);
});

test('default prefs and tiers line up with what the dispatcher assumes', () => {
  assert.equal(DEFAULT_PREFS.dailyCap, 4);
  assert.equal(tierFor(PLAN.renotifyScoreRise + 55), 'breaking');
});
