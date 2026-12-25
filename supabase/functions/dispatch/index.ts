// @ts-nocheck
/**
 * Meridian Alerts dispatcher (Supabase Edge Function).
 *
 * Called every two minutes by pg_cron (via pg_net) with the `x-dispatch-key`
 * header, and by the app's /api/alerts/push/test route with
 * `{ action: 'test', endpoint, auth }`.
 *
 *   1. mint the VAPID keypair on first run (kept in meridian.config)
 *   2. take the dispatch lock so overlapping runs cannot double-send
 *   3. fetch the alert feed (config key `feed_url`, i.e. <site>/api/alerts)
 *   4. decide, per subscription, who gets which alert (plan.mjs + match.mjs)
 *   5. send in parallel batches of 10, 8 s timeout each; 404/410 removes a
 *      subscription, other failures count and deactivate it after 5
 *   6. record deliveries, prune old rows, return a JSON summary
 *
 * Deploy with JWT verification off (see supabase/config.toml): callers prove
 * themselves with the dispatch key or the subscription's own auth secret.
 */
import postgres from 'npm:postgres@3.4.4';
import { sendPush, generateVapidKeys } from './webpush.mjs';
import { selectAlerts, planDispatch, payloadFor, batches, nextHealth, capJobs, PLAN } from './plan.mjs';

const BATCH_SIZE = 10;
const SEND_TIMEOUT_MS = 8000;
const FEED_TIMEOUT_MS = 10000;
const LOCK_SECONDS = 170;
const TEST_COOLDOWN_MS = 60_000;
const PLACEHOLDER = /[<>]|example\.(?:com|invalid)|your-/i;

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

