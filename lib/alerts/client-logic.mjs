/**
 * Pure client-side logic for Meridian Alerts. No DOM, no storage, no fetch:
 * everything here takes state in and hands state out, so it is unit-tested
 * under node (tests/alerts-client.test.mjs) and `lib/client/alerts.js` is only
 * the thin browser shell around it.
 *
 * Stored shape (localStorage['meridian.alerts.v1']):
 *   {
 *     v: 1,
 *     prefs,                      // lib/alerts/match.mjs normalizePrefs
 *     setup: { done, dismissedAt, enabledAt },
 *     seen: { [alertId]: firstSeenTs },
 *     inbox: Alert[],             // newest story first, each with receivedAt and
 *                                 // optional readAt / notifiedAt / notifiedVia / skip
 *     sent: number[],             // timestamps of interruptions (toast + system) for the daily cap
 *     lastToastAt, lastPollAt,
 *     push: { endpoint, auth } | null,
 *     pushInfo: { available, publicKey, at },
 *     nudge: { shownAt, dismissedAt, count },
 *     visits: { count, lastAt },
 *   }
 */

import { DEFAULT_PREFS, normalizePrefs, shouldNotify, tierFor } from './match.mjs';

export const STORE_KEY = 'meridian.alerts.v1';
export const STATE_VERSION = 1;

export const INBOX_MAX = 40;
export const INBOX_MAX_AGE_MS = 72 * 36e5;
export const SEEN_MAX = 300;
export const SEEN_MAX_AGE_MS = 14 * 864e5;
/** Only alerts whose story is at most this old may interrupt (toast or system). */
export const STALE_TOAST_MS = 3 * 36e5;
export const TOAST_SPACING_MS = 5 * 60e3;
export const DAY_MS = 864e5;
export const NUDGE_SNOOZE_MS = 14 * DAY_MS;
export const VISIT_GAP_MS = 30 * 60e3;

export const TIER_META = {
  critical: { label: 'Critical', rank: 3, live: true },
  breaking: { label: 'Breaking', rank: 2, live: true },
  notable: { label: 'Notable', rank: 1, live: false },
};
const TIERS = Object.keys(TIER_META);

const finite = (n, d = 0) => (Number.isFinite(Number(n)) ? Number(n) : d);
const str = (v, max = 400) => (typeof v === 'string' ? v.slice(0, max) : '');

/* ------------------------------ state ------------------------------ */

export function emptyState() {
  return {
    v: STATE_VERSION,
    prefs: normalizePrefs({}),
    setup: { done: false, dismissedAt: 0, enabledAt: 0 },
    seen: {},
    preread: {},
    inbox: [],
    sent: [],
    lastToastAt: 0,
    lastPollAt: 0,
    push: null,
    pushInfo: { available: false, publicKey: '', at: 0 },
    nudge: { shownAt: 0, dismissedAt: 0, count: 0 },
    visits: { count: 0, lastAt: 0 },
  };
}

/** Same-origin relative path or null. Blocks `//host`, `javascript:` and absolute foreign URLs. */
export function safeInternalUrl(url, origin = '') {
  if (typeof url !== 'string' || !url) return null;
  const u = url.trim();
  if (origin && u.startsWith(origin) && u.charAt(origin.length) === '/') return safeInternalUrl(u.slice(origin.length));
  if (!u.startsWith('/') || u.startsWith('//') || u.startsWith('/\\') || /[\u0000-\u001f]/.test(u)) return null;
  return u.slice(0, 1200);
}

