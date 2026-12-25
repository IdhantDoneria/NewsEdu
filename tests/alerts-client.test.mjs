import test from 'node:test';
import assert from 'node:assert/strict';
import {
  emptyState, migrateState, sanitizeAlert, sanitizeFeed, safeInternalUrl, mergeFeed, trimInbox, unreadCount, markRead,
  planDelivery, applyActions, countSentLast24h, isFreshEnough, effectivePrefs, updatePrefs, pauseUntil, pausedLabel, isPaused,
  ageLabel, firstReportedLabel, metaLine, recordVisit, shouldShowNudge, classifyPlatform, channelStatus, channelSummary,
  notificationSpec, sampleAlert, parseLanding, stripLandingParams, continueStories, urlBase64ToUint8Array, subscriptionProof,
  clockLabel, quietSummary, STALE_TOAST_MS, TOAST_SPACING_MS, INBOX_MAX, DAY_MS,
} from '../lib/alerts/client-logic.mjs';
import { normalizePrefs, DEFAULT_PREFS } from '../lib/alerts/match.mjs';

const NOW = Date.UTC(2026, 11, 25, 12, 0); // midday UTC: outside default quiet hours
const MIN = 60e3;
const alert = (id, over = {}) => ({
  id, kind: 'story', tier: 'breaking', score: 74, title: `Headline ${id}`, why: 'Why it matters.', reasons: ['6 outlets in 40 min'],
  topics: ['china'], edition: 'geopolitics', clusterId: id, outlets: 6, sources: ['Reuters'], firstSeenAt: NOW - 20 * MIN,
  updatedAt: NOW - 5 * MIN, url: `/story/${id}?edition=geopolitics&from=alert&aid=${id}`, ...over,
});
const setupState = (over = {}) => {
  const s = emptyState();
  s.setup.done = true;
  return { ...s, ...over };
};
const feedOf = (...alerts) => ({ generatedAt: NOW, alerts, push: { available: false } });

/* ----------------------------- sanitising ----------------------------- */

test('sanitizeAlert accepts a contract alert and rejects junk or unsafe urls', () => {
  assert.equal(sanitizeAlert(alert('a1')).id, 'a1');
  assert.equal(sanitizeAlert({ ...alert('a1'), url: 'https://evil.example/x' }), null);
  assert.equal(sanitizeAlert({ ...alert('a1'), url: '//evil.example' }), null);
  assert.equal(sanitizeAlert({ ...alert('a1'), url: 'javascript:alert(1)' }), null);
  assert.equal(sanitizeAlert({ ...alert('a1'), title: '' }), null);
  assert.equal(sanitizeAlert(null), null);
  // tier falls back to the score; a bad tier with a low score is dropped
  assert.equal(sanitizeAlert({ ...alert('a1'), tier: 'x', score: 90 }).tier, 'critical');
  assert.equal(sanitizeAlert({ ...alert('a1'), tier: 'x', score: 10 }), null);
});

test('safeInternalUrl keeps same-origin paths only', () => {
  assert.equal(safeInternalUrl('/story/1?x=1'), '/story/1?x=1');
  assert.equal(safeInternalUrl('https://app.test/story/1', 'https://app.test'), '/story/1');
  assert.equal(safeInternalUrl('https://app.test.evil.com/x', 'https://app.test'), null);
  assert.equal(safeInternalUrl('/\\evil'), null);
});

test('sanitizeFeed tolerates garbage and reads push availability', () => {
  assert.deepEqual(sanitizeFeed(null).alerts, []);
  assert.deepEqual(sanitizeFeed({ alerts: 'no' }).alerts, []);
  const f = sanitizeFeed({ alerts: [alert('a'), { nope: 1 }], push: { available: true, publicKey: 'B'.repeat(87) } });
  assert.equal(f.alerts.length, 1);
  assert.equal(f.push.available, true);
  assert.equal(sanitizeFeed({ alerts: [], push: { available: true } }).push.available, false); // no key, no push
});

/* ----------------------------- state migration ----------------------------- */

