'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';

import PageChrome from './intel/PageChrome';
import ClassBadge from './intel/ClassBadge';
import {
  getFollows,
  unfollowStory,
  markVisit,
  changesPayload,
} from '@/lib/client/userState';
import { getJson } from '@/lib/client/http';
import { remember, remembered } from '@/lib/client/visit';

function timeAgo(ts) {
  if (!Number.isFinite(ts)) return 'recently';
  const mins = Math.floor((Date.now() - ts) / 60000);
  if (mins < 60) return `${Math.max(1, mins)}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function ChangeCard({ change }) {
  return (
    <div className="change-card">
      <div className="change-head">
        <span className="change-type">{change.type}</span>
        <span className="meta">
          {change.source} · {timeAgo(change.at)}
        </span>
      </div>
      <p className="change-what">
        <a href={change.link} target="_blank" rel="noopener noreferrer">
          {change.what}
        </a>{' '}
        <ClassBadge kind={change.classification} />
      </p>
      {change.detail && <p className="summary">{change.detail}</p>}
      <p className="change-why">
        <b>Why it matters:</b> {change.why}
      </p>
      <p className="meta">{change.replaces}</p>
    </div>
  );
}

export default function Following() {
  // clusterId -> result; null until a check has succeeded. Kept, so Back shows the list at once.
  const [deltas, setDeltas] = useState(() => remembered('deltas') || null);
  const [follows, setFollows] = useState(() => (deltas ? getFollows() : []));
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(!deltas);
  const [hydrated, setHydrated] = useState(Boolean(deltas));
  const request = useRef(0);

  const refresh = useCallback(async (quiet) => {
    const mine = ++request.current;
    const f = getFollows();
    setFollows(f);
    setError(null);
    if (f.length === 0) {
      setLoading(false);
      return;
    }
    if (quiet !== true) setLoading(true);
    try {
      const json = await getJson('/api/changes', { body: changesPayload() });
      if (mine !== request.current) return;
      const results = (Array.isArray(json.results) ? json.results : []).filter((r) => r?.expired || Array.isArray(r?.changes));
      const next = new Map(results.map((r) => [r.clusterId, r]));
      remember('deltas', next);
      setDeltas(next);
    } catch (err) {
      if (mine !== request.current) return;
      setError(err.message);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    setHydrated(true);
  }, []);
  useEffect(() => {
    if (hydrated) refresh(Boolean(remembered('deltas')));
  }, [hydrated, refresh]);

  const onUnfollow = useCallback(
    (id) => {
      unfollowStory(id);
      setFollows(getFollows());
    },
    []
  );

  const caughtUp = useCallback(
    (id) => {
      const delta = deltas?.get(id);
      const follow = getFollows().find((f) => f.clusterId === id);
      const known = new Set(follow?.snapshot?.articleIds || []);
      for (const c of delta?.changes || []) for (const cid of c.citations || []) known.add(cid);
      markVisit(id, [...known]);
      refresh();
    },
    [deltas, refresh]
  );

  return (
    <PageChrome kicker="Followed Stories" title="What Changed">
      {!hydrated || loading ? (
        <div className="state-box">
          <div className="press" />
          Checking your stories for material developments…
        </div>
      ) : follows.length === 0 ? (
        <div className="state-box">
          You aren’t following any stories yet. Open a story’s intelligence page from the{' '}
          <Link href="/">front page</Link> and press “Follow this story” — material developments
          will collect here.
        </div>
      ) : (
        <div className="follow-list">
          {error && (
            <div className="state-box" role="alert">
              <p>{error}</p>
              <button type="button" className="refresh-btn" onClick={refresh}>
                Try again
              </button>
            </div>
          )}
          {follows.map((f) => {
            const delta = deltas?.get(f.clusterId);
            return (
              <section className="follow-block" key={f.clusterId}>
                <div className="section-head">
                  <h2>
                    <Link href={`/story/${f.clusterId}?edition=${f.edition}`}>{f.title}</Link>
                  </h2>
                  <div className="follow-actions">
                    <span className="meta">followed {timeAgo(f.followedAt)}</span>
                    <button className="chip" onClick={() => onUnfollow(f.clusterId)}>
                      Unfollow
                    </button>
                  </div>
                </div>

                {!delta ? (
                  <p className="meta">Not checked for changes yet.</p>
                ) : delta.expired ? (
                  <p className="meta expired-note">
                    This story has left the live 72-hour window. If it returns to the news, it will
                    appear as a new story.
                  </p>
                ) : delta.changes.length === 0 ? (
                  <p className="meta no-change-note">
                    No material change since your last visit
                    {delta.newArticleCount > 0
                      ? ` — ${delta.newArticleCount} new article${delta.newArticleCount === 1 ? ' was' : 's were'} published, but ${delta.newArticleCount === 1 ? 'it adds' : 'they add'} nothing substantive (duplicates and rewrites are suppressed).`
                      : '.'}
                  </p>
                ) : (
                  <>
                    <div className="change-grid">
                      {delta.changes.map((c, i) => (
                        <ChangeCard change={c} key={i} />
                      ))}
                    </div>
                    <div className="caught-up-row">
                      <button className="refresh-btn" onClick={() => caughtUp(f.clusterId)}>
                        Mark caught up
                      </button>
                      {delta.suppressedCount > 0 && (
                        <span className="meta">
                          {delta.suppressedCount} low-information update
                          {delta.suppressedCount === 1 ? '' : 's'} suppressed
                        </span>
                      )}
                    </div>
                  </>
                )}
              </section>
            );
          })}
        </div>
      )}
    </PageChrome>
  );
}
