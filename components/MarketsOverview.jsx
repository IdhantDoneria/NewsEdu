'use client';

import { useState, useEffect } from 'react';

import { getJson } from '@/lib/client/http';
import { lastChoice, rememberChoice } from '@/lib/client/visit';
import { isoDate } from '@/lib/text.mjs';

const MARKETS = [
  'US', 'China', 'Japan', 'India', 'UK', 'France', 'Canada', 'Germany',
  'Taiwan', 'South Korea', 'Saudi Arabia', 'Switzerland', 'Australia'
];

function formatPrice(n) {
  return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** "Dec 27, 3:30 PM" in the reader's zone; '' for an unusable time. A date, because markets close for days. */
function formatTime(ts) {
  return isoDate(ts) && new Date(ts).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

const usable = (s) => Boolean(s) && [s.price, s.change, s.changePercent].every(Number.isFinite);

function TrendIcon({ up, ...props }) {
  return up ? (
    <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" {...props}>
      <path d="M12 3l9 15H3z" />
    </svg>
  ) : (
    <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" {...props}>
      <path d="M12 21L3 6h18z" />
    </svg>
  );
}

function SnapshotCard({ snapshot, indexName, market }) {
  if (!usable(snapshot)) {
    return (
      <div className="snapshot-box snapshot-empty">
        <h3>{indexName || `${market} Index`}</h3>
        <p>Index data unavailable right now — the price feed may be rate-limited. News and AI summary below are unaffected.</p>
      </div>
    );
  }

  const up = snapshot.change >= 0;
  const dirWord = up ? 'up' : 'down';

  return (
    <div className={`snapshot-box ${up ? 'is-up' : 'is-down'}`}>
      <div className="snapshot-top">
        <h3>{snapshot.name}</h3>
        {formatTime(snapshot.asOf) && <span className="snapshot-asof">as of {formatTime(snapshot.asOf)}</span>}
      </div>
      <div className="snapshot-figures">
        <span className="snapshot-price">
          {formatPrice(snapshot.price)}
          {snapshot.currency && <small>{snapshot.currency}</small>}
        </span>
        <span
          className={`snapshot-change ${up ? 'good' : 'bad'}`}
          aria-label={`${dirWord} ${Math.abs(snapshot.change).toFixed(2)} points, ${Math.abs(snapshot.changePercent).toFixed(2)} percent`}
        >
          <TrendIcon up={up} />
          {up ? '+' : ''}
          {formatPrice(snapshot.change)} ({up ? '+' : ''}
          {snapshot.changePercent.toFixed(2)}%)
        </span>
      </div>
    </div>
  );
}

function SkeletonLines({ count = 3 }) {
  return (
    <div className="skeleton-lines" aria-hidden="true">
      {Array.from({ length: count }).map((_, i) => (
        <span className="skeleton-line" key={i} style={{ width: `${86 - i * 14}%` }} />
      ))}
    </div>
  );
}

export default function MarketsOverview() {
  const [selectedMarket, setSelectedMarket] = useState(() => lastChoice('market', MARKETS) || 'US');
  const [marketData, setMarketData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const [summary, setSummary] = useState(null);
  const [summaryState, setSummaryState] = useState('idle'); // idle | loading | done | failed

  useEffect(() => {
    const ctrl = new AbortController();
    const market = encodeURIComponent(selectedMarket);
    async function fetchData() {
      setLoading(true);
      setError(null);
      setSummary(null);
      setSummaryState('idle');
      try {
        const data = await getJson(`/api/markets?market=${market}`, { signal: ctrl.signal });
        setMarketData({ ...data, articles: Array.isArray(data.articles) ? data.articles : [] });
        setLoading(false);
        // Headlines and the index level are on screen; the AI summary follows.
        if (typeof data.summary === 'string' && data.summary) {
          setSummary(data.summary);
        } else if (data.summaryPending) {
          setSummaryState('loading');
          const later = await getJson(`/api/markets/summary?market=${market}`, { signal: ctrl.signal, timeout: 60_000 }).catch(() => null);
          if (ctrl.signal.aborted) return;
          const text = typeof later?.summary === 'string' ? later.summary : '';
          setSummary(text || null);
          setSummaryState(text ? 'done' : 'failed');
        }
      } catch (err) {
        if (ctrl.signal.aborted) return;
        setError(err.message);
        setLoading(false);
      }
    }
    fetchData();
    return () => ctrl.abort();
  }, [selectedMarket, attempt]);

  return (
    <div className="markets-overview">
      <div className="markets-header">
        <h2>Global Markets Overview</h2>
        <select
          value={selectedMarket}
          onChange={(e) => {
            rememberChoice('market', e.target.value);
            setSelectedMarket(e.target.value);
          }}
          className="market-select"
          aria-label="Select market"
        >
          {MARKETS.map(m => (
            <option key={m} value={m}>{m} Market</option>
          ))}
        </select>
      </div>

      {error && (
        <div className="error-state" role="alert">
          <p>{error}</p>
          <button type="button" className="refresh-btn" onClick={() => setAttempt((n) => n + 1)}>
            Try again
          </button>
        </div>
      )}

      {!error && loading && (
        <div className="market-content" aria-busy="true" aria-live="polite">
          <span className="sr-only">Loading {selectedMarket} market data…</span>
          <div className="snapshot-box skeleton-box">
            <SkeletonLines count={2} />
          </div>
          <div className="market-summary-box">
            <h3>AI Summary</h3>
            <SkeletonLines count={4} />
          </div>
          <div className="market-news-list">
            <h3>Key Developments</h3>
            <ul>
              {[0, 1, 2, 3].map((i) => (
                <li className="market-article skeleton-article" key={i}>
                  <SkeletonLines count={2} />
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}

      {!error && !loading && marketData && (
        <div className="market-content">
          <SnapshotCard snapshot={marketData.snapshot} indexName={marketData.indexName} market={selectedMarket} />

          <div className="market-summary-box">
            <h3>AI Summary</h3>
            {summary ? (
              <div className="summary-text">
                {summary.split('\n\n').map((paragraph, i) => (
                  <p key={i}>{paragraph}</p>
                ))}
              </div>
            ) : summaryState === 'loading' ? (
              <div aria-busy="true" aria-live="polite">
                <span className="sr-only">Writing the {selectedMarket} market summary…</span>
                <SkeletonLines count={4} />
              </div>
            ) : (
              <p className="empty-note">
                {summaryState === 'failed'
                  ? 'The AI summary is unavailable right now. The headlines below are live.'
                  : 'No AI summary for this market.'}
              </p>
            )}
          </div>

          <div className="market-news-list">
            <h3>Key Developments</h3>
            {marketData.newsOk === false || marketData.articles.length === 0 ? (
              <p className="empty-note">
                No live headlines for {selectedMarket} right now — the news source may be
                temporarily unreachable. Try another market or check back shortly.
              </p>
            ) : (
              <ul>
                {marketData.articles.map((article, i) => (
                  <li key={i} className="market-article">
                    <a href={article.link} target="_blank" rel="noopener noreferrer">
                      {article.title}
                    </a>
                    <span className="article-meta">
                      {article.source}
                      {isoDate(article.publishedAt) && (
                        <>
                          {' '}• <time dateTime={isoDate(article.publishedAt)}>{formatTime(article.publishedAt)}</time>
                        </>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