test('migrateState: junk becomes an empty state, doc-shaped state is kept and cleaned', () => {
  assert.deepEqual(migrateState('nope', NOW), emptyState());
  assert.deepEqual(migrateState([], NOW), emptyState());
  const m = migrateState({
    prefs: { mode: 'more', dailyCap: 99, evil: 1 },
    setup: { done: true, dismissedAt: 5 },
    seen: { a: NOW - 1000, b: 'x', c: NOW - 40 * DAY_MS },
    inbox: [{ ...alert('a'), receivedAt: NOW - 1000, readAt: NOW }, { id: 'bad' }, { ...alert('old'), firstSeenAt: NOW - 10 * DAY_MS, receivedAt: NOW - 10 * DAY_MS }],
    push: { endpoint: 'https://push.example/abc', auth: 'k' },
    lastPollAt: NOW - 5000,
  }, NOW);
  assert.equal(m.prefs.mode, 'more');
  assert.equal(m.prefs.dailyCap, 8);
  assert.equal('evil' in m.prefs, false);
  assert.equal(m.setup.done, true);
  assert.deepEqual(Object.keys(m.seen), ['a']); // junk value and >14-day entry pruned
  assert.deepEqual(m.inbox.map((a) => a.id), ['a']); // invalid and >72 h dropped
  assert.equal(m.inbox[0].readAt, NOW);
  assert.deepEqual(m.push, { endpoint: 'https://push.example/abc', auth: 'k', key: '', syncedAt: 0 });
  assert.equal(migrateState({ push: { endpoint: 'http://x', auth: 'k' } }, NOW).push, null);
});

test('migrateState round trips through JSON', () => {
  let s = setupState();
  s = mergeFeed(s, feedOf(alert('a'), alert('b', { tier: 'critical', score: 90 })), NOW).state;
  s = updatePrefs(s, { mode: 'more', topics: ['china'] }, { tzOffset: 330 });
  const back = migrateState(JSON.parse(JSON.stringify(s)), NOW);
  assert.deepEqual(back, s);
});

/* ----------------------------- merge / unread / dedupe ----------------------------- */

test('mergeFeed adds new alerts, marks them unread and reports them as fresh', () => {
  const { state, fresh } = mergeFeed(setupState(), feedOf(alert('a'), alert('b')), NOW);
  assert.deepEqual(fresh.map((a) => a.id).sort(), ['a', 'b']);
  assert.equal(unreadCount(state), 2);
  assert.equal(state.lastPollAt, NOW);
  assert.ok(state.seen.a && state.seen.b);
  assert.ok(state.inbox.every((a) => a.receivedAt === NOW && !a.readAt));
});

test('mergeFeed de-duplicates: a repeated poll adds nothing and keeps read state', () => {
  let { state } = mergeFeed(setupState(), feedOf(alert('a')), NOW);
  state = markRead(state, 'a', NOW + 1000);
  const again = mergeFeed(state, feedOf(alert('a', { title: 'Updated headline a', updatedAt: NOW + 1 })), NOW + 60e3);
  assert.equal(again.fresh.length, 0);
  assert.equal(again.state.inbox.length, 1);
  assert.equal(again.state.inbox[0].title, 'Updated headline a');
  assert.equal(again.state.inbox[0].readAt, NOW + 1000);
  assert.equal(unreadCount(again.state), 0);
});

test('mergeFeed never resurrects an id that was already seen (trimmed from the inbox)', () => {
  let s = setupState({ seen: { a: NOW - 1000 } });
  const r = mergeFeed(s, feedOf(alert('a')), NOW);
  assert.equal(r.fresh.length, 0);
  assert.equal(r.state.inbox.length, 0);
});

test('mergeFeed lifts a not-wanted skip when the alert escalates', () => {
  let { state } = mergeFeed(setupState(), feedOf(alert('a', { tier: 'notable', score: 58 })), NOW);
  state = applyActions(state, [{ id: 'a', action: 'skip', reason: 'not-wanted' }], NOW);
  assert.equal(state.inbox[0].skip, 'not-wanted');
  const up = mergeFeed(state, feedOf(alert('a', { tier: 'breaking', score: 75 })), NOW + MIN);
  assert.equal(up.state.inbox[0].skip, undefined);
  assert.equal(up.state.inbox[0].tier, 'breaking');
});

test('markRead: one id, all, and no-op returns the same object', () => {
  const { state } = mergeFeed(setupState(), feedOf(alert('a'), alert('b')), NOW);
  const one = markRead(state, 'a', NOW);
  assert.equal(unreadCount(one), 1);
  const all = markRead(one, 'all', NOW);
  assert.equal(unreadCount(all), 0);
  assert.equal(markRead(all, 'all', NOW), all);
});

