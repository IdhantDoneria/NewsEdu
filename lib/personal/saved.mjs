/**
 * Shapes of everything the browser keeps for the reader, checked on the way in.
 *
 * Stored values outlive releases, are shared by every tab and can be cut short
 * or edited, so none is trusted: each function takes anything at all and
 * returns something the pages can render. Also used on API replies whose shape
 * a page depends on. Pure functions; the storage calls live in lib/client/*.
 */

import { MAX_TERMS, normalizeTerm } from './ranking.mjs';

const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const text = (v, max = 400) => (typeof v === 'string' ? v.slice(0, max) : '');
const num = (v, fallback = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
const objects = (v, max) => (Array.isArray(v) ? v.filter(isObj).slice(0, max) : []);
const texts = (v, max = 100, len = 400) =>
  (Array.isArray(v) ? v : []).filter((x) => typeof x === 'string' && x).slice(0, max).map((x) => x.slice(0, len));
const entries = (v, max) => (isObj(v) ? Object.entries(v).slice(0, max) : []);
const editionOf = (v) => (v === 'finance' ? 'finance' : 'geopolitics');
const oneOf = (v, allowed, fallback) => (allowed.includes(v) ? v : fallback);

/** An outside link (http/https only) or null. */
export function outsideLink(v) {
  return typeof v === 'string' && v.length <= 2048 && /^https?:\/\/[^\s]/i.test(v) ? v : null;
}

/** A cluster id, safe in a path. */
export const isStoryId = (v) => typeof v === 'string' && /^[\w-]{1,64}$/.test(v);

/** A usable timestamp: not in the future (a wrong clock must not pin an entry forever). */
const stamp = (v, now) => Math.max(0, Math.min(num(v), now));

/* --------------------------------- profile --------------------------------- */

export function emptyProfile() {
  return {
    v: 1,
    interests: [], // topic ids from lib/intelligence/topics.mjs
    follows: {}, // clusterId -> { clusterId, title, edition, followedAt, snapshot: { articleIds, lastSeenAt } }
    topicFollows: [], // topic ids
    vec: {}, // topicId -> { v, t }: time-decayed implicit interest (lib/personal/interests.mjs)
    vecV: 1,
    shown: [], // { id, at }: briefed cluster ids from the last 48 h, for repeat suppression
    history: [], // { clusterId, title, edition, kind: 'read'|'asked'|'briefed'|'followed', at }
    recall: {
      attempts: [], // { at, question, concept, verdict, clusterId }
      askedQuestions: [], // question strings, to avoid repeats
      concepts: {}, // concept -> { attempts, correct, lastAt }
      lastSessionAt: 0,
    },
  };
}

const KINDS = ['read', 'asked', 'briefed', 'followed'];
const VERDICTS = ['correct', 'partial', 'incorrect'];

export function cleanProfile(raw, now = Date.now()) {
  const out = emptyProfile();
  if (!isObj(raw) || raw.v !== 1) return out;
  out.vecV = raw.vecV === 1 ? 1 : 0; // 0 = saved before the graded model: the caller migrates it
  out.interests = [...new Set(texts(raw.interests, 60, 64))];
  out.topicFollows = [...new Set(texts(raw.topicFollows, 60, 64))];
  for (const [id, f] of entries(raw.follows, 500)) {
    if (!isStoryId(id) || !isObj(f)) continue;
    const snap = isObj(f.snapshot) ? f.snapshot : {};
    const followedAt = stamp(f.followedAt, now);
    out.follows[id] = {
      clusterId: id,
      title: text(f.title) || 'Followed story',
      edition: editionOf(f.edition),
      followedAt,
      snapshot: { articleIds: texts(snap.articleIds, 200, 64), lastSeenAt: stamp(snap.lastSeenAt, now) || followedAt },
    };
  }
  for (const [topic, e] of entries(raw.vec, 60)) {
    if (topic !== '__proto__' && isObj(e) && Number.isFinite(e.v) && Number.isFinite(e.t)) {
      out.vec[topic] = { v: Math.min(1, Math.max(0, e.v)), t: stamp(e.t, now) };
    }
  }
  out.shown = objects(raw.shown, 200)
    .filter((s) => isStoryId(s.id))
    .map((s) => ({ id: s.id, at: stamp(s.at, now) }));
  out.history = objects(raw.history, 200)
    .filter((h) => isStoryId(h.clusterId) && KINDS.includes(h.kind))
    .map((h) => ({ clusterId: h.clusterId, title: text(h.title), edition: editionOf(h.edition), kind: h.kind, at: stamp(h.at, now) }));

  const recall = isObj(raw.recall) ? raw.recall : {};
  out.recall.attempts = objects(recall.attempts, 200).map((a) => ({
    at: stamp(a.at, now),
    question: text(a.question),
    concept: text(a.concept, 120),
    verdict: oneOf(a.verdict, VERDICTS, 'partial'),
    clusterId: isStoryId(a.clusterId) ? a.clusterId : '',
  }));
  out.recall.askedQuestions = texts(recall.askedQuestions, 40);
  for (const [concept, c] of entries(recall.concepts, 300)) {
    if (concept === '__proto__' || !isObj(c)) continue;
    const attempts = Math.max(0, num(c.attempts));
    out.recall.concepts[concept] = { attempts, correct: Math.min(attempts, Math.max(0, num(c.correct))), lastAt: stamp(c.lastAt, now) };
  }
  out.recall.lastSessionAt = stamp(recall.lastSessionAt, now);
  return out;
}

/* ---------------------------- watchlist, searches --------------------------- */

export function cleanWatchlist(raw) {
  const terms = texts(raw?.terms, 100).map(normalizeTerm).filter(Boolean);
  const unique = [...new Set(terms)].slice(0, MAX_TERMS);
  return { terms: unique, only: unique.length > 0 && raw?.only === true };
}

export function cleanFilters(raw) {
  const f = isObj(raw) ? raw : {};
  return {
    query: text(f.query, 200),
    edition: oneOf(f.edition, ['all', 'geopolitics', 'finance'], 'all'),
    source: text(f.source, 120),
    topic: text(f.topic, 64),
    maxAgeHours: Math.max(0, num(f.maxAgeHours)),
    sort: oneOf(f.sort, ['', 'score', 'newest'], ''),
  };
}

export function cleanSearches(raw, { max = 12, maxSeen = 200 } = {}) {
  const seen = new Set();
  return objects(raw, 100)
    .filter((s) => typeof s.id === 'string' && s.id && isObj(s.filters) && !seen.has(s.id) && seen.add(s.id))
    .slice(0, max)
    .map((s) => ({
      id: s.id.slice(0, 64),
      label: text(s.label, 200) || 'Saved search',
      filters: cleanFilters(s.filters),
      seenIds: texts(s.seenIds, maxSeen, 64),
      createdAt: num(s.createdAt),
    }));
}

/* ----------------------------------- chat ---------------------------------- */

export function cleanRatings(raw, max = 100) {
  const out = {};
  for (const [q, r] of entries(raw, 500)) {
    if (q !== '__proto__' && isObj(r) && (r.rating === 'up' || r.rating === 'down')) out[q] = { rating: r.rating, at: num(r.at) };
  }
  return Object.fromEntries(Object.entries(out).sort((a, b) => b[1].at - a[1].at).slice(0, max));
}

function cleanCitations(raw) {
  return objects(raw, 30)
    .filter((c) => Number.isInteger(c.n) && c.n > 0)
    .map((c) => ({
      n: c.n,
      id: text(c.id, 64),
      source: text(c.source, 120) || 'Source',
      title: text(c.title, 400),
      link: outsideLink(c.link),
      quote: text(c.quote, 600),
      web: c.web === true,
      clusterId: isStoryId(c.clusterId) ? c.clusterId : null,
      storyUrl: isStoryId(c.clusterId) && typeof c.storyUrl === 'string' && c.storyUrl.startsWith('/story/') ? c.storyUrl.slice(0, 200) : null,
      clusterArticleIds: texts(c.clusterArticleIds, 100, 64),
    }));
}

const DIRECTIONS = ['up', 'down', 'flat', 'mixed'];

function cleanAnalysis(raw) {
  if (!isObj(raw)) return null;
  return {
    stance: text(raw.stance, 40) || 'unclear',
    horizon: text(raw.horizon, 60) || 'near term',
    confidence: text(raw.confidence, 20) || 'low',
    assets: objects(raw.assets, 12)
      .filter((a) => typeof a.name === 'string' && a.name)
      .map((a) => ({
        name: text(a.name, 80),
        direction: oneOf(a.direction, DIRECTIONS, 'mixed'),
        size: text(a.size, 20) || 'small',
        confidence: text(a.confidence, 20) || 'low',
        why: text(a.why, 600),
      })),
    pricedIn: text(raw.pricedIn, 600),
    watch: texts(raw.watch, 8),
    risks: texts(raw.risks, 8),
  };
}

/** One chat message, from storage or from an /api/chat reply. Null when there is nothing to show. */
export function cleanMessage(raw) {
  if (!isObj(raw)) return null;
  const body = text(raw.text, 12_000);
  if (!body.trim()) return null;
  if (raw.role === 'user') return { role: 'user', text: body };
  if (raw.role !== 'assistant') return null;
  const offer = isObj(raw.offerWebSearch) ? raw.offerWebSearch : null;
  const learned = isObj(raw.learned) ? raw.learned : null;
  return {
    role: 'assistant',
    text: body,
    error: raw.error === true,
    rating: oneOf(raw.rating, ['up', 'down'], null),
    citations: cleanCitations(raw.citations),
    notice: text(raw.notice, 600),
    usedBackgroundKnowledge: raw.usedBackgroundKnowledge === true,
    provider: text(raw.provider, 20) || null,
    edition: editionOf(raw.edition),
    grounding: isObj(raw.grounding) ? { total: num(raw.grounding.total), supported: num(raw.grounding.supported) } : null,
    analysis: cleanAnalysis(raw.analysis),
    source: raw.source === 'web' ? 'web' : null,
    offerWebSearch: offer && {
      query: text(offer.query, 500),
      missing: text(offer.missing, 500),
      left: Math.max(0, num(offer.left)),
      blocked: offer.blocked === true,
    },
    marketData: objects(raw.marketData, 20)
      .filter((q) => typeof q.name === 'string' && Number.isFinite(q.price))
      .map((q) => ({ key: text(q.key, 40) || q.name.slice(0, 40), name: text(q.name, 80), price: q.price, changePercent: Number.isFinite(q.changePercent) ? q.changePercent : null })),
    cached: raw.cached === true,
    learned: learned && { added: texts(learned.added, 5, 200), dropped: texts(learned.dropped, 5, 200) },
  };
}

export function cleanMessages(raw, max = 40) {
  return (Array.isArray(raw) ? raw : []).slice(-max).map(cleanMessage).filter(Boolean);
}

/* --------------------------------- briefing -------------------------------- */

const briefItem = (it) => ({
  clusterId: it.clusterId,
  title: text(it.title) || 'Untitled story',
  summary: text(it.summary, 1200),
  whyItMatters: text(it.whyItMatters, 1200),
  edition: editionOf(it.edition),
  sources: texts(it.sources, 12, 80),
  latestAt: num(it.latestAt),
  relevance: num(it.relevance, null),
  global: num(it.global, null),
  matchedTopics: texts(it.matchedTopics, 12, 80),
  followed: it.followed === true,
  exploration: it.exploration === true,
  repeat: it.repeat === true,
  slot: text(it.slot, 20),
  topChange: isObj(it.topChange) && it.topChange.what ? { type: text(it.topChange.type, 60), what: text(it.topChange.what, 600) } : null,
});

/** A briefing from the API or saved on this device; null when it is not one. */
export function cleanBriefing(raw) {
  if (!isObj(raw) || !Array.isArray(raw.essential)) return null;
  const items = (list) => objects(list, 20).filter((it) => isStoryId(it.clusterId)).map(briefItem);
  return {
    essential: items(raw.essential),
    developing: items(raw.developing),
    understand: items(raw.understand),
    watch: objects(raw.watch, 20)
      .filter((w) => isStoryId(w.clusterId))
      .map((w) => ({
        clusterId: w.clusterId,
        title: text(w.title) || 'Untitled story',
        text: text(w.text, 800),
        classification: text(w.classification, 40),
        uncertainty: text(w.uncertainty, 40),
      })),
    interestsUsed: texts(raw.interestsUsed, 40, 80),
    personalized: raw.personalized === true,
  };
}
