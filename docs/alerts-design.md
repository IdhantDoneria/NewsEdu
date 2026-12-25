# Meridian Alerts: design and contracts

Goal: tell a reader when something genuinely important, new or unexpected happens, in their interests, and land them inside the Meridian app on that story with the rest of the brief one tap away. Not a digest, not a headline firehose: at most a few interruptions a day, each one earned.

## Channels (all share one alert feed)
1. **In-app**: bell + inbox panel, live toast while the app is open. Needs nothing.
2. **System notifications while the app is open** (tab or installed PWA, even backgrounded): the page polls the feed and calls `registration.showNotification`. Needs only the browser permission.
3. **Background Web Push** (app closed): Vercel Schedules calls `GET /api/alerts/tick`, which rebuilds the news and pushes new alerts to the subscriptions in the Meridian Store (`docs/alerts.md`, `docs/storage.md`). It needs a shared store, so it is off in local dev (routes answer 503 `push-not-configured`, feed says `push.available=false`). Every client path must work with it off.

## Alert object (`lib/alerts/detect.mjs` produces, everything else consumes)
```
{
  id: 'c1a2b3' | 'mkt:brent:2026-12-25',   // story: cluster id; market: mkt:<assetKey>:<UTC date>
  kind: 'story' | 'market',
  tier: 'critical' | 'breaking' | 'notable',  // from lib/alerts/match.mjs tierFor(score)
  score: 0-100,
  title: string,            // <= 140 chars, the lead headline (market: "Brent crude jumps 6.2% to 91.40")
  why: string | null,       // <= 160 chars, one line on why it matters; from stored story intel if present, else a factual template; never invented
  reasons: string[],        // short signal chips, e.g. ['6 outlets in 40 min', 'first reported 25 min ago']
  topics: string[],         // topic ids (lib/intelligence/topics.mjs)
  edition: 'geopolitics' | 'finance',
  clusterId: string | null,
  outlets: number,          // distinct independent outlets
  sources: string[],        // up to 4 outlet names
  firstSeenAt: number,      // ms, earliest article of the story (market: when the move was first seen)
  updatedAt: number,        // ms, latest article
  url: string,              // landing URL: story '/story/<id>?edition=<ed>&from=alert&aid=<id>'; market '/?edition=finance&from=alert&aid=<id>&ask=<urlencoded question>'
}
```
`GET /api/alerts` -> `{ generatedAt, alerts: Alert[] /* score desc, only >= notable, max 12 */, push: { available: boolean, publicKey?: string } }`, `Cache-Control: s-maxage=60, stale-while-revalidate=120`.

## Preferences (`lib/alerts/match.mjs`, already written and tested)
`normalizePrefs`, `shouldNotify({alert, prefs, now, sentLast24h, interests})`, `inQuietHours`, `tierFor`, `TIER_MIN_SCORE` (critical 85, breaking 70, notable 55). Modes: `breaking` (only breaking+critical), `balanced` (default: breaking+critical, plus notable that matches topics or interests), `more` (all notable). Quiet hours default 23:00-07:00 in the reader's timezone (`tzOffset` minutes east of UTC), critical bypasses. Daily cap default 4, critical bypasses.

## Detection quality bar (backend)
Expect on a normal news day: <= 1 critical, <= 3 breaking, <= 8 notable across both editions. A story qualifies only if it is NEW or sharply ESCALATING: first reported recently (not a multi-day continuing story), confirmed by several independent outlets quickly (velocity and breadth), AND either high-impact (severity vocabulary: deaths, attacks, coups, resignations, defaults, halts, emergency actions, record moves, major M&A, large numbers) or surprising (abrupt/sudden/unprecedented/first-ever/shock). Opinion, explainers, live blogs, sports, entertainment and routine data releases never alert. Market alerts come from live prices (`lib/markets.mjs getAssetQuotes`): one asset per alert, only for outsized single-session moves (Brent/WTI >= 5%, gold >= 3%, S&P 500 >= 2.5%, Nasdaq >= 3%, VIX >= +25%, USD/INR >= 1%, US 10Y yield >= 12 bp, Bitcoin >= 8%), at most 2 per day. Tune thresholds on `tests/fixtures/snapshots/*` and report the counts.