/** Validate one alert from the feed or from storage; null when unusable. */
export function sanitizeAlert(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = str(raw.id, 120);
  const title = str(raw.title, 200).trim();
  const url = safeInternalUrl(raw.url);
  const tier = TIERS.includes(raw.tier) ? raw.tier : tierFor(raw.score);
  if (!id || !title || !url || !tier) return null;
  const firstSeenAt = finite(raw.firstSeenAt, 0);
  return {
    id,
    kind: raw.kind === 'market' ? 'market' : 'story',
    tier,
    score: Math.max(0, Math.min(100, finite(raw.score, 0))),
    title,
    why: raw.why ? str(raw.why, 220) : null,
    reasons: (Array.isArray(raw.reasons) ? raw.reasons : []).filter((r) => typeof r === 'string').slice(0, 4).map((r) => r.slice(0, 80)),
    topics: (Array.isArray(raw.topics) ? raw.topics : []).filter((t) => typeof t === 'string').slice(0, 8),
    edition: raw.edition === 'finance' ? 'finance' : 'geopolitics',
    clusterId: raw.clusterId ? str(raw.clusterId, 80) : null,
    outlets: Math.max(0, Math.round(finite(raw.outlets, 0))),
    sources: (Array.isArray(raw.sources) ? raw.sources : []).filter((s) => typeof s === 'string').slice(0, 4).map((s) => s.slice(0, 60)),
    firstSeenAt,
    updatedAt: finite(raw.updatedAt, firstSeenAt),
    url,
  };
}

/** A feed response -> validated alerts (+ push availability). Tolerates anything. */
export function sanitizeFeed(json) {
  const alerts = (Array.isArray(json?.alerts) ? json.alerts : []).map(sanitizeAlert).filter(Boolean);
  const push = json?.push && typeof json.push === 'object' ? json.push : {};
  return {
    generatedAt: finite(json?.generatedAt, 0),
    alerts,
    push: { available: Boolean(push.available) && typeof push.publicKey === 'string' && push.publicKey.length > 20, publicKey: typeof push.publicKey === 'string' ? push.publicKey.slice(0, 200) : '' },
  };
}

function sanitizeInboxItem(raw) {
  const base = sanitizeAlert(raw);
  if (!base) return null;
  const item = { ...base, receivedAt: finite(raw.receivedAt, 0) };
  if (raw.readAt) item.readAt = finite(raw.readAt, 0);
  if (raw.notifiedAt) {
    item.notifiedAt = finite(raw.notifiedAt, 0);
    item.notifiedVia = raw.notifiedVia === 'system' ? 'system' : 'toast';
  }
  if (typeof raw.skip === 'string') item.skip = raw.skip.slice(0, 30);
  return item;
}

/** Sanitise whatever was in storage (any age, any corruption) into a current state. */
export function migrateState(raw, now = Date.now()) {
  const base = emptyState();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const s = raw;
  const setup = s.setup && typeof s.setup === 'object' ? s.setup : {};
  const nudge = s.nudge && typeof s.nudge === 'object' ? s.nudge : {};
  const visits = s.visits && typeof s.visits === 'object' ? s.visits : {};
  const info = s.pushInfo && typeof s.pushInfo === 'object' ? s.pushInfo : {};
  const push =
    s.push && typeof s.push === 'object' && typeof s.push.endpoint === 'string' && s.push.endpoint.startsWith('https://') && typeof s.push.auth === 'string' && s.push.auth
      ? {
          endpoint: s.push.endpoint.slice(0, 1000),
          auth: s.push.auth.slice(0, 200),
          key: typeof s.push.key === 'string' ? s.push.key.slice(0, 200) : '', // site key it was made with
          syncedAt: finite(s.push.syncedAt, 0), // last time the server confirmed it
        }
      : null;
  const seen = {};
  if (s.seen && typeof s.seen === 'object' && !Array.isArray(s.seen)) {
    for (const [id, ts] of Object.entries(s.seen).slice(0, SEEN_MAX * 2)) {
      if (typeof id === 'string' && id.length <= 120 && Number.isFinite(Number(ts))) seen[id] = Number(ts);
    }
  }
  const out = {
    ...base,
    prefs: normalizePrefs(s.prefs),
    setup: {
      done: Boolean(setup.done),
      dismissedAt: finite(setup.dismissedAt, 0),
      enabledAt: finite(setup.enabledAt, 0),
    },
    seen,
    inbox: trimInbox((Array.isArray(s.inbox) ? s.inbox : []).map(sanitizeInboxItem).filter(Boolean), now),
    sent: (Array.isArray(s.sent) ? s.sent : []).map(Number).filter((t) => Number.isFinite(t) && now - t < DAY_MS && t <= now + 60e3).slice(-60),
    lastToastAt: finite(s.lastToastAt, 0),
    lastPollAt: finite(s.lastPollAt, 0),
    push,
    pushInfo: { available: Boolean(info.available), publicKey: typeof info.publicKey === 'string' ? info.publicKey.slice(0, 200) : '', at: finite(info.at, 0) },
    nudge: { shownAt: finite(nudge.shownAt, 0), dismissedAt: finite(nudge.dismissedAt, 0), count: Math.max(0, Math.round(finite(nudge.count, nudge.shownAt ? 1 : 0))) },
    visits: { count: Math.max(0, Math.round(finite(visits.count, 0))), lastAt: finite(visits.lastAt, 0) },
  };
  out.preread = {};
  if (s.preread && typeof s.preread === 'object' && !Array.isArray(s.preread)) {
    for (const [id, ts] of Object.entries(s.preread).slice(0, 100)) {
      if (typeof id === 'string' && id.length <= 120 && Number.isFinite(Number(ts)) && now - Number(ts) < SEEN_MAX_AGE_MS) out.preread[id] = Number(ts);
    }
  }
  out.seen = pruneSeen(out.seen, now);
  return out;
}

