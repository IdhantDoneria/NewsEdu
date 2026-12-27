# Meridian Store

The app's database is `lib/store/kv.mjs`: one small key-value API (get, set, counters, lists, hashes) over three drivers, chosen on every call.

| Driver | When | Shared between servers | Survives deploys | Can lose data |
|---|---|---|---|---|
| `redis` | an Upstash / Vercel KV env pair is set | yes | yes | no |
| `vercel` | on Vercel with no env pair (**the default today**) | yes | yes | yes: Vercel may evict entries nobody has read for a while |
| `memory` | local dev, tests, builds | no | no | on every restart |

The `vercel` driver is the platform's Runtime Cache. It needs no account, key or setup, and is free on Hobby within 1M reads and 200K writes a month (counted in 8 KB units; past that it pauses, it does not bill). Vercel calls it a cache, so the app treats it as one:

- large values are gzipped, and per-minute counters and telemetry stay in memory (`local: true`) to save writes;
- a read that comes back empty is repeated before anything is overwritten;
- everything kept here can be rebuilt: news from the feeds, subscriptions from each reader's browser (`docs/alerts.md`), story ids from the articles. Only trend history cannot, and losing it means the charts start again;
- writes from two servers at the same instant can overwrite each other. Budgets may undercount slightly.

## Upgrade to a permanent database (optional, free)

Worth doing once there are readers you would hate to lose, or history you want to keep for certain.

1. Vercel dashboard, the project, **Storage**, **Create Database**, **Upstash Redis**, free plan, connect it to the project. That sets `KV_REST_API_URL` and `KV_REST_API_TOKEN` for you. (`UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` work too.)
2. Redeploy. Nothing else changes: the app switches driver by itself, and browsers re-register their subscriptions on their next visit.

Optional: `TELEMETRY_TOKEN` (any long random string) enables the admin summary at `GET /api/telemetry?token=...`.

## What is stored

| Key | Content | TTL / cap |
|---|---|---|
| `archive:<edition>:<YYYY-MM-DD>` | list of hourly snapshots for that UTC day: per story title, link, source, publishedAt, rankScore, cluster id and aliases, top entities, topic ids (about 60 stories, tens of KB per snapshot) | 30 days, at most 26 per day |
| `archive:index:<edition>` | hour buckets that have a snapshot | 30 days, 744 entries |
| `archive:claim:<edition>:<hour>` | counter so each hour is archived once, even across instances | 2 hours |
| `telemetry:events` | recent events: `chat`, `intel`, `feedback` (see below); per instance unless on Redis | 1000 newest, 30 days |
| `brief:<edition>` | the last good news set: a cold server opens instantly, and if every source fails readers keep these stories (marked as not up to date) instead of an empty page | 24 h |
| `dropped:<edition>` | stories that left the ranking but are under 72 hours old, filed in batches of 16 or more (the latest 32 also travel inside `brief:<edition>`), so shared links, followed stories, alerts and the quiz still open them; read only when a story is not in the edition | 72 h |
| `intel:<story>`, `framing:<story>` | the AI analysis of a story and the comparison of how outlets framed it, for the set of articles it was written from: written once for all readers, not once per server. A server without one looks for it at most every 10 minutes, or every minute before it would ask a model | 72 h |
| `push:subs:<n>`, `push:sent:<n>` | push subscriptions with preferences; what each got in the last 24 h | until removed |
| `push:vapid`, `push:run` | the site's push key pair; the last dispatch run | until replaced |
| `budget:chat:*`, `budget:web:*`, `budget:analysis:*`, `scope:strike:*` | daily budgets and off-topic strikes, per reader (by network address) | 25 h / 2 h |
| `budget:ai:<provider>:<day>` | model calls the whole site made that day | 26 h |
| `rl:<scope>:<address>:<window>` | rate-limit counters, on every API route; in memory unless Redis is set | one window |
| `identity:<edition>` | previous cluster snapshot used to keep story ids stable across refreshes | set by the ingest stream |

Telemetry holds no personal data: no IPs, no cookies, no chat text. A thumbs-down stores the rating, provider and a scrubbed 200-character excerpt of the question (emails, phone numbers and links removed); a thumbs-up stores no text. Server events carry only provider, model, latency, cache/fallback flags and citation counts.

## Failure behaviour

Nothing here throws. A failed or slow operation (1.5 s for Redis, 2 s for the Runtime Cache) is served from this instance's memory instead, so a storage outage cannot take a page down. After three failures in a row the store is left alone for 20 seconds, so an outage costs one short wait, not one per request. What is written to memory during an outage is not copied back.

## Spending limits

Past a limit the feature falls back to its version without AI. All are environment variables; `0` turns that use off.

Analyses prepared in the background, before anyone opens the story, are made two at a time and never with OpenRouter.

| Variable | Default | Counts |
|---|---|---|
| `CHAT_DAILY_LIMIT`, `ANALYSIS_DAILY_LIMIT`, `WEB_SEARCH_DAILY_LIMIT` | 150, 200, 8 | per reader per day |
| `WEB_SEARCH_DAILY_CAP` | 250 | web searches by the whole site per day |
| `AI_DAILY_CAP` | 5000 | Gemini calls by the whole site per day |
| `OPENROUTER_DAILY_CAP` | 500 | OpenRouter calls (paid) by the whole site per day |

## Endpoints

- `GET /api/archive?edition=&day=YYYY-MM-DD` - snapshots for a day (default today) plus the list of days that exist.
- `GET /api/trends?edition=&days=7` - entity and topic frequency per day, rising entities, recurring stories (`days` 1-30).
- `POST /api/telemetry` - reader feedback `{ type: 'feedback', rating: 'up'|'down', provider?, question? }`, 20 requests per IP per minute.
- `GET /api/telemetry?token=` - admin summary: chat count, cache-hit rate, provider mix, fallback share, grounding rate, thumbs by provider, p50/p95 latency. Add `&recent=50` for raw recent events.

## Wiring other streams

- Ingest calls `archiveBrief(edition, brief)` after each build (under `keepAlive`); it is idempotent per hour and never throws.
- The chat and intel routes call `recordEvent(type, data)`; the chat widget calls `sendFeedback({ rating, provider, question })` from `lib/client/telemetry.js` only when the reader clicks a thumb.