test('an alert opened before it was received arrives read and never interrupts', () => {
  let s = setupState();
  s = markRead(s, 'a', NOW - MIN); // landed on /story/a?from=alert&aid=a on a fresh device
  assert.deepEqual(Object.keys(s.preread), ['a']);
  const { state, fresh } = mergeFeed(s, feedOf(alert('a'), alert('b')), NOW);
  assert.deepEqual(fresh.map((x) => x.id), ['b']);
  assert.equal(state.inbox.find((x) => x.id === 'a').readAt, NOW - MIN);
  assert.equal(unreadCount(state), 1);
  assert.deepEqual(planDelivery(state, { now: NOW, visible: true }).map((x) => x.id), ['b']);
  assert.deepEqual(migrateState(JSON.parse(JSON.stringify(s)), NOW).preread, s.preread);
});

test('read items never interrupt even if they were pending', () => {
  let { state } = mergeFeed(setupState(), feedOf(alert('a')), NOW);
  state = markRead(state, 'a', NOW);
  assert.deepEqual(planDelivery(state, { now: NOW, visible: true }), []);
});

/* ----------------------------- inbox trimming ----------------------------- */

test('trimInbox keeps the newest 40, orders newest story first, drops >72 h', () => {
  const many = Array.from({ length: 55 }, (_, i) => ({ ...alert(`x${i}`), receivedAt: NOW, firstSeenAt: NOW - i * MIN }));
  const t = trimInbox(many, NOW);
  assert.equal(t.length, INBOX_MAX);
  assert.equal(t[0].id, 'x0');
  assert.equal(t[39].id, 'x39');
  const aged = trimInbox([{ ...alert('old'), firstSeenAt: NOW - 80 * 36e5, receivedAt: NOW }, alert('new')], NOW);
  assert.deepEqual(aged.map((a) => a.id), ['new']);
});

/* ----------------------------- delivery planning ----------------------------- */

test('stale items never interrupt: only stories first seen in the last ~3 h can toast', () => {
  const old = alert('old', { firstSeenAt: NOW - STALE_TOAST_MS - MIN });
  const young = alert('young', { firstSeenAt: NOW - 30 * MIN });
  assert.equal(isFreshEnough(old, NOW), false);
  assert.equal(isFreshEnough(young, NOW), true);
  const { state } = mergeFeed(setupState(), feedOf(old, young), NOW);
  const actions = planDelivery(state, { now: NOW, visible: true });
  assert.deepEqual(actions.find((a) => a.id === 'old'), { id: 'old', action: 'skip', reason: 'stale' });
  assert.equal(actions.find((a) => a.id === 'young').action, 'toast');
  const after = applyActions(state, actions, NOW);
  assert.equal(after.inbox.find((a) => a.id === 'old').skip, 'stale');
  assert.equal(after.inbox.find((a) => a.id === 'young').notifiedVia, 'toast');
});

test('a toast is never repeated for the same alert', () => {
  let { state } = mergeFeed(setupState(), feedOf(alert('a')), NOW);
  state = applyActions(state, planDelivery(state, { now: NOW, visible: true }), NOW);
  assert.equal(planDelivery(state, { now: NOW + TOAST_SPACING_MS + 1, visible: true }).length, 0);
  const again = mergeFeed(state, feedOf(alert('a')), NOW + 2 * MIN).state;
  assert.equal(planDelivery(again, { now: NOW + 10 * MIN, visible: true }).length, 0);
});

test('one toast at a time, highest score first, at most one per 5 minutes, the rest queue', () => {
  const lo = alert('lo', { tier: 'breaking', score: 71 });
  const hi = alert('hi', { tier: 'critical', score: 92 });
  let { state } = mergeFeed(setupState(), feedOf(lo, hi), NOW);
  let acts = planDelivery(state, { now: NOW, visible: true });
  assert.deepEqual(acts.map((a) => [a.id, a.action]), [['hi', 'toast']]);
  state = applyActions(state, acts, NOW);
  assert.equal(state.lastToastAt, NOW);
  assert.deepEqual(planDelivery(state, { now: NOW + 2 * MIN, visible: true }), []); // spacing holds the queue
  acts = planDelivery(state, { now: NOW + TOAST_SPACING_MS, visible: true });
  assert.deepEqual(acts.map((a) => [a.id, a.action]), [['lo', 'toast']]); // the queued one comes out
});