export function pruneSeen(seen, now = Date.now()) {
  const entries = Object.entries(seen).filter(([, ts]) => now - ts < SEEN_MAX_AGE_MS);
  entries.sort((a, b) => b[1] - a[1]);
  return Object.fromEntries(entries.slice(0, SEEN_MAX));
}

/* ------------------------------ inbox ------------------------------ */

const sortKey = (a) => a.firstSeenAt || a.receivedAt || 0;

/** Newest story first (ties: higher score), then capped by count and age. */
export function trimInbox(inbox, now = Date.now(), { max = INBOX_MAX, maxAgeMs = INBOX_MAX_AGE_MS } = {}) {
  return [...inbox]
    .filter((a) => now - (sortKey(a) || now) < maxAgeMs)
    .sort((a, b) => sortKey(b) - sortKey(a) || b.score - a.score)
    .slice(0, max);
}

const TIER_ORDER = { critical: 3, breaking: 2, notable: 1 };

/** Panel order: unread before read, then the more serious tier, then the newer story. */
export function panelOrder(inbox) {
  return [...inbox].sort(
    (a, b) =>
      Number(!!a.readAt) - Number(!!b.readAt) ||
      (TIER_ORDER[b.tier] || 0) - (TIER_ORDER[a.tier] || 0) ||
      sortKey(b) - sortKey(a)
  );
}

export function unreadCount(stateOrInbox) {
  const inbox = Array.isArray(stateOrInbox) ? stateOrInbox : stateOrInbox?.inbox || [];
  return inbox.reduce((n, a) => n + (a.readAt ? 0 : 1), 0);
}

export function markRead(state, ids, now = Date.now()) {
  const all = ids === 'all';
  const list = Array.isArray(ids) ? ids : [ids];
  const set = new Set(list);
  let changed = false;
  const inbox = state.inbox.map((a) => {
    if (a.readAt || !(all || set.has(a.id))) return a;
    changed = true;
    return { ...a, readAt: now };
  });
  // An id we have not received yet (opened from a link on a fresh device): remember it
  // so that when the feed delivers it, it arrives already read and never interrupts.
  let preread = state.preread || {};
  if (!all) {
    const known = new Set(state.inbox.map((a) => a.id));
    for (const id of list) {
      if (typeof id === 'string' && id && !known.has(id) && !preread[id]) {
        preread = { ...preread, [id]: now };
        changed = true;
      }
    }
  }
  return changed ? { ...state, inbox, preread } : state;
}