## Client storage (`lib/client/alerts.js`)
`localStorage['meridian.alerts.v1'] = { prefs, setup: { done, dismissedAt }, seen: {id: ts}, inbox: Alert[] (last 40, newest first, with receivedAt), lastPollAt, push: { endpoint, auth } | null, nudge: { shownAt } }`. All reads/writes try/catch; the app must render without storage.

## Push routes (all JSON; 503 `{error:'push-not-configured'}` without a shared store)
- `GET  /api/alerts/push/config` -> `{ available, publicKey }`
- `POST /api/alerts/push/subscribe` `{ subscription: PushSubscriptionJSON, prefs }` -> `{ ok: true }`
- `POST /api/alerts/push/prefs` `{ endpoint, auth, prefs }`
- `POST /api/alerts/push/unsubscribe` `{ endpoint, auth }`
- `POST /api/alerts/push/test` `{ endpoint, auth }` (sends one sample alert to that subscription; 1 per minute)
`auth` (the subscription's `keys.auth`) is the proof of ownership for update/unsubscribe/test.

## Service worker push contract (`public/sw.js`)
Dispatcher payload (JSON): `{ id, tier, title, body, url, tag, ts, test? }`. `push` handler shows the notification (`tag` = alert id so repeats replace, `requireInteraction` only for critical, icon `/icons/icon-192.png`, badge `/icons/badge-96.png`, one action "Read now"), sets the app badge when supported. `notificationclick` focuses an existing window and navigates it to `url` (else opens it), then `postMessage({type:'alert-opened', id})`. `pushsubscriptionchange` re-subscribes and posts the new subscription to `/api/alerts/push/subscribe`.

## UX bar (frontend)
Premium, calm, editorial; consistent with the site's paper/ink/accent system. No emoji, no generic pop-up look.
- **Bell** in the top bar (front page and the intel pages): unread count badge, one gentle ring when a new alert arrives, accessible name "Alerts, N unread".
- **Panel**: popover on desktop, bottom sheet on phones; focus trap, Esc to close. Alert cards: tier label (Critical / Breaking / Notable, small caps with a quiet live dot for the first two), serif headline, one-line "why it matters", meta (outlets, age), unread marker. Calm empty state ("Nothing urgent. We only interrupt you when it matters."). Footer: settings link.
- **Live toast** while the app is open: one at a time, slides in, 9 s with a progress hairline that pauses on hover/focus, "Read now" and dismiss, `aria-live`, reduced-motion safe, never covers the chat button, at most one per 5 minutes.
- **Onboarding sheet** (never auto-opened on a first visit; offered by a one-time bell nudge on the second visit, or when the bell is tapped before setup): sensitivity as three radio cards ("Only the big ones", "Balanced", "More"), topic chips prefilled from the reader's interests, quiet hours toggle, then one primary button. Honest states: unsupported browser, iPhone/iPad not installed (explain Add to Home Screen), permission blocked (how to re-enable), enabling, success with "Send me a test alert".
- **Settings** at `/alerts`: the same controls plus pause (1 h, 8 h, until tomorrow), channel status, recent alerts.
- **Landing**: `from=alert` on a story shows a ribbon (tier, first reported X min ago, N outlets) and, below the story, "Continue with today's brief": the next three top stories of that edition and a link to the front page. Market alerts land on the front page with the chat open and the question prefilled (not auto-sent).
- Performance and safety: lazy-load the panel/sheet, poll `/api/alerts` every 60 s only while the tab is visible (every 5 min hidden), no layout shift, everything keyboard and screen-reader usable, never throw when storage, Notification or serviceWorker is missing.
