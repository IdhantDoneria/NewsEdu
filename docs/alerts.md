# Meridian Alerts: operator guide

The product contract is `docs/alerts-design.md`. This page is about running it.

## What runs where

| Piece | Where it runs | Needs |
|---|---|---|
| Detection, `GET /api/alerts` | the Next.js app (`lib/alerts/detect.mjs`, `market.mjs`, `feed.mjs`) | nothing; no model is ever called |
| In-app bell, toasts, system notifications while the app is open | the browser | nothing |
| Subscriptions and sending | the Next.js app (`lib/alerts/push-server.mjs`, `plan.mjs`, `webpush.mjs`), stored in the Meridian Store (`docs/storage.md`) | nothing; keys are minted on first use |
| Scheduler | Vercel Schedules (`vercel.json`) calling `GET /api/alerts/tick` | nothing |

Push needs a store every server instance can see, so it is off in local development.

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

## Background push

**Schedule.** Every 15 minutes from 01:00 to 18:59 UTC (06:30 to 00:29 in India) and hourly overnight. 15 minutes is the shortest interval the Vercel Hobby plan allows, and a run may start up to 15 minutes late, so an alert reaches a closed app within about 30 minutes of the feeds carrying it. An open app checks every minute.

**Cost.** A run rebuilds both editions: about 2 to 3 CPU-seconds, so roughly 2 of the 4 free CPU-hours a month. Run it more often only on a paid plan. The brief it builds is shared with visitors, who then do not pay for a rebuild.

**A run** (`runDispatch`): skip if the last one was under 8 minutes ago; build the feed from fresh news; keep alerts first seen in the last 4 h (10 h for market moves); decide per reader with `shouldNotify` (mode, topics, quiet hours, daily cap); send in batches of 10, at most 250 per run and 2 per reader; remember what was sent for 24 h. A story is sent again only if its score rose by 15 and 6 h have passed. 404/410 removes a subscription at once, five straight failures remove it too.

**Self-repair.** The store may evict data. Each browser keeps the master copy of its own subscription and registers it again a few times a day (`reconcilePush`), so a lost record, or even a lost site key, is restored on the reader's next visit without a new permission prompt.

**Check it.** `GET /api/alerts/tick` returns the last run (`subscriptions`, `sent`, `failed`, counts only) and `lastScheduled`, when Vercel's scheduler last called. `/alerts` on the site has "Send a test alert". Telemetry event: `dispatch`.

**Turn it off.** Set `ALERTS_PUSH=0` in the environment and redeploy, or remove `schedules` from `vercel.json`.

**Limits.** 2,000 subscriptions.

## Security notes

- The VAPID private key and the subscriptions live only in the store. No route returns them.
- Endpoints must be on an allow-list of real push services (FCM, Mozilla autopush, WNS, Apple), checked on subscribe and again before every send, so the sender cannot be aimed at arbitrary URLs.
- Changing, removing or testing a subscription requires its `auth` secret, which only that browser has.
- `/api/alerts/tick` is public but takes no input, returns counts only and does work at most once per 8 minutes.
- Bodies are capped at 8 KB and routes are rate-limited per client (subscribe 12/h, prefs 60/h, unsubscribe 30/h, test 1/min, config 120/min).
