# Meridian Alerts: operator guide

The product contract is `docs/alerts-design.md`. This page is about running it.

## What is deployed where

| Piece | Where it runs | Needs |
|---|---|---|
| Detection, `GET /api/alerts` | the Next.js app (`lib/alerts/detect.mjs`, `market.mjs`, `feed.mjs`) | nothing; no model is ever called |
| In-app bell, toasts, system notifications while the app is open | the browser | nothing |
| Push proxy routes `/api/alerts/push/*` | the Next.js app (`lib/alerts/push-server.mjs`) | two env vars (below); answer `503 {"error":"push-not-configured"}` without them |
| Subscription store, scheduler | a Supabase Postgres project (`supabase/migrations/0001_meridian_alerts.sql`) | a Supabase project, `pg_cron` and `pg_net` |
| Dispatcher | a Supabase Edge Function (`supabase/functions/dispatch/`) | the function deployed once |

**As shipped, background push is off.** Nothing in this repository is deployed to Supabase and no project is configured. Without the env vars the feed reports `push: { available: false }`, the routes answer 503, and the in-app channels work as normal.

## How detection works (so you can tune it)

`detectStoryAlerts` scores every story cluster 0-100 and keeps the ones at or above `notable` (55); `breaking` is 70, `critical` is 85 (`lib/alerts/match.mjs`).

`score = severity + surprise + freshness + velocity + significance`, then caps:

- **severity** (0-44): the strongest event class in the headlines, from a curated, context-aware vocabulary (deaths scale with the toll; attacks, strikes, coups, war, nuclear, disasters, resignations, arrests, defaults, trading halts, emergency policy, market shocks, mega-deals, mass layoffs). Ambiguous words only count in context ("fired tear gas" and "fired the CEO" count, "fired up" does not). Hedged headlines (could, if, accused, claims) and retrospectives (survivor, anniversary) are discounted. Summaries only contribute their first sentence and only for unambiguous classes.
- **surprise** (0-14): abrupt, unexpected, unprecedented, first-ever, shock, early exit, emergency.
- **freshness** (18 down to -30): by how long ago the story was FIRST reported. Past 18 h a story is "continuing": it is judged only on its newest reports and penalised, unless several outlets are adding a severe development right now ("Escalating").
- **velocity** (0-31): distinct independent outlets (syndicated copies removed), plus outlets reporting in the last 90 minutes and how fast the first three confirmed.
- **significance** (0-14): the ingest rank score.
- **gates and caps**: no severity (< 14) means no alert; one outlet caps at 69 (never breaking); fewer than three outlets, or a top event class below "100 dead / 25 dead / coup / war / nuclear / leader death", caps at 84 (never critical).
- **excluded outright**: opinion, analysis, explainers, live blogs, podcasts, newsletters, question headlines, sports, entertainment, lifestyle, routine scheduled data and rate decisions (unless an emergency or a shock).

Market alerts come from live prices (`lib/alerts/market.mjs`): Brent/WTI >= 5%, gold >= 3%, S&P 500 >= 2.5%, Nasdaq >= 3%, VIX >= +25%, USD/INR >= 1%, US 10-year >= 12 bp, Bitcoin >= 8%, single session only, at most 2 a day.

To tune: edit the vocabulary or `PARAMS` in `detect.mjs`, run `node --test tests/alerts-detect.test.mjs`. The tests replay the production snapshots (`tests/fixtures/snapshots/*`) and a live capture (`tests/fixtures/alerts/live-2026-12-25.json`) with named headlines that must and must not alert. Telemetry event `alerts` (`count`, `critical`, `breaking`, `notable`, `ms`) shows the live volume; a normal day should stay at 0-1 critical, up to 3 breaking and up to 8 notable.

## Turn background push on

You need: a Supabase project, the Supabase CLI (`supabase`), and your deployed site's URL.

1. **Create or choose a Supabase project.** A dedicated project keeps it simple. Enable the `pg_cron` and `pg_net` extensions (Dashboard, Database, Extensions); the migration also runs `create extension if not exists` for both.
2. **Apply the migration.** `supabase db push`, or paste `supabase/migrations/0001_meridian_alerts.sql` into the SQL editor. It is idempotent. It creates the private `meridian` schema (RLS on, no policies, no grants), the four `public.alerts_*` functions (the only thing the publishable key can call), and a cron job `meridian-alerts-dispatch` every two minutes.
3. **Set the three config rows** (SQL editor):
   ```sql
   update meridian.config set value = 'https://YOUR-SITE/api/alerts' where key = 'feed_url';
   update meridian.config set value = 'https://YOUR-PROJECT-REF.supabase.co/functions/v1/dispatch' where key = 'dispatch_url';
   update meridian.config set value = 'mailto:you@your-domain' where key = 'vapid_subject';
   ```
   The cron job does nothing until `dispatch_url` is a real URL. `dispatch_key` is generated for you.