test('hidden tab: system notification only with permission and prefs.local, otherwise it waits', () => {
  const { state } = mergeFeed(setupState(), feedOf(alert('a')), NOW);
  assert.deepEqual(planDelivery(state, { now: NOW, visible: false, canSystem: false }), []);
  assert.deepEqual(planDelivery(state, { now: NOW, visible: false, canSystem: true }).map((a) => a.action), ['system']);
  const off = updatePrefs(state, { local: false });
  assert.deepEqual(planDelivery(off, { now: NOW, visible: false, canSystem: true }), []);
  // still pending: becomes a toast when the reader comes back
  assert.deepEqual(planDelivery(state, { now: NOW + 5 * MIN, visible: true }).map((a) => a.action), ['toast']);
});

test('hidden tab can send several system notifications, bounded by the daily cap', () => {
  const alerts = ['a', 'b', 'c', 'd', 'e'].map((id, i) => alert(id, { score: 80 - i }));
  let { state } = mergeFeed(setupState(), feedOf(...alerts), NOW);
  state = updatePrefs(state, { dailyCap: 2 });
  const acts = planDelivery(state, { now: NOW, visible: false, canSystem: true });
  assert.equal(acts.filter((a) => a.action === 'system').length, 2);
  const after = applyActions(state, acts, NOW);
  assert.equal(countSentLast24h(after.sent, NOW), 2);
  assert.deepEqual(planDelivery(after, { now: NOW + MIN, visible: false, canSystem: true }), []);
});

test('critical alerts ignore the daily cap and quiet hours; others wait during quiet hours', () => {
  const quietNow = Date.UTC(2026, 11, 25, 2, 0); // 02:00 UTC, tzOffset 0
  const crit = alert('crit', { tier: 'critical', score: 90, firstSeenAt: quietNow - 10 * MIN });
  const brk = alert('brk', { firstSeenAt: quietNow - 10 * MIN });
  let { state } = mergeFeed(setupState(), feedOf(crit, brk), quietNow);
  state = { ...state, sent: Array.from({ length: 6 }, () => quietNow - MIN) };
  const acts = planDelivery(state, { now: quietNow, visible: true });
  assert.deepEqual(acts.map((a) => [a.id, a.action]), [['crit', 'toast']]);
});

test('countSentLast24h counts only the rolling day', () => {
  assert.equal(countSentLast24h([NOW - 25 * 36e5, NOW - 23 * 36e5, NOW - MIN], NOW), 2);
  assert.equal(countSentLast24h(undefined, NOW), 0);
});

test('before setup only breaking and critical may toast, never system notifications', () => {
  const s0 = emptyState();
  assert.equal(effectivePrefs(s0).mode, 'breaking');
  assert.equal(effectivePrefs(s0).local, false);
  const { state } = mergeFeed(s0, feedOf(alert('n', { tier: 'notable', score: 60, topics: ['china'] }), alert('b')), NOW);
  const acts = planDelivery(state, { now: NOW, visible: true, canSystem: true, interests: ['china'] });
  assert.deepEqual(acts.map((a) => [a.id, a.action]).sort(), [['b', 'toast'], ['n', 'skip']]);
  assert.deepEqual(planDelivery(state, { now: NOW, visible: false, canSystem: true }).filter((a) => a.action === 'system'), []);
});

test('interests decide a notable alert in balanced mode; paused stays pending then goes stale', () => {
  const n = alert('n', { tier: 'notable', score: 60, topics: ['crypto'] });
  let { state } = mergeFeed(setupState(), feedOf(n), NOW);
  assert.equal(planDelivery(state, { now: NOW, visible: true, interests: [] })[0].reason, 'not-wanted');
  assert.equal(planDelivery(state, { now: NOW, visible: true, interests: ['crypto'] })[0].action, 'toast');
  state = updatePrefs(state, { pausedUntil: NOW + 36e5 });
  assert.deepEqual(planDelivery(state, { now: NOW, visible: true, interests: ['crypto'] }), []); // transient: waits
  const later = planDelivery(state, { now: NOW + 4 * 36e5, visible: true, interests: ['crypto'] });
  assert.equal(later[0].reason, 'stale');
});

