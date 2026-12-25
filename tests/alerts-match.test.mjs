import test from 'node:test';
import assert from 'node:assert/strict';
import { tierFor, normalizePrefs, inQuietHours, matchesTopics, shouldNotify, DEFAULT_PREFS } from '../lib/alerts/match.mjs';

const P = (over = {}) => normalizePrefs({ ...DEFAULT_PREFS, quiet: { ...DEFAULT_PREFS.quiet, on: false }, ...over });
const at = (h, m = 0) => Date.UTC(2026, 11, 25, h, m);

test('tierFor maps scores to tiers', () => {
  assert.equal(tierFor(90), 'critical');
  assert.equal(tierFor(85), 'critical');
  assert.equal(tierFor(72), 'breaking');
  assert.equal(tierFor(56), 'notable');
  assert.equal(tierFor(54.9), null);
  assert.equal(tierFor('x'), null);
});

test('normalizePrefs clamps, defaults and drops junk', () => {
  const p = normalizePrefs({ mode: 'loud', topics: ['china', 'CHINA!', 7, 'china'], dailyCap: 99, tzOffset: 5000, quiet: { start: '25:00', on: 0 }, evil: 1 });
  assert.equal(p.mode, 'balanced');
  assert.deepEqual(p.topics, ['china']);
  assert.equal(p.dailyCap, 8);
  assert.equal(p.tzOffset, 840);
  assert.equal(p.quiet.start, '23:00');
  assert.equal(p.quiet.on, false);
  assert.equal('evil' in p, false);
  assert.deepEqual(normalizePrefs(null), normalizePrefs({}));
  assert.deepEqual(normalizePrefs({ topics: ['china', 'mars'] }, { validTopics: ['china'] }).topics, ['china']);
});

test('quiet hours wrap midnight and honour the reader\'s timezone', () => {
  const q = { quiet: { on: true, start: '23:00', end: '07:00', criticalBypass: true } };
  const utc = P({ ...q, tzOffset: 0 });
  assert.equal(inQuietHours(utc, at(23, 30)), true);
  assert.equal(inQuietHours(utc, at(3)), true);
  assert.equal(inQuietHours(utc, at(7)), false);
  assert.equal(inQuietHours(utc, at(12)), false);
  // India (UTC+5:30): 18:00 UTC is 23:30 local
  const ist = P({ ...q, tzOffset: 330 });
  assert.equal(inQuietHours(ist, at(18)), true);
  assert.equal(inQuietHours(ist, at(2)), false); // 07:30 local
  assert.equal(inQuietHours(P({ quiet: { on: false } }), at(3)), false);
});

test('matchesTopics falls back to interests when no topics are chosen', () => {
  const a = { tier: 'notable', topics: ['india'] };
  assert.equal(matchesTopics(a, P(), ['india']), true);
  assert.equal(matchesTopics(a, P(), ['china']), false);
  assert.equal(matchesTopics(a, P({ topics: ['china'] }), ['india']), false); // chosen topics win
  assert.equal(matchesTopics(a, P(), []), false);
});

test('mode decides which tiers interrupt', () => {
  const now = at(12);
  const mk = (tier, topics = []) => ({ tier, topics });
  const run = (mode, alert, interests = []) => shouldNotify({ alert, prefs: P({ mode }), now, interests }).notify;
  assert.equal(run('breaking', mk('breaking')), true);
  assert.equal(run('breaking', mk('notable', ['india']), ['india']), false);
  assert.equal(run('balanced', mk('breaking')), true);
  assert.equal(run('balanced', mk('notable', ['india']), ['india']), true);
  assert.equal(run('balanced', mk('notable', ['china']), ['india']), false);
  assert.equal(run('more', mk('notable', ['china']), ['india']), true);
  assert.equal(shouldNotify({ alert: { tier: 'meh' }, prefs: P(), now }).reason, 'no-tier');
});

test('quiet hours, daily cap and pause suppress everything but critical', () => {
  const night = P({ quiet: { on: true, start: '23:00', end: '07:00', criticalBypass: true } });
  const t = at(2);
  assert.equal(shouldNotify({ alert: { tier: 'breaking' }, prefs: night, now: t }).reason, 'quiet-hours');
  assert.equal(shouldNotify({ alert: { tier: 'critical' }, prefs: night, now: t }).notify, true);
  const strict = { ...night, quiet: { ...night.quiet, criticalBypass: false } };
  assert.equal(shouldNotify({ alert: { tier: 'critical' }, prefs: strict, now: t }).notify, false);

  const day = at(12);
  assert.equal(shouldNotify({ alert: { tier: 'breaking' }, prefs: P({ dailyCap: 2 }), now: day, sentLast24h: 2 }).reason, 'daily-cap');
  assert.equal(shouldNotify({ alert: { tier: 'critical' }, prefs: P({ dailyCap: 2 }), now: day, sentLast24h: 5 }).notify, true);

  const paused = P({ pausedUntil: day + 3600_000 });
  assert.equal(shouldNotify({ alert: { tier: 'critical' }, prefs: paused, now: day }).reason, 'paused');
  assert.equal(shouldNotify({ alert: { tier: 'critical' }, prefs: paused, now: day + 7200_000 }).notify, true);
});