4. **Deploy the function** (from this repo): `supabase functions deploy dispatch --no-verify-jwt --project-ref YOUR-PROJECT-REF`. JWT verification must be off (`supabase/config.toml` says so): callers prove themselves with the dispatch key (cron) or the subscription's own auth secret (test sends). The function reads `SUPABASE_DB_URL` itself; nothing to set.
5. **Mint the VAPID keys.** Within two minutes the cron job runs the function, which generates the keypair into `meridian.config`. To do it now:
   ```sql
   select value from meridian.config where key = 'dispatch_key';
   ```
   then `curl -X POST https://YOUR-PROJECT-REF.supabase.co/functions/v1/dispatch -H 'x-dispatch-key: THE-KEY' -d '{}'`. Check that `select public.alerts_vapid_public();` returns a value.
6. **Point the app at it.** In the site's environment (Vercel project settings) set:
   - `ALERTS_SUPABASE_URL` = `https://YOUR-PROJECT-REF.supabase.co`
   - `ALERTS_SUPABASE_KEY` = the project's **publishable** key (`sb_publishable_...`, Dashboard, Settings, API Keys). Never the secret or service-role key.

   Redeploy. `GET /api/alerts/push/config` now returns `{ available: true, publicKey }` and the feed's `push.available` is true; the settings page offers background alerts.
7. **Verify.** Subscribe from the site, press "Send me a test alert" (`POST /api/alerts/push/test`), check `select * from meridian.dispatch_state;` (last run and summary) and the function logs.

Limits worth knowing: 20,000 active subscriptions (the RPC refuses beyond that), 250 sends per run (the rest go out on the next run, critical first), a push is skipped if the alert was first seen more than 4 h ago (10 h for market moves), a story is pushed again only if its score rose by 15 and 6 h have passed, and 5 consecutive failures deactivate a subscription (404/410 do so at once). Edge Functions have a small CPU budget, which is why the per-run cap exists.

## Roll back

- **Stop pushes now, keep everything:** `select cron.unschedule('meridian-alerts-dispatch');`
- **Turn the app side off:** remove `ALERTS_SUPABASE_URL` / `ALERTS_SUPABASE_KEY` and redeploy. The routes go back to 503, the feed to `push.available=false`, the in-app bell is unaffected.
- **Remove the dispatcher:** `supabase functions delete dispatch --project-ref YOUR-PROJECT-REF`.
- **Remove all data:** `drop schema meridian cascade; drop function public.alerts_vapid_public(), public.alerts_subscribe(text,text,text,jsonb,text), public.alerts_update_prefs(text,text,jsonb), public.alerts_unsubscribe(text,text);`
- **Rotate the dispatch key:** `update meridian.config set value = replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '') where key = 'dispatch_key';`
- **Rotate the VAPID keys** (every browser must then re-subscribe): delete the `vapid_public` and `vapid_private` rows and run the function once.

## Security notes

- The `meridian` schema is not exposed: RLS is enabled everywhere with no policies and all privileges are revoked from `anon`/`authenticated`/`public`. The VAPID private key and the dispatch key live in `meridian.config` and are only reachable by the Edge Function's database connection.
- The publishable key can call exactly four functions. Each is `security definer` with an empty `search_path`, validates the endpoint against an allow-list of real push services (FCM, Mozilla autopush, WNS, Apple web push) and the key lengths, normalises preferences, and requires the subscription's `auth` secret for update, unsubscribe and re-subscribe.
- The Next.js routes validate again, cap request bodies at 8 KB and rate-limit per client (subscribe 12/h, prefs 60/h, unsubscribe 30/h, test 1/min, config 120/min).
- `supabase/functions/dispatch/match.mjs` is a byte-identical copy of `lib/alerts/match.mjs` (a test enforces it): after editing the original, `cp lib/alerts/match.mjs supabase/functions/dispatch/match.mjs` and redeploy the function.
