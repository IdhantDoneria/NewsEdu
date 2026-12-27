'use client';

/**
 * Local-first user state.
 *
 * Personal state (interests, followed stories/topics, visit snapshots, reading
 * history, recall performance) lives in this browser's localStorage and is
 * sent to the server inside the requests that need it (briefing composition,
 * delta detection, recall generation).
 */

import { bumpSignal, clearSignal, compactWeights, interestWeights, migrateInterestVector } from '../personal/interests.mjs';
import { cleanProfile, emptyProfile, isStoryId } from '../personal/saved.mjs';
import { topicsForText } from '../intelligence/topics.mjs';

const KEY = 'meridian.profile.v1';
const HISTORY_LIMIT = 60;
const ATTEMPT_LIMIT = 120;
const SHOWN_WINDOW_MS = 48 * 36e5; // repeat suppression window (matches the server)
const SHOWN_LIMIT = 80;
// Stories shown moments ago are the current page, not "yesterday's briefing":
// reloading or recomposing must not swap them out, so they are only reported
// as shown once this much time has passed.
const SHOWN_GRACE_MS = 30 * 60e3;
const MAX_CHECKED = 50; // stories one "What Changed" request may ask about (server limit)

export function loadProfile() {
  if (typeof window === 'undefined') return emptyProfile();
  try {
    const profile = cleanProfile(JSON.parse(window.localStorage.getItem(KEY) || 'null'));
    // Profiles saved before the graded interest model: seed it from history and follows.
    if (profile.vecV !== 1) {
      profile.vec = {};
      migrateInterestVector(profile);
    }
    return profile;
  } catch {
    return emptyProfile();
  }
}

function save(profile) {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(KEY, JSON.stringify(profile));
    window.dispatchEvent(new CustomEvent('meridian:profile'));
  } catch {
    // Storage full or blocked — state simply doesn't persist this session.
  }
}

export function update(fn) {
  const p = loadProfile();
  fn(p);
  save(p);
  return p;
}

/* --------------------------------- follows -------------------------------- */

/**
 * The id this story is followed under, or null. A story can be regrouped under a
 * new id after it was followed, so pass every id it goes by.
 */
export function followedAs(ids) {
  const { follows } = loadProfile();
  return ids.find((id) => Object.hasOwn(follows, id)) || null;
}

export function followStory({ clusterId, title, edition, articleIds }) {
  return update((p) => {
    if (!isStoryId(clusterId)) return;
    p.follows[clusterId] = {
      clusterId,
      title,
      edition,
      followedAt: Date.now(),
      snapshot: { articleIds: articleIds || [], lastSeenAt: Date.now() },
    };
    pushHistory(p, { clusterId, title, edition, kind: 'followed' });
    bumpSignal(p.vec, topicsForText(title), 'follow', Date.now());
  });
}

export function unfollowStory(clusterId) {
  return update((p) => {
    delete p.follows[clusterId];
  });
}

/** Record a story visit: baseline for future "What Changed" deltas. */
export function markVisit(clusterId, articleIds) {
  return update((p) => {
    const f = p.follows[clusterId];
    if (f) f.snapshot = { articleIds: articleIds || [], lastSeenAt: Date.now() };
  });
}

export function getFollows() {
  return Object.values(loadProfile().follows).sort((a, b) => b.followedAt - a.followedAt);
}

/* ----------------------------- interests / topics -------------------------- */

export function toggleInterest(topicId) {
  return update((p) => {
    const i = p.interests.indexOf(topicId);
    if (i >= 0) {
      p.interests.splice(i, 1);
      if (!p.topicFollows.includes(topicId)) clearSignal(p.vec, topicId);
    } else {
      p.interests.push(topicId);
      bumpSignal(p.vec, [topicId], 'toggle', Date.now());
    }
  });
}

export function toggleTopicFollow(topicId) {
  return update((p) => {
    const i = p.topicFollows.indexOf(topicId);
    if (i >= 0) {
      p.topicFollows.splice(i, 1);
      if (!p.interests.includes(topicId)) clearSignal(p.vec, topicId);
    } else {
      p.topicFollows.push(topicId);
      bumpSignal(p.vec, [topicId], 'toggle', Date.now());
    }
  });
}

