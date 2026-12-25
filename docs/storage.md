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
| `brief:<edition>` | the last built news set, shared so a cold server opens instantly | 30 minutes |
| `push:subs:<n>`, `push:sent:<n>` | push subscriptions with preferences; what each got in the last 24 h | until removed |
| `push:vapid`, `push:run` | the site's push key pair; the last dispatch run | until replaced |
| `budget:*`, `scope:strike:*` | daily chat and web-search budgets, off-topic strikes | 25 h / 2 h |
| `rl:telemetry:<hash>:<minute>` | per-IP rate-limit counter for feedback POSTs (hashed address) | 70 seconds |
| `identity:<edition>` | previous cluster snapshot used to keep story ids stable across refreshes | set by the ingest stream |

Telemetry holds no personal data: no IPs, no cookies, no chat text. A thumbs-down stores the rating, provider and a scrubbed 200-character excerpt of the question (emails, phone numbers and links removed); a thumbs-up stores no text. Server events carry only provider, model, latency, cache/fallback flags and citation counts.

## Failure behaviour

Nothing here throws. A failed or slow operation (1.5 s for Redis) is served from this instance's memory instead, so a storage outage cannot take a page down. What is written to memory during an outage is not copied back.

## Endpoints

- `GET /api/archive?edition=&day=YYYY-MM-DD` - snapshots for a day (default today) plus the list of days that exist.
- `GET /api/trends?edition=&days=7` - entity and topic frequency per day, rising entities, recurring stories (`days` 1-30).
- `POST /api/telemetry` - reader feedback `{ type: 'feedback', rating: 'up'|'down', provider?, question? }`, 20 requests per IP per minute.
- `GET /api/telemetry?token=` - admin summary: chat count, cache-hit rate, provider mix, fallback share, grounding rate, thumbs by provider, p50/p95 latency. Add `&recent=50` for raw recent events.

## Wiring other streams

- Ingest calls `archiveBrief(edition, brief)` after each build (under `keepAlive`); it is idempotent per hour and never throws.
- The chat and intel routes call `recordEvent(type, data)`; the chat widget calls `sendFeedback({ rating, provider, question })` from `lib/client/telemetry.js` only when the reader clicks a thumb.