/**
 * Fold a validated feed into the stored state.
 * Returns the next state and the alerts that were never seen before.
 * An id already in `seen` never re-enters the inbox, so dismissed or trimmed
 * stories cannot come back as "new".
 */
export function mergeFeed(state, feed, now = Date.now()) {
  const incoming = Array.isArray(feed) ? feed : feed?.alerts || [];
  const byId = new Map(state.inbox.map((a) => [a.id, a]));
  const seen = { ...state.seen };
  const fresh = [];
  for (const raw of incoming) {
    const a = sanitizeAlert(raw);
    if (!a) continue;
    const existing = byId.get(a.id);
    if (existing) {
      const escalated = TIER_META[a.tier].rank > TIER_META[existing.tier].rank;
      const next = { ...existing, ...a, receivedAt: existing.receivedAt, firstSeenAt: existing.firstSeenAt || a.firstSeenAt };
      if (escalated && next.skip === 'not-wanted') delete next.skip;
      byId.set(a.id, next);
    } else if (!seen[a.id]) {
      const item = { ...a, receivedAt: now };
      if (state.preread && state.preread[a.id]) {
        item.readAt = state.preread[a.id];
        item.skip = 'read';
      }
      byId.set(a.id, item);
      seen[a.id] = now;
      if (!item.readAt) fresh.push(item);
    }
  }
  return {
    state: {
      ...state,
      inbox: trimInbox([...byId.values()], now),
      seen: pruneSeen(seen, now),
      lastPollAt: now,
    },
    fresh,
  };
}

/* ------------------------ who gets interrupted ------------------------ */

export function countSentLast24h(sent, now = Date.now()) {
  return (sent || []).filter((t) => now - t < DAY_MS && t <= now + 60e3).length;
}

/** Is this alert's story young enough to interrupt someone? */
export function isFreshEnough(alert, now = Date.now()) {
  const t = alert.firstSeenAt || alert.receivedAt || 0;
  return t > 0 && now - t <= STALE_TOAST_MS;
}

/** Before setup only the big ones may interrupt, and never via system notifications. */
export function effectivePrefs(state) {
  if (state.setup?.done) return state.prefs;
  return { ...state.prefs, mode: 'breaking', local: false };
}

const TRANSIENT = new Set(['quiet-hours', 'paused', 'daily-cap']);

/**
 * Decide, for every inbox item not yet handled, whether it should interrupt now.
 * Pure: returns actions; `applyActions` records them.
 *   toast  - show the in-app toast (visible tab; one per TOAST_SPACING_MS, highest score first)
 *   system - registration.showNotification (hidden tab, permission granted, prefs.local)
 *   skip   - will never interrupt (not wanted, stale, ...)
 * Items that are wanted but blocked for now (quiet hours, daily cap, the toast
 * spacing, hidden without permission) stay pending until they go stale.
 */
export function planDelivery(state, { now = Date.now(), interests = [], visible = true, canSystem = false } = {}) {
  const prefs = effectivePrefs(state);
  const actions = [];
  let planned = 0;
  let toastPlanned = false;
  const toastReady = now - (state.lastToastAt || 0) >= TOAST_SPACING_MS;
  const pending = state.inbox.filter((a) => !a.notifiedAt && !a.skip && !a.readAt).sort((a, b) => b.score - a.score || sortKey(b) - sortKey(a));
  for (const a of pending) {
    if (!isFreshEnough(a, now)) {
      actions.push({ id: a.id, action: 'skip', reason: 'stale' });
      continue;
    }
    const d = shouldNotify({ alert: a, prefs, now, sentLast24h: countSentLast24h(state.sent, now) + planned, interests });
    if (!d.notify) {
      if (!TRANSIENT.has(d.reason)) actions.push({ id: a.id, action: 'skip', reason: d.reason });
      continue;
    }
    if (visible) {
      if (toastReady && !toastPlanned) {
        toastPlanned = true;
        planned += 1;
        actions.push({ id: a.id, action: 'toast', reason: d.reason });
      }
    } else if (canSystem && prefs.local) {
      planned += 1;
      actions.push({ id: a.id, action: 'system', reason: d.reason });
    }
  }
  return actions;
}

