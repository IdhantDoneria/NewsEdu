'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';

import Guard from './Guard';
import PageChrome from './intel/PageChrome';
import ClassBadge from './intel/ClassBadge';
import { AlertRibbon, ContinueBrief } from './alerts/AlertLanding';
import { getJson } from '@/lib/client/http';
import { remember, remembered } from '@/lib/client/visit';
import {
  followedAs,
  followStory,
  unfollowStory,
  markVisit,
  recordHistory,
} from '@/lib/client/userState';

const KEEP_MS = 10 * 60_000; // how long coming back to a story shows it as it was

/** Every id a story goes by: the one in the link, its current one and earlier ones. */
const idsOf = (id, cluster) => [id, cluster.id, ...(cluster.aliases || [])];

function timeAgo(ts) {
  if (!Number.isFinite(ts)) return 'recently';
  const mins = Math.floor((Date.now() - ts) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function dateLine(ts) {
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });
}

/** Superscript provenance links back to the source articles. */
function Cites({ citations, articlesById }) {
  const refs = (citations || [])
    .map((c) => (typeof c === 'string' ? articlesById.get(c) : c))
    .filter(Boolean);
  if (refs.length === 0) return null;
  return (
    <sup className="cites">
      {refs.map((r, i) => (
        <a
          key={`${r.articleId || r.id}-${i}`}
          href={r.link}
          target="_blank"
          rel="noopener noreferrer"
          title={`${r.source || r.sourceName}: ${r.title}`}
        >
          [{i + 1}]
        </a>
      ))}
    </sup>
  );
}

function Statement({ s, articlesById }) {
  return (
    <p className="intel-statement">
      {s.text}
      <Cites citations={s.citations} articlesById={articlesById} />{' '}
      <ClassBadge kind={s.classification} />
    </p>
  );
}

function Section({ title, children, note }) {
  return (
    <section className="intel-section">
      <div className="section-head">
        <h2>{title}</h2>
        {note && <span className="meta">{note}</span>}
      </div>
      {children}
    </section>
  );
}

/* ------------------------------ Ask this story ------------------------------ */