/* ----------------------------- prefs ----------------------------- */

test('updatePrefs normalises, round trips and keeps nested quiet settings', () => {
  const s = updatePrefs(setupState(), { mode: 'more', dailyCap: 100, quiet: { start: '22:30', on: false } }, { tzOffset: -300 });
  assert.equal(s.prefs.mode, 'more');
  assert.equal(s.prefs.dailyCap, 8);
  assert.equal(s.prefs.quiet.start, '22:30');
  assert.equal(s.prefs.quiet.end, DEFAULT_PREFS.quiet.end);
  assert.equal(s.prefs.quiet.on, false);
  assert.equal(s.prefs.quiet.criticalBypass, true);
  assert.equal(s.prefs.tzOffset, -300);
  assert.deepEqual(normalizePrefs(JSON.parse(JSON.stringify(s.prefs))), s.prefs);
  assert.equal(quietSummary(s.prefs), 'Off');
  assert.equal(quietSummary(updatePrefs(s, { quiet: { on: true } }).prefs), '10:30 PM to 7:00 AM');
});

test('pauseUntil: 1 h, 8 h and the next local 07:00', () => {
  assert.equal(pauseUntil('1h', NOW), NOW + 36e5);
  assert.equal(pauseUntil('8h', NOW), NOW + 8 * 36e5);
  // 12:00 UTC, reader at UTC+5:30 -> 17:30 local, next 07:00 local is 01:30 UTC next day
  assert.equal(pauseUntil('tomorrow', NOW, 330), Date.UTC(2026, 11, 26, 1, 30));
  // 06:30 local: 07:00 is under an hour away so it rolls to the next morning
  const sixThirty = Date.UTC(2026, 11, 25, 6, 30);
  assert.equal(pauseUntil('tomorrow', sixThirty, 0), Date.UTC(2026, 11, 26, 7, 0));
  // 03:00 local: today's 07:00
  assert.equal(pauseUntil('tomorrow', Date.UTC(2026, 11, 25, 3, 0), 0), Date.UTC(2026, 11, 25, 7, 0));
});

test('pause labels', () => {
  const p = normalizePrefs({ pausedUntil: NOW + 2 * 36e5 });
  assert.equal(isPaused(p, NOW), true);
  assert.equal(pausedLabel(p, NOW), 'Paused until 2:00 PM');
  assert.equal(pausedLabel(normalizePrefs({ pausedUntil: Date.UTC(2026, 11, 26, 7, 0) }), NOW), 'Paused until 7:00 AM tomorrow');
  assert.equal(pausedLabel(normalizePrefs({}), NOW), '');
  assert.equal(clockLabel(Date.UTC(2026, 11, 25, 0, 5), 0), '12:05 AM');
});

/* ----------------------------- time labels ----------------------------- */

test('relative time labels', () => {
  assert.equal(ageLabel(NOW - 10e3, NOW), 'just now');
  assert.equal(ageLabel(NOW - 5 * MIN, NOW), '5 min ago');
  assert.equal(ageLabel(NOW - 95 * MIN, NOW), '1 h ago');
  assert.equal(ageLabel(NOW - 30 * 36e5, NOW), 'yesterday');
  assert.equal(ageLabel(NOW - 72 * 36e5, NOW), '3 d ago');
  assert.equal(ageLabel(0, NOW), 'just now');
  assert.equal(firstReportedLabel(NOW - 25 * MIN, NOW), 'First reported 25 min ago');
  assert.equal(firstReportedLabel(NOW, NOW), 'First reported just now');
  assert.equal(metaLine(alert('a'), NOW), '6 outlets · 20 min ago');
  assert.equal(metaLine(alert('a', { outlets: 1 }), NOW), '20 min ago');
});

/* ----------------------------- nudge ----------------------------- */