export function applyActions(state, actions, now = Date.now()) {
  if (!actions.length) return state;
  const by = new Map(actions.map((a) => [a.id, a]));
  let sent = (state.sent || []).filter((t) => now - t < DAY_MS);
  let lastToastAt = state.lastToastAt;
  const inbox = state.inbox.map((a) => {
    const act = by.get(a.id);
    if (!act) return a;
    if (act.action === 'skip') return { ...a, skip: act.reason };
    sent = [...sent, now];
    if (act.action === 'toast') lastToastAt = now;
    return { ...a, notifiedAt: now, notifiedVia: act.action === 'system' ? 'system' : 'toast' };
  });
  return { ...state, inbox, sent: sent.slice(-60), lastToastAt };
}

/* ------------------------------ prefs ------------------------------ */

export function updatePrefs(state, patch, { tzOffset } = {}) {
  const merged = { ...state.prefs, ...patch, quiet: { ...state.prefs.quiet, ...(patch.quiet || {}) } };
  if (Number.isFinite(tzOffset)) merged.tzOffset = tzOffset;
  return { ...state, prefs: normalizePrefs(merged) };
}

/** `kind`: '1h' | '8h' | 'tomorrow' (next 07:00 reader-local, at least an hour away). */
export function pauseUntil(kind, now = Date.now(), tzOffset = 0) {
  if (kind === '1h') return now + 36e5;
  if (kind === '8h') return now + 8 * 36e5;
  const shifted = now + tzOffset * 60e3;
  const d = new Date(shifted);
  let target = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 7, 0, 0) - tzOffset * 60e3;
  while (target < now + 36e5) target += DAY_MS;
  return target;
}

export function isPaused(prefs, now = Date.now()) {
  return Boolean(prefs.pausedUntil && prefs.pausedUntil > now);
}

/** "7:00 AM" in the reader's timezone (offset in minutes east of UTC). */
export function clockLabel(ts, tzOffset = 0) {
  const d = new Date(ts + tzOffset * 60e3);
  const h = d.getUTCHours();
  const m = d.getUTCMinutes();
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}

export function hhmmLabel(hhmm) {
  const h = Number(hhmm.slice(0, 2));
  return `${h % 12 || 12}:${hhmm.slice(3)} ${h < 12 ? 'AM' : 'PM'}`;
}

export function pausedLabel(prefs, now = Date.now()) {
  if (!isPaused(prefs, now)) return '';
  const until = prefs.pausedUntil;
  const sameDay = new Date(until + prefs.tzOffset * 60e3).getUTCDate() === new Date(now + prefs.tzOffset * 60e3).getUTCDate();
  return `Paused until ${clockLabel(until, prefs.tzOffset)}${sameDay ? '' : ' tomorrow'}`;
}

/* ------------------------------ time ------------------------------ */

export function ageLabel(ts, now = Date.now()) {
  const diff = Math.max(0, now - ts);
  if (!ts || diff < 45e3) return 'just now';
  const mins = Math.round(diff / 60e3);
  if (mins < 60) return `${mins} min ago`;
  const hrs = Math.floor(diff / 36e5);
  if (hrs < 24) return `${hrs} h ago`;
  if (hrs < 48) return 'yesterday';
  return `${Math.floor(hrs / 24)} d ago`;
}

export function firstReportedLabel(ts, now = Date.now()) {
  const a = ageLabel(ts, now);
  return a === 'just now' ? 'First reported just now' : `First reported ${a}`;
}

export function outletsLabel(n) {
  return n > 1 ? `${n} outlets` : '';
}

/** "6 outlets · 25 min ago" */
export function metaLine(alert, now = Date.now()) {
  return [outletsLabel(alert.outlets), ageLabel(alert.firstSeenAt || alert.receivedAt, now)].filter(Boolean).join(' · ');
}