function AskStory({ clusterId, edition, articlesById, onAsked }) {
  const [question, setQuestion] = useState('');
  const [busy, setBusy] = useState(false);
  const [exchanges, setExchanges] = useState(() => remembered(`asked:${clusterId}`) || []);
  const boxRef = useRef(null);

  const ask = useCallback(
    async (e, { webFor } = {}) => {
      e?.preventDefault?.();
      const q = (webFor || question).trim();
      if (!q || busy) return;
      setBusy(true);
      try {
        const json = await getJson(`/api/intel/${encodeURIComponent(clusterId)}/ask`, {
          body: { question: q, edition, ...(webFor ? { webSearch: true } : {}) },
          timeout: 70_000,
        });
        // A web search is shown as its own exchange; the typed question stays in the box.
        setExchanges((x) => [...x, { q: webFor ? `Web search: ${q}` : q, a: { ...json, statements: Array.isArray(json.statements) ? json.statements : [] } }]);
        if (!webFor) setQuestion('');
        if (!webFor) onAsked?.(q);
      } catch (err) {
        // The question stays in the box, so it can be sent again.
        setExchanges((x) => [...x, { q, a: { answered: false, statements: [], notice: err.message } }]);
      } finally {
        setBusy(false);
      }
    },
    [question, busy, clusterId, edition, onAsked]
  );

  useEffect(() => {
    boxRef.current?.scrollTo?.(0, boxRef.current.scrollHeight);
    if (exchanges.length) remember(`asked:${clusterId}`, exchanges);
  }, [exchanges, clusterId]);

  return (
    <div className="ask-box">
      {exchanges.length > 0 && (
        <div className="ask-thread" ref={boxRef}>
          {exchanges.map((x, i) => (
            <div key={i} className="ask-exchange">
              <p className="ask-q">{x.q}</p>
              {x.a.statements?.length > 0 ? (
                x.a.statements.map((s, j) => (
                  <p className="ask-a" key={j}>
                    {s.text}
                    {s.citations?.length > 0 && (
                      <sup className="cites">
                        {s.citations.map((c, k) => (
                          <a key={k} href={c.link} target="_blank" rel="noopener noreferrer" title={`${c.source}: ${c.title}`}>
                            [{k + 1}]
                          </a>
                        ))}
                      </sup>
                    )}{' '}
                    <ClassBadge kind={s.classification} />
                  </p>
                ))
              ) : (
                <p className="ask-a ask-empty">
                  {x.a.notice || 'The available source set does not support a reliable answer.'}
                </p>
              )}
              {x.a.notice && x.a.statements?.length > 0 && <p className="ask-notice">{x.a.notice}</p>}
              {x.a.offerWebSearch && (
                <div className="ask-web-offer">
                  {x.a.offerWebSearch.blocked ? (
                    <p>This story’s sources don’t cover that, and today’s web-search limit is used up. It resets at midnight UTC.</p>
                  ) : (
                    <>
                      <p>This story’s sources don’t cover that. Want me to search the web for it?</p>
                      <button
                        type="button"
                        className="ask-web-btn"
                        disabled={busy}
                        onClick={() => ask(null, { webFor: x.a.offerWebSearch.query || x.q })}
                      >
                        Search the web for this
                      </button>
                      <span className="ask-notice">
                        {x.a.offerWebSearch.left} web search{x.a.offerWebSearch.left === 1 ? '' : 'es'} left today. Results are not checked against this story.
                      </span>
                    </>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
      <form onSubmit={ask} className="ask-form">
        <input
          type="text"
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          placeholder="Ask about this story — why it happened, what each side wants, what to watch…"
          maxLength={400}
          aria-label="Ask a question about this story"
        />
        <button type="submit" disabled={busy || question.trim().length < 3}>
          {busy ? 'Consulting…' : 'Ask'}
        </button>
      </form>
      <p className="ask-scope-note">
        Answers use only this story’s {articlesById.size} source article
        {articlesById.size === 1 ? '' : 's'} and its intelligence brief.
      </p>
    </div>
  );
}

/* ----------------------------- Source comparison ---------------------------- */

function SourceComparison({ comparison, framing }) {
  if (!comparison) return null;
  if (comparison.singleSource) {
    return (
      <p className="single-source-note">
        Only one outlet in the live window is covering this story — comparison needs a second
        independent source. Treat single-source reporting with proportionate caution.
      </p>
    );
  }
  return (
    <div className="compare-wrap">
      <div className="compare-scroll">
        <table className="compare-table">
          <thead>
            <tr>
              <th>Source</th>
              <th>Headline</th>
              <th>Published</th>
              <th>Score</th>
              <th>Primary focus</th>
            </tr>
          </thead>
          <tbody>
            {comparison.rows.map((r) => (
              <tr key={r.articleId}>
                <td className="cmp-src">{r.source}</td>
                <td>
                  <a href={r.link} target="_blank" rel="noopener noreferrer">
                    {r.headline}
                  </a>
                </td>
                <td className="cmp-time">{timeAgo(r.publishedAt)}</td>
                <td className="cmp-score">{r.meridianScore ?? '—'}</td>
                <td className="cmp-focus">{r.primaryFocus}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {framing?.agreement && (
        <p className="intel-statement">
          <b>Where sources agree:</b> {framing.agreement} <ClassBadge kind="ANALYSIS" />
        </p>
      )}
      {framing?.differences?.map((d, i) => (
        <p className="intel-statement" key={i}>
          <b>Framing difference:</b> {d} <ClassBadge kind="ANALYSIS" />
        </p>
      ))}

      {comparison.emphasis.length > 0 && (
        <ul className="emphasis-list">
          {comparison.emphasis.map((e, i) => (
            <li key={i}>
              <b>{e.dimension}</b> is emphasized by {e.emphasizedBy.join(', ')} but absent from{' '}
              {e.absentFrom.join(', ')}.
            </li>
          ))}
        </ul>
      )}

      {comparison.singleSourceNumbers.length > 0 && (
        <div className="dispute-box">
          <h4>Figures reported by only one outlet</h4>
          <ul>
            {comparison.singleSourceNumbers.map((n, i) => (
              <li key={i}>
                “{n.label}” — {n.source} only <ClassBadge kind="PARTY CLAIM" />
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/* --------------------------------- main page -------------------------------- */

export default function StoryPage({ id, editionHint }) {
  const [data, setData] = useState(() => remembered(`story:${id}`, KEEP_MS) || null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(!data);
  const [following, setFollowing] = useState(false);
  const [related, setRelated] = useState(() => remembered(`related:${id}`) || []);
  const [refining, setRefining] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const ctrl = new AbortController();
    const path = `/api/intel/${encodeURIComponent(id)}`;
    const q = `edition=${editionHint}`;
    const get = (url, timeout) => getJson(url, { signal: ctrl.signal, timeout });
    const show = (next) => {
      setData(next);
      if (!next.pending) remember(`story:${id}`, next);
    };
    let json = remembered(`story:${id}`, KEEP_MS);
    setData(json || null);
    setError(null);
    setRelated(remembered(`related:${id}`) || []);
    setLoading(!json);
    setRefining(false);
    if (json) setFollowing(Boolean(followedAs(idsOf(id, json.cluster))));

    (async () => {
      try {
        // 1. Fast: the stored or extractive brief, shown immediately.
        if (!json) {
          json = await get(`${path}?fast=1&${q}`);
          if (!json.cluster || !json.intel || !Array.isArray(json.articles)) throw new Error('unexpected reply');
          show(json);
          setLoading(false);
          // Reading this page is the visit baseline for "What Changed" and
          // feeds Weekly Recall history — all stored locally.
          const followed = followedAs(idsOf(id, json.cluster));
          setFollowing(Boolean(followed));
          markVisit(followed || id, json.cluster.articleIds);
          recordHistory({
            clusterId: id,
            title: json.cluster.title,
            edition: json.cluster.edition,
            kind: 'read',
          });
        }

        // 2. Upgrade to the AI analysis in the background.
        if (json.pending) {
          setRefining(true);
          try {
            const full = await get(`${path}?${q}`, 70_000);
            if (full.cluster && full.intel && Array.isArray(full.articles)) {
              json = full;
              show(json);
            }
          } catch {
            /* keep the extractive brief */
          }
          if (ctrl.signal.aborted) return;
          setRefining(false);
        }

        // 3. Framing narrative, last: it is the least important part.
        if (json.framingPending) {
          try {
            const f = await get(`${path}/framing?${q}`, 70_000);
            if (f.framing) show({ ...json, framing: f.framing, framingPending: false });
          } catch {
            /* optional */
          }
        }
      } catch (err) {
        if (ctrl.signal.aborted) return;
        setData(null);
        setError(err.name === 'RequestError' ? err : new Error('This story could not be loaded.'));
        setLoading(false);
      }
    })();
    return () => ctrl.abort();
  }, [id, editionHint, attempt]);

  // Related developments: other clusters sharing entities, bounded to 4.
  const clusterEdition = data?.cluster?.edition;
  const entityKey = (data?.cluster?.entities || []).join('|');
  useEffect(() => {
    if (!clusterEdition) return undefined;
    const ctrl = new AbortController();
    (async () => {
      try {
        const json = await getJson(`/api/intel?edition=${clusterEdition}`, { signal: ctrl.signal });
        const mine = new Set(entityKey.split('|'));
        const rel = (Array.isArray(json.clusters) ? json.clusters : [])
          .filter((c) => c.id !== id)
          .map((c) => ({ c, overlap: (c.entities || []).filter((e) => mine.has(e)).length }))
          .filter((x) => x.overlap >= 2)
          .sort((a, b) => b.overlap - a.overlap)
          .slice(0, 4)
          .map((x) => x.c);
        remember(`related:${id}`, rel);
        setRelated(rel);
      } catch {
        /* related is optional */
      }
    })();
    return () => ctrl.abort();
  }, [clusterEdition, entityKey, id]);

  const articlesById = useMemo(
    () => new Map((data?.articles || []).map((a) => [a.id, { ...a, articleId: a.id, source: a.sourceName }])),
    [data]
  );

  const toggleFollow = useCallback(() => {
    if (!data) return;
    if (following) {
      idsOf(id, data.cluster).forEach(unfollowStory);
      setFollowing(false);
    } else {
      followStory({
        clusterId: id,
        title: data.cluster.title,
        edition: data.cluster.edition,
        articleIds: data.cluster.articleIds,
      });
      setFollowing(true);
    }
  }, [data, following, id]);

  const onAsked = useCallback(() => {
    if (!data) return;
    recordHistory({
      clusterId: id,
      title: data.cluster.title,
      edition: data.cluster.edition,
      kind: 'asked',
    });
  }, [data, id]);

  if (loading) {
    return (
      <PageChrome kicker="Story Intelligence" edition={editionHint}>
        <div className="state-box">
          <div className="press" />
          Assembling the intelligence brief…
        </div>
      </PageChrome>
    );
  }

  if (error || !data) {
    return (
      <PageChrome kicker="Story Intelligence" title="Story unavailable" edition={editionHint}>
        <div className="state-box" role="alert">
          <p>{error?.message}</p>
          <p className="state-actions">
            {error?.status !== 404 && (
              <button type="button" className="refresh-btn" onClick={() => setAttempt((n) => n + 1)}>
                Try again
              </button>
            )}
            <Link href="/">← Back to the front page</Link>
          </p>
        </div>
      </PageChrome>
    );
  }

  const { cluster, intel, comparison, framing } = data;
  const thin = data.articles.length < 2;

  return (
    <PageChrome
      kicker={`Story Intelligence · ${cluster.edition === 'finance' ? 'Finance' : 'Geopolitics'} · updated ${timeAgo(cluster.latestAt)}`}
      title={cluster.title}
      edition={cluster.edition}
      actions={
        <div className="story-actions">
          <button className={`follow-btn${following ? ' on' : ''}`} onClick={toggleFollow}>
            {following ? '✓ Following — you’ll see what changes' : '+ Follow this story'}
          </button>
          <span className="meta">
            {data.articles.length} article{data.articles.length === 1 ? '' : 's'} ·{' '}
            {cluster.sources.length} source{cluster.sources.length === 1 ? '' : 's'}
            {refining
              ? ' · writing the AI analysis…'
              : intel.mode === 'fallback' &&
                (data.aiConfigured
                  ? ' · extractive brief (the AI analysis isn’t available right now)'
                  : ' · extractive brief (AI analysis not configured)')}
            {!refining && intel.mode === 'ai' && intel.grounding?.total > 0 &&
              ` · ${intel.grounding.supported} of ${intel.grounding.total} factual claims verified against source quotes`}
          </span>
        </div>
      }
    >
      <Guard name="alert-ribbon">
        <AlertRibbon clusterId={id} />
      </Guard>
      <div className="story-grid">
        <div className="story-main">
          <Section title="What Happened">
            <Statement s={intel.whatHappened} articlesById={articlesById} />
          </Section>

          {intel.whyItMatters?.length > 0 && (
            <Section title="Why It Matters">
              {intel.whyItMatters.map((s, i) => (
                <Statement key={i} s={s} articlesById={articlesById} />
              ))}
            </Section>
          )}

          {intel.background?.length > 0 && (
            <Section title="Essential Background" note="only what you need to read this event">
              {intel.background.map((s, i) => (
                <Statement key={i} s={s} articlesById={articlesById} />
              ))}
            </Section>
          )}

          {intel.stakeholders?.length > 0 && (
            <Section title="Stakeholder Positions" note="public position vs. inferred interest">
              <div className="stakeholder-grid">
                {intel.stakeholders.map((s, i) => (
                  <div className="stakeholder-card" key={i}>
                    <h4>{s.actor}</h4>
                    {s.publiclyClaims && (
                      <p>
                        <b>Publicly claims:</b> {s.publiclyClaims} <ClassBadge kind="PARTY CLAIM" />
                      </p>
                    )}
                    {s.wants && (
                      <p>
                        <b>Wants:</b> {s.wants} <ClassBadge kind="ANALYSIS" />
                      </p>
                    )}
                    {s.opposes && (
                      <p>
                        <b>Opposes:</b> {s.opposes} <ClassBadge kind="ANALYSIS" />
                      </p>
                    )}
                    {s.mayCompromiseOn && (
                      <p>
                        <b>May compromise on:</b> {s.mayCompromiseOn} <ClassBadge kind="ANALYSIS" />
                      </p>
                    )}
                  </div>
                ))}
              </div>
            </Section>
          )}

          {intel.disagreements?.length > 0 && (
            <Section title="Points of Disagreement">
              {intel.disagreements.map((s, i) => (
                <Statement key={i} s={s} articlesById={articlesById} />
              ))}
            </Section>
          )}

          {intel.scenarios?.length > 0 && (
            <Section title="What Could Happen Next" note="possibilities, not predictions">
              <div className="scenario-list">
                {intel.scenarios.map((s, i) => (
                  <div className="scenario-card" key={i}>
                    <p className="scenario-desc">
                      {s.description} <ClassBadge kind="SCENARIO" uncertainty={s.uncertainty} />
                    </p>
                    {s.signals?.length > 0 && (
                      <p className="scenario-signals">
                        <b>Signals:</b> {s.signals.join(' · ')}
                      </p>
                    )}
                    {s.counterSignals?.length > 0 && (
                      <p className="scenario-signals">
                        <b>Counter-signals:</b> {s.counterSignals.join(' · ')}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            </Section>
          )}

          <Section
            title="How Sources Cover It"
            note={comparison.singleSource ? undefined : `${comparison.sourceCount} independent outlets`}
          >
            <SourceComparison comparison={comparison} framing={framing} />
          </Section>

          <Section title="Ask About This Story">
            <AskStory
              clusterId={id}
              edition={cluster.edition}
              articlesById={articlesById}
              onAsked={onAsked}
            />
          </Section>
        </div>

        <aside className="story-rail">
          {intel.keyActors?.length > 0 && (
            <div className="rail-block">
              <h3>Key Actors</h3>
              <ul className="actor-list">
                {intel.keyActors.map((a, i) => (
                  <li key={i}>
                    <b>{a.name}</b>
                    {a.role && <span> — {a.role}</span>}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {intel.keyNumbers?.length > 0 && (
            <div className="rail-block">
              <h3>Key Numbers</h3>
              <ul className="numbers-list">
                {intel.keyNumbers.map((n, i) => (
                  <li key={i}>
                    <b>{n.value}</b> <span>{n.label}</span>
                    <Cites citations={n.citations} articlesById={articlesById} />
                  </li>
                ))}
              </ul>
            </div>
          )}

          {intel.timeline?.length > 0 && (
            <div className="rail-block">
              <h3>Timeline</h3>
              <ol className="timeline">
                {intel.timeline.map((t, i) => (
                  <li key={i}>
                    <time>{t.at ? dateLine(t.at) : '—'}</time>
                    <p>
                      {t.text}
                      <Cites citations={t.citations} articlesById={articlesById} />
                    </p>
                  </li>
                ))}
              </ol>
            </div>
          )}

          <div className="rail-block">
            <h3>Source Articles</h3>
            <ul className="provenance-list">
              {data.articles.map((a) => (
                <li key={a.id}>
                  <a href={a.link} target="_blank" rel="noopener noreferrer">
                    {a.title}
                  </a>
                  <span className="meta">
                    {a.sourceName} · {timeAgo(a.publishedAt)} · score {a.meridianScore}
                  </span>
                </li>
              ))}
            </ul>
            {thin && (
              <p className="meta thin-note">
                Single-article story — analysis is limited until more coverage arrives.
              </p>
            )}
          </div>

          {related.length > 0 && (
            <div className="rail-block">
              <h3>Related Developments</h3>
              <ul className="related-list">
                {related.map((c) => (
                  <li key={c.id}>
                    <Link href={`/story/${c.id}?edition=${c.edition}`}>{c.title}</Link>
                    <span className="meta">
                      {c.size} article{c.size === 1 ? '' : 's'} · {timeAgo(c.latestAt)}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </aside>
      </div>
      <Guard name="continue">
        <ContinueBrief clusterId={id} edition={cluster.edition} />
      </Guard>
    </PageChrome>
  );
}