test('nudge: second visit only, once, snoozed 14 days, never after setup', () => {
  let s = emptyState();
  assert.equal(shouldShowNudge(s, NOW), false); // zero visits
  s = recordVisit(s, NOW);
  assert.equal(s.visits.count, 1);
  assert.equal(shouldShowNudge(s, NOW), false); // first visit
  assert.equal(recordVisit(s, NOW + 10 * MIN).visits.count, 1); // same session
  s = recordVisit(s, NOW + 2 * 36e5);
  assert.equal(s.visits.count, 2);
  assert.equal(shouldShowNudge(s, NOW + 2 * 36e5), true);
  const shown = { ...s, nudge: { shownAt: NOW + 2 * 36e5, dismissedAt: 0, count: 1 } };
  assert.equal(shouldShowNudge(shown, NOW + 3 * 36e5), false);
  assert.equal(shouldShowNudge(shown, NOW + 15 * DAY_MS), true);
  assert.equal(shouldShowNudge({ ...shown, nudge: { ...shown.nudge, count: 2 } }, NOW + 40 * DAY_MS), false);
  assert.equal(shouldShowNudge({ ...s, setup: { ...s.setup, done: true } }, NOW + 3 * 36e5), false);
});

/* ----------------------------- platform & channels ----------------------------- */

test('classifyPlatform: ok, iOS not installed, installed iOS, unsupported, insecure', () => {
  const full = { hasNotification: true, hasServiceWorker: true, hasPushManager: true, secure: true };
  assert.deepEqual(classifyPlatform({ ...full, ua: 'Mozilla/5.0 Chrome' }), { kind: 'ok', ios: false, installed: false, canPush: true });
  const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari';
  assert.equal(classifyPlatform({ ...full, ua: iphone }).kind, 'ios-install');
  assert.equal(classifyPlatform({ ua: iphone, hasNotification: false, hasServiceWorker: true }).kind, 'ios-install');
  assert.equal(classifyPlatform({ ...full, ua: iphone, standalone: true }).kind, 'ok');
  assert.equal(classifyPlatform({ ...full, platform: 'MacIntel', maxTouchPoints: 5 }).kind, 'ios-install'); // iPadOS desktop UA
  assert.equal(classifyPlatform({ ua: 'x', hasNotification: false, hasServiceWorker: true }).kind, 'unsupported');
  assert.equal(classifyPlatform({ ...full, secure: false }).reason, 'insecure');
  assert.equal(classifyPlatform({ ua: 'x', hasNotification: true, hasServiceWorker: true, hasPushManager: false }).canPush, false);
});

test('channelStatus and summary', () => {
  const platform = classifyPlatform({ hasNotification: true, hasServiceWorker: true, hasPushManager: true });
  const prefs = normalizePrefs({});
  const none = { available: false };
  assert.equal(channelStatus({ platform, permission: 'default', prefs, push: null, pushInfo: none }).system.state, 'off');
  assert.equal(channelStatus({ platform, permission: 'denied', prefs, push: null, pushInfo: none }).system.state, 'blocked');
  const on = channelStatus({ platform, permission: 'granted', prefs, push: null, pushInfo: none });
  assert.equal(on.system.state, 'on');
  assert.equal(on.background, null); // hidden entirely while push is not configured
  assert.equal(channelSummary(on), 'In-app and system alerts are on');
  const pushed = channelStatus({ platform, permission: 'granted', prefs, push: { endpoint: 'https://p', auth: 'a' }, pushInfo: { available: true } });
  assert.equal(pushed.background.state, 'on');
  assert.equal(channelSummary(pushed), 'In-app, system and background alerts are on');
  assert.equal(channelStatus({ platform, permission: 'granted', prefs: { ...prefs, local: false }, push: null, pushInfo: none }).system.state, 'off');
  assert.equal(channelSummary(channelStatus({ platform, permission: 'denied', prefs, push: null, pushInfo: none })), 'In-app alerts only. System alerts are blocked');
});

/* ----------------------------- notification spec ----------------------------- */

test('notificationSpec follows the push contract', () => {
  const spec = notificationSpec(alert('a', { tier: 'critical', score: 90 }), NOW);
  assert.equal(spec.options.tag, 'a');
  assert.equal(spec.options.requireInteraction, true);
  assert.equal(spec.options.icon, '/icons/icon-192.png');
  assert.equal(spec.options.badge, '/icons/badge-96.png');
  assert.equal(spec.options.data.url, '/story/a?edition=geopolitics&from=alert&aid=a');
  assert.deepEqual(spec.options.actions, [{ action: 'open', title: 'Read now' }]);
  assert.match(spec.options.body, /^Critical · Why it matters/);
  assert.equal(notificationSpec(alert('b'), NOW).options.requireInteraction, false);
  const s = sampleAlert(NOW);
  assert.ok(sanitizeAlert(s));
  assert.equal(s.url, '/alerts');
});