/* --------------------------- quiet hours --------------------------- */

export function quietSummary(prefs) {
  if (!prefs.quiet.on) return 'Off';
  return `${hhmmLabel(prefs.quiet.start)} to ${hhmmLabel(prefs.quiet.end)}`;
}

/* ------------------------------ nudge ------------------------------ */

/** A new "session" is a visit after at least VISIT_GAP_MS away (or the first one). */
export function recordVisit(state, now = Date.now()) {
  if (state.visits.lastAt && now - state.visits.lastAt < VISIT_GAP_MS) return state;
  return { ...state, visits: { count: state.visits.count + 1, lastAt: now } };
}

/**
 * The bell tooltip: second visit on, never after setup, and after it has been
 * shown or dismissed it stays quiet for 14 days. At most two showings in total.
 */
export function shouldShowNudge(state, now = Date.now()) {
  if (state.setup.done) return false;
  if (state.visits.count < 2) return false;
  if ((state.nudge.count || 0) >= 2) return false;
  const last = Math.max(state.nudge.shownAt || 0, state.nudge.dismissedAt || 0);
  return !last || now - last >= NUDGE_SNOOZE_MS;
}

/* ----------------------------- platform ----------------------------- */

/**
 * @param {{ua?:string, platform?:string, maxTouchPoints?:number, standalone?:boolean,
 *          hasNotification?:boolean, hasServiceWorker?:boolean, hasPushManager?:boolean,
 *          secure?:boolean}} env
 * @returns {{kind:'ok'|'ios-install'|'unsupported', ios:boolean, installed:boolean, canPush:boolean, reason?:string}}
 */
export function classifyPlatform(env = {}) {
  const ua = env.ua || '';
  const ios = /iPad|iPhone|iPod/.test(ua) || (env.platform === 'MacIntel' && (env.maxTouchPoints || 0) > 1);
  const installed = Boolean(env.standalone);
  const canPush = Boolean(env.hasNotification && env.hasServiceWorker && env.hasPushManager && env.secure !== false);
  if (ios && !installed) return { kind: 'ios-install', ios, installed, canPush: false, reason: 'ios-not-installed' };
  if (!env.hasNotification || !env.hasServiceWorker || env.secure === false) {
    return { kind: 'unsupported', ios, installed, canPush: false, reason: env.secure === false ? 'insecure' : 'no-notifications' };
  }
  return { kind: 'ok', ios, installed, canPush };
}

/**
 * One row per delivery channel for the settings page and panel footer.
 * `permission` is Notification.permission ('granted' | 'denied' | 'default' | 'unsupported').
 */
export function channelStatus({ platform, permission, prefs, push, pushInfo }) {
  const system =
    platform.kind === 'unsupported' || platform.kind === 'ios-install'
      ? { state: 'unavailable', label: platform.kind === 'ios-install' ? 'Add to Home Screen first' : 'Not supported here' }
      : permission === 'denied'
        ? { state: 'blocked', label: 'Blocked in browser settings' }
        : permission === 'granted' && prefs.local
          ? { state: 'on', label: 'On' }
          : { state: 'off', label: 'Off' };
  const background = !pushInfo?.available
    ? null
    : !platform.canPush
      ? { state: 'unavailable', label: 'Not supported here' }
      : push && permission === 'granted'
        ? { state: 'on', label: 'On' }
        : { state: 'off', label: 'Off' };
  return { inApp: { state: 'on', label: 'On' }, system, background };
}

/** One quiet sentence for the panel footer. */
export function channelSummary(ch) {
  if (ch.background?.state === 'on') return 'In-app, system and background alerts are on';
  if (ch.system.state === 'on') return 'In-app and system alerts are on';
  if (ch.system.state === 'blocked') return 'In-app alerts only. System alerts are blocked';
  return 'In-app alerts only';
}

/* ------------------------- system notification ------------------------- */