/** Constant-time string comparison. */
function safeEqual(a, b) {
  const x = new TextEncoder().encode(String(a ?? ''));
  const y = new TextEncoder().encode(String(b ?? ''));
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

async function readBody(req) {
  try {
    const text = await req.text();
    if (text.length > 4096) return null;
    return text.trim() ? JSON.parse(text) : {};
  } catch {
    return null;
  }
}

async function loadConfig(sql) {
  const rows = await sql`select key, value from meridian.config`;
  return new Map(rows.map((r) => [r.key, r.value]));
}

/** Create the VAPID keypair once; concurrent first runs agree on whichever insert wins. */
async function ensureVapid(sql, cfg) {
  if (cfg.get('vapid_public') && cfg.get('vapid_private')) return cfg;
  const keys = await generateVapidKeys();
  await sql`insert into meridian.config (key, value) values ('vapid_public', ${keys.publicKey}) on conflict (key) do nothing`;
  await sql`insert into meridian.config (key, value) values ('vapid_private', ${JSON.stringify(keys.privateJwk)}) on conflict (key) do nothing`;
  return loadConfig(sql);
}

function vapidFrom(cfg) {
  return {
    publicKey: cfg.get('vapid_public'),
    privateJwk: JSON.parse(cfg.get('vapid_private')),
    subject: cfg.get('vapid_subject') || 'mailto:alerts@meridian.invalid',
  };
}

const urgencyFor = (tier) => (tier === 'critical' ? 'high' : 'normal');
const ttlFor = (tier) => (tier === 'critical' ? 4 * 3600 : tier === 'breaking' ? 2 * 3600 : 3600);

/* ------------------------------- test action ------------------------------- */

async function handleTest(sql, body) {
  const endpoint = typeof body.endpoint === 'string' ? body.endpoint : '';
  const auth = typeof body.auth === 'string' ? body.auth : '';
  if (!endpoint || !auth) return json({ ok: false, error: 'invalid' }, 400);
  const [sub] = await sql`
    select id, endpoint, p256dh, auth, extract(epoch from last_test_at) * 1000 as last_test_at
    from meridian.subscriptions where endpoint = ${endpoint} and active`;
  if (!sub || !safeEqual(sub.auth, auth)) return json({ ok: false, error: 'forbidden' }, 403);
  const now = Date.now();
  if (sub.last_test_at && now - Number(sub.last_test_at) < TEST_COOLDOWN_MS) return json({ ok: false, error: 'rate-limited' }, 429);
  await sql`update meridian.subscriptions set last_test_at = now() where id = ${sub.id}`;

  const cfg = await ensureVapid(sql, await loadConfig(sql));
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
  const r = await sendPush({
    subscription: { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
    payload,
    vapid: vapidFrom(cfg),
    ttl: 300,
    timeoutMs: SEND_TIMEOUT_MS,
  });
  if (r.gone) await sql`update meridian.subscriptions set active = false, updated_at = now() where id = ${sub.id}`;
  return json({ ok: r.ok, status: r.status, gone: r.gone }, r.ok ? 200 : 502);
}

/* ------------------------------ dispatch action ------------------------------ */

async function fetchFeed(url) {
  const res = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'meridian-alerts-dispatch/1' }, signal: AbortSignal.timeout(FEED_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`feed ${res.status}`);
  return res.json();
}

async function dispatch(sql, cfg) {
  const t0 = Date.now();
  const feedUrl = cfg.get('feed_url') || '';
  if (!/^https:\/\//.test(feedUrl) || PLACEHOLDER.test(feedUrl)) return { ok: true, skipped: 'feed-not-configured' };

  const feed = await fetchFeed(feedUrl);
  const now = Date.now();
  const alerts = selectAlerts(feed, now);

  for (const a of alerts) {
    await sql`
      insert into meridian.alerts (id, tier, score, payload, last_score)
      values (${a.id}, ${a.tier}, ${Math.round(a.score)}, ${sql.json(a)}, ${Math.round(a.score)})
      on conflict (id) do update set tier = excluded.tier, score = excluded.score, payload = excluded.payload`;
  }

  const subs = await sql`
    select id, endpoint, p256dh, auth, prefs, tz_offset, failures,
           (extract(epoch from paused_until) * 1000)::bigint as paused_until
    from meridian.subscriptions where active`;
  const subRows = subs.map((s) => ({ ...s, paused_until: s.paused_until === null ? null : Number(s.paused_until) }));

  const delivered = await sql`
    select d.sub_id, d.alert_id, (extract(epoch from d.sent_at) * 1000)::bigint as sent_at, d.score, a.tier
    from meridian.deliveries d join meridian.alerts a on a.id = d.alert_id
    where d.sent_at > now() - interval '24 hours' and d.status = 'sent'`;
  const deliveries = delivered.map((d) => ({ ...d, sent_at: Number(d.sent_at) }));

  const plan = planDispatch({ alerts, subs: subRows, deliveries, now });
  const { jobs, deferred } = capJobs(plan.jobs);

  const vapid = vapidFrom(cfg);
  const sentRows = [];
  const okSubs = new Set();
  let failed = 0;
  let gone = 0;
  for (const group of batches(jobs, BATCH_SIZE)) {
    const results = await Promise.all(
      group.map(async (job) => {
        const r = await sendPush({
          subscription: { endpoint: job.sub.endpoint, keys: { p256dh: job.sub.p256dh, auth: job.sub.auth } },
          payload: payloadFor(job.alert, Date.now()),
          vapid,
          ttl: ttlFor(job.alert.tier),
          urgency: urgencyFor(job.alert.tier),
          timeoutMs: SEND_TIMEOUT_MS,
        });
        return { job, r };
      })
    );
    for (const { job, r } of results) {
      if (r.ok) {
        sentRows.push({ sub_id: job.sub.id, alert_id: job.alert.id, status: 'sent', score: Math.round(job.alert.score) });
        okSubs.add(job.sub.id);
      } else {
        failed++;
        if (r.gone) gone++;
        const h = nextHealth(job.sub, r);
        await sql`update meridian.subscriptions set failures = ${h.failures}, active = ${h.active}, updated_at = now() where id = ${job.sub.id}`;
      }
    }
  }

  if (sentRows.length) {
    await sql`
      insert into meridian.deliveries ${sql(sentRows, 'sub_id', 'alert_id', 'status', 'score')}
      on conflict (sub_id, alert_id) do update set sent_at = now(), status = excluded.status, score = excluded.score`;
    await sql`update meridian.subscriptions set failures = 0, last_sent_at = now() where id = any(${[...okSubs]})`;
    await sql`update meridian.alerts set first_sent_at = coalesce(first_sent_at, now()), last_score = score where id = any(${[...new Set(sentRows.map((r) => r.alert_id))]})`;
  }

  await sql`delete from meridian.deliveries where sent_at < now() - interval '14 days'`;
  await sql`delete from meridian.alerts where created_at < now() - interval '7 days'`;
  await sql`delete from meridian.subscriptions where not active and updated_at < now() - interval '30 days'`;

  return {
    ok: true,
    alerts: alerts.length,
    subscriptions: subRows.length,
    planned: plan.jobs.length,
    deferred,
    sent: sentRows.length,
    failed,
    gone,
    skipped: plan.skipped,
    ms: Date.now() - t0,
  };
}

/* ----------------------------------- entry ----------------------------------- */

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'method-not-allowed' }, 405);
  const dbUrl = Deno.env.get('SUPABASE_DB_URL');
  if (!dbUrl) return json({ error: 'no-database' }, 500);
  const body = await readBody(req);
  if (body === null) return json({ error: 'bad-request' }, 400);

  const sql = postgres(dbUrl, { max: 1, prepare: false, idle_timeout: 5, connect_timeout: 10 });
  try {
    if (body.action === 'test') return await handleTest(sql, body);

    // Everything else is the cron path: it must present the dispatch key.
    let cfg = await loadConfig(sql);
    if (!safeEqual(req.headers.get('x-dispatch-key') || '', cfg.get('dispatch_key') || '\u0000')) return json({ error: 'unauthorized' }, 401);
    cfg = await ensureVapid(sql, cfg);

    const [lock] = await sql`
      update meridian.dispatch_state set locked_until = now() + make_interval(secs => ${LOCK_SECONDS})
      where id = 1 and (locked_until is null or locked_until < now()) returning id`;
    if (!lock) return json({ ok: true, skipped: 'locked' });

    let summary;
    try {
      summary = await dispatch(sql, cfg);
    } catch (e) {
      summary = { ok: false, error: String(e?.message || e).slice(0, 200) };
    }
    await sql`update meridian.dispatch_state set locked_until = null, last_run_at = now(), last_summary = ${sql.json(summary)} where id = 1`;
    return json(summary, summary.ok ? 200 : 502);
  } catch (e) {
    return json({ ok: false, error: String(e?.message || e).slice(0, 200) }, 500);
  } finally {
    await sql.end({ timeout: 2 }).catch(() => {});
  }
});