/* --------------------------------- history --------------------------------- */

function pushHistory(p, { clusterId, title, edition, kind }) {
  // Dedupe: same story + kind within 6 hours counts once.
  const recent = p.history.find(
    (h) => h.clusterId === clusterId && h.kind === kind && Date.now() - h.at < 6 * 36e5
  );
  if (recent) {
    recent.at = Date.now();
    return;
  }
  p.history.unshift({ clusterId, title, edition, kind, at: Date.now() });
  p.history = p.history.slice(0, HISTORY_LIMIT);
  // Opening or asking about a story nudges its topics (decaying, see interests.mjs).
  if (kind === 'read' || kind === 'asked') bumpSignal(p.vec, topicsForText(title), kind, Date.now());
}

/* ----------------------------- shown (repeat guard) ------------------------ */

/** Remember which stories a briefing showed. items: [{ clusterId }]. */
export function recordShown(items, now = Date.now()) {
  return update((p) => {
    const ids = new Set(items.map((i) => i.clusterId));
    p.shown = [
      ...items.map((i) => ({ id: i.clusterId, at: now })),
      ...p.shown.filter((s) => !ids.has(s.id)),
    ]
      .filter((s) => now - s.at <= SHOWN_WINDOW_MS)
      .slice(0, SHOWN_LIMIT);
  });
}

/** Shown ids to send to the server: the last 48 h, minus the page on screen now. */
export function shownPayload(now = Date.now()) {
  return loadProfile()
    .shown.filter((s) => now - s.at <= SHOWN_WINDOW_MS && now - s.at >= SHOWN_GRACE_MS)
    .map((s) => ({ id: s.id, at: s.at }));
}

export function recordHistory(entry) {
  return update((p) => pushHistory(p, entry));
}

/** History from the last N days, most recent first, deduped by cluster. */
export function recentHistory(days = 7) {
  const cutoff = Date.now() - days * 24 * 36e5;
  const seen = new Set();
  const out = [];
  for (const h of loadProfile().history) {
    if (h.at < cutoff) continue;
    if (seen.has(h.clusterId)) continue;
    seen.add(h.clusterId);
    out.push(h);
  }
  return out;
}

/* ---------------------------------- recall --------------------------------- */

export function recordRecallAttempt({ question, concept, verdict, clusterId }) {
  return update((p) => {
    p.recall.attempts.unshift({ at: Date.now(), question, concept, verdict, clusterId });
    p.recall.attempts = p.recall.attempts.slice(0, ATTEMPT_LIMIT);
    p.recall.askedQuestions.unshift(question);
    p.recall.askedQuestions = p.recall.askedQuestions.slice(0, 40);
    const c = Object.hasOwn(p.recall.concepts, concept) ? p.recall.concepts[concept] : { attempts: 0, correct: 0, lastAt: 0 };
    c.attempts += 1;
    if (verdict === 'correct') c.correct += 1;
    c.lastAt = Date.now();
    p.recall.concepts[concept] = c;
    p.recall.lastSessionAt = Date.now();
  });
}

/* --------------------------------- payloads -------------------------------- */

/** Profile payload for POST /api/briefing. */
export function briefingPayload() {
  const p = loadProfile();
  const now = Date.now();
  return {
    interests: [...new Set([...p.interests, ...p.topicFollows])],
    interestWeights: compactWeights(interestWeights(p, now)), // graded and decayed to now
    shown: shownPayload(now),
    follows: getFollows().map((f) => ({
      clusterId: f.clusterId,
      snapshot: f.snapshot,
    })),
  };
}

/** Snapshot payload for POST /api/changes. */
export function changesPayload() {
  return {
    snapshots: getFollows()
      .slice(0, MAX_CHECKED)
      .map((f) => ({ clusterId: f.clusterId, articleIds: f.snapshot.articleIds, lastSeenAt: f.snapshot.lastSeenAt })),
  };
}

/** History payload for POST /api/recall. */
export function recallPayload() {
  const p = loadProfile();
  return {
    history: recentHistory(7).map((h) => ({
      clusterId: h.clusterId,
      title: h.title,
      kind: h.kind,
    })),
    askedQuestions: p.recall.askedQuestions,
  };
}