export function notificationBody(alert) {
  const lead = TIER_META[alert.tier]?.label || '';
  const rest = alert.why || (alert.reasons || []).join(' · ') || '';
  return [lead, rest].filter(Boolean).join(' · ').slice(0, 220);
}

/** Same visual contract as the push dispatcher: tag=id, one "Read now" action, critical sticks. */
export function notificationSpec(alert, now = Date.now()) {
  return {
    title: alert.title.slice(0, 140),
    options: {
      body: notificationBody(alert),
      tag: alert.id,
      icon: '/icons/icon-192.png',
      badge: '/icons/badge-96.png',
      timestamp: alert.firstSeenAt || now,
      requireInteraction: alert.tier === 'critical',
      actions: [{ action: 'open', title: 'Read now' }],
      data: { id: alert.id, url: alert.url, tier: alert.tier },
    },
  };
}

export function sampleAlert(now = Date.now()) {
  return {
    id: `sample:${Math.floor(now / 1000)}`,
    kind: 'story',
    tier: 'breaking',
    score: 78,
    title: 'This is what a Meridian alert looks like',
    why: 'Only big, new or unexpected stories reach you, a few at most each day.',
    reasons: ['Sample alert'],
    topics: [],
    edition: 'geopolitics',
    clusterId: null,
    outlets: 0,
    sources: [],
    firstSeenAt: now,
    updatedAt: now,
    url: '/alerts',
  };
}

/* ------------------------------ landing ------------------------------ */

/** Query params of an alert landing URL. */
export function parseLanding(search = '') {
  const p = new URLSearchParams(search.startsWith('?') ? search : `?${search}`);
  if (p.get('from') !== 'alert') return null;
  const ask = (p.get('ask') || '').trim().slice(0, 300);
  const aid = (p.get('aid') || '').slice(0, 120);
  const edition = p.get('edition') === 'finance' ? 'finance' : p.get('edition') === 'geopolitics' ? 'geopolitics' : '';
  return { from: 'alert', aid, ask, edition };
}

/** The same URL without the alert-landing params (history.replaceState). */
export function stripLandingParams(search = '') {
  const p = new URLSearchParams(search.startsWith('?') ? search : `?${search}`);
  for (const k of ['from', 'aid', 'ask']) p.delete(k);
  const q = p.toString();
  return q ? `?${q}` : '';
}

/** Next stories for "Continue with today's brief": best-scored, one per cluster, not the current one. */
export function continueStories(articles, currentClusterId, limit = 3) {
  const seen = new Set(currentClusterId ? [currentClusterId] : []);
  const out = [];
  for (const a of articles || []) {
    const key = a.clusterId || a.id;
    if (!a.title || !key || seen.has(key) || !a.clusterId) continue;
    seen.add(key);
    out.push(a);
    if (out.length >= limit) break;
  }
  return out;
}

/* ------------------------------ push ------------------------------ */

/** VAPID public key (URL-safe base64) -> Uint8Array for pushManager.subscribe. */
export function urlBase64ToUint8Array(b64) {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/** Was a subscription (its `options.applicationServerKey`) made with this site key? Unknown counts as yes. */
export function subscribedWithKey(applicationServerKey, publicKey) {
  if (!applicationServerKey) return true;
  const have = new Uint8Array(applicationServerKey);
  const want = urlBase64ToUint8Array(publicKey);
  return have.length === want.length && have.every((b, i) => b === want[i]);
}

/** Preferences as the server needs them: it cannot see the reader's interests, so an empty topic list carries them. */
export function pushPrefs(prefs, interests = []) {
  return prefs.topics?.length ? prefs : { ...prefs, topics: interests.slice(0, 12) };
}

/** Pick the endpoint/auth proof out of PushSubscription.toJSON(). */
export function subscriptionProof(json) {
  const endpoint = json?.endpoint;
  const auth = json?.keys?.auth;
  if (typeof endpoint !== 'string' || !endpoint.startsWith('https://') || typeof auth !== 'string' || !auth) return null;
  return { endpoint, auth };
}

export { DEFAULT_PREFS };