/* ----------------------------- landing ----------------------------- */

test('landing params: parse, strip, and continue stories', () => {
  assert.equal(parseLanding('?edition=finance'), null);
  assert.deepEqual(parseLanding('?edition=finance&from=alert&aid=mkt%3Abrent%3A2026-12-25&ask=What%20next%3F'), {
    from: 'alert', aid: 'mkt:brent:2026-12-25', ask: 'What next?', edition: 'finance',
  });
  assert.equal(stripLandingParams('?edition=finance&from=alert&aid=x&ask=y'), '?edition=finance');
  assert.equal(stripLandingParams('?from=alert&aid=x'), '');
  const arts = [
    { id: 'a1', clusterId: 'c1', title: 'One' }, { id: 'a2', clusterId: 'c1', title: 'One again' }, { id: 'a3', clusterId: 'cur', title: 'Current' },
    { id: 'a4', clusterId: 'c2', title: 'Two' }, { id: 'a5', title: 'No cluster' }, { id: 'a6', clusterId: 'c3', title: 'Three' }, { id: 'a7', clusterId: 'c4', title: 'Four' },
  ];
  assert.deepEqual(continueStories(arts, 'cur').map((a) => a.clusterId), ['c1', 'c2', 'c3']);
});

/* ----------------------------- push helpers ----------------------------- */

test('urlBase64ToUint8Array decodes a VAPID key', () => {
  const bytes = urlBase64ToUint8Array('AQIDBA'); // 01 02 03 04
  assert.deepEqual([...bytes], [1, 2, 3, 4]);
  assert.deepEqual([...urlBase64ToUint8Array('-_8')], [251, 255]);
});

test('subscriptionProof needs an https endpoint and the auth key', () => {
  assert.deepEqual(subscriptionProof({ endpoint: 'https://push.example/x', keys: { auth: 'abc', p256dh: 'd' } }), { endpoint: 'https://push.example/x', auth: 'abc' });
  assert.equal(subscriptionProof({ endpoint: 'http://push.example/x', keys: { auth: 'abc' } }), null);
  assert.equal(subscriptionProof({ endpoint: 'https://push.example/x' }), null);
});

import { panelOrder as _panelOrder } from '../lib/alerts/client-logic.mjs';
test('panelOrder puts unread first, then the more serious tier, then the newer story', () => {
  const mk = (id, tier, firstSeenAt, readAt) => ({ id, tier, firstSeenAt, readAt });
  const out = _panelOrder([
    mk('old-read-critical', 'critical', 1, 5),
    mk('new-notable', 'notable', 90),
    mk('old-breaking', 'breaking', 10),
    mk('new-breaking', 'breaking', 80),
  ]).map((a) => a.id);
  assert.deepEqual(out, ['new-breaking', 'old-breaking', 'new-notable', 'old-read-critical']);
});

import { pushPrefs as _pushPrefs, subscribedWithKey as _withKey, migrateState as _migrate, urlBase64ToUint8Array as _b64 } from '../lib/alerts/client-logic.mjs';
test('pushPrefs carries interests only when no topics are chosen', () => {
  assert.deepEqual(_pushPrefs({ mode: 'balanced', topics: [] }, ['india', 'china']).topics, ['india', 'china']);
  assert.deepEqual(_pushPrefs({ mode: 'balanced', topics: ['africa'] }, ['india']).topics, ['africa']);
});
test('subscribedWithKey spots a subscription made with an old site key', () => {
  const key = 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4';
  assert.equal(_withKey(_b64(key).buffer, key), true);
  assert.equal(_withKey(_b64(key.replace('BCV', 'BCW')).buffer, key), false);
  assert.equal(_withKey(null, key), true); // some browsers do not expose it
});
test('stored push state keeps its key and sync time, and older state still loads', () => {
  const push = { endpoint: 'https://fcm.googleapis.com/x', auth: 'a', key: 'k', syncedAt: 5 };
  assert.deepEqual(_migrate({ push }).push, push);
  assert.deepEqual(_migrate({ push: { endpoint: push.endpoint, auth: 'a' } }).push, { ...push, key: '', syncedAt: 0 });
});
