/**
 * Alert tiers, reader preferences and the "should this reader be notified?"
 * decision. Pure and dependency-free so the same file decides in three places:
 * the browser (in-app toasts and system notifications while the app is open),
 * the server feed, and the push dispatcher (copied into the Supabase Edge
 * Function bundle). Keep it free of imports.
 *
 * Tiers come from an alert's score (see detect.mjs): `critical` is rare enough
 * to be worth waking someone for, `breaking` is a major development, `notable`
 * is interesting only if it touches what the reader follows.
 */

export const TIER_MIN_SCORE = { critical: 85, breaking: 70, notable: 55 };
const TIER_RANK = { notable: 1, breaking: 2, critical: 3 };

/** The tier a score earns, or null when it is below `notable`. */
export function tierFor(score) {
  const s = Number(score);
  if (!Number.isFinite(s)) return null;
  if (s >= TIER_MIN_SCORE.critical) return 'critical';
  if (s >= TIER_MIN_SCORE.breaking) return 'breaking';
  if (s >= TIER_MIN_SCORE.notable) return 'notable';
  return null;
}

export const MODES = ['breaking', 'balanced', 'more'];

export const DEFAULT_PREFS = Object.freeze({
  v: 1,
  mode: 'balanced', // breaking: only the big ones | balanced: big ones + my topics | more: everything notable
  topics: [], // topic ids; empty means "use my interests"
  quiet: { on: true, start: '23:00', end: '07:00', criticalBypass: true },
  dailyCap: 4, // push + system notifications per rolling 24 h; critical alerts ignore it
  local: true, // system notifications while the app is open
  pausedUntil: 0, // ms timestamp
  tzOffset: 0, // minutes east of UTC (browser: -new Date().getTimezoneOffset())
});

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** Sanitise stored or posted preferences. Unknown fields are dropped. */
export function normalizePrefs(raw, { validTopics = null } = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const q = r.quiet && typeof r.quiet === 'object' ? r.quiet : {};
  const d = DEFAULT_PREFS;
  const topics = (Array.isArray(r.topics) ? r.topics : [])
    .filter((t) => typeof t === 'string' && /^[a-z0-9-]{2,40}$/.test(t) && (!validTopics || validTopics.includes(t)))
    .slice(0, 12);
  const cap = Math.round(Number(r.dailyCap));
  const tz = Math.round(Number(r.tzOffset));
  const paused = Number(r.pausedUntil);
  return {
    v: 1,
    mode: MODES.includes(r.mode) ? r.mode : d.mode,
    topics: [...new Set(topics)],
    quiet: {
      on: q.on === undefined ? d.quiet.on : Boolean(q.on),
      start: HHMM.test(q.start) ? q.start : d.quiet.start,
      end: HHMM.test(q.end) ? q.end : d.quiet.end,
      criticalBypass: q.criticalBypass === undefined ? d.quiet.criticalBypass : Boolean(q.criticalBypass),
    },
    dailyCap: Number.isFinite(cap) ? Math.min(8, Math.max(1, cap)) : d.dailyCap,
    local: r.local === undefined ? d.local : Boolean(r.local),
    pausedUntil: Number.isFinite(paused) && paused > 0 ? Math.round(paused) : 0,
    tzOffset: Number.isFinite(tz) ? Math.min(840, Math.max(-720, tz)) : d.tzOffset,
  };
}

const minutes = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));

/** Is `now` (ms) inside the reader's quiet hours, in their own timezone? */
export function inQuietHours(prefs, now = Date.now()) {
  if (!prefs.quiet?.on) return false;
  const local = new Date(now + (prefs.tzOffset || 0) * 60_000);
  const m = local.getUTCHours() * 60 + local.getUTCMinutes();
  const start = minutes(prefs.quiet.start);
  const end = minutes(prefs.quiet.end);
  if (start === end) return false;
  return start < end ? m >= start && m < end : m >= start || m < end;
}

/** Does the alert touch the reader's chosen topics, or else their interests? */
export function matchesTopics(alert, prefs, interests = []) {
  const wanted = prefs.topics?.length ? prefs.topics : interests;
  if (!wanted.length) return false;
  return (alert.topics || []).some((t) => wanted.includes(t));
}

/**
 * Decide whether to interrupt this reader with `alert`.
 *
 * @param {{alert:{tier:string,topics?:string[]}, prefs:object, now?:number,
 *          sentLast24h?:number, interests?:string[]}} input
 * @returns {{notify:boolean, reason:string}}
 */
export function shouldNotify({ alert, prefs, now = Date.now(), sentLast24h = 0, interests = [] }) {
  const tier = alert?.tier;
  const rank = TIER_RANK[tier];
  if (!rank) return { notify: false, reason: 'no-tier' };
  if (prefs.pausedUntil && prefs.pausedUntil > now) return { notify: false, reason: 'paused' };

  const topical = matchesTopics(alert, prefs, interests);
  let wanted;
  if (prefs.mode === 'breaking') wanted = rank >= TIER_RANK.breaking;
  else if (prefs.mode === 'more') wanted = true;
  else wanted = rank >= TIER_RANK.breaking || topical; // balanced
  if (!wanted) return { notify: false, reason: 'not-wanted' };

  const critical = tier === 'critical';
  if (inQuietHours(prefs, now) && !(critical && prefs.quiet.criticalBypass)) return { notify: false, reason: 'quiet-hours' };
  if (sentLast24h >= prefs.dailyCap && !critical) return { notify: false, reason: 'daily-cap' };
  return { notify: true, reason: critical ? 'critical' : topical && rank < TIER_RANK.breaking ? 'your-topics' : tier };
}
