'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';

import { useAlerts } from './AlertsContext';
import { TierLabel } from './AlertCard';
import { ArrowIcon } from './icons';
import { continueStories, firstReportedLabel, outletsLabel, parseLanding, sanitizeAlert } from '@/lib/alerts/client-logic.mjs';
import { fetchFeed, loadState, markAlertRead } from '@/lib/client/alerts';

/** Reads `from=alert&aid=...` once on the client (the page is server-rendered without it). */
function useLanding() {
  const [landing, setLanding] = useState(null);
  useEffect(() => setLanding(parseLanding(window.location.search)), []);
  return landing;
}

function timeAgo(ts) {
  const mins = Math.floor((Date.now() - ts) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hrs = Math.floor(mins / 60);
  return hrs < 24 ? `${hrs} h ago` : `${Math.floor(hrs / 24)} d ago`;
}

/**
 * Ribbon at the top of a story opened from an alert: tier, when it was first
 * reported and how many outlets carry it. Opening the story marks the alert read.
 */
export function AlertRibbon({ clusterId }) {
  const landing = useLanding();
  const a = useAlerts();
  const [fetched, setFetched] = useState(null);

  const fromInbox =
    landing && (a?.inbox || loadState().inbox).find((x) => x.id === landing.aid || (clusterId && x.clusterId === clusterId));

  useEffect(() => {
    if (!landing) return;
    if (landing.aid) markAlertRead(landing.aid);
  }, [landing]);

  // Opened on a device that never received the alert (link shared, storage cleared): ask the feed.
  useEffect(() => {
    if (!landing || fromInbox || fetched !== null) return undefined;
    let cancelled = false;
    fetchFeed().then((res) => {
      if (cancelled) return;
      const hit = res.ok ? res.feed.alerts.find((x) => x.id === landing.aid || x.clusterId === clusterId) : null;
      setFetched(hit ? sanitizeAlert(hit) : false);
    });
    return () => {
      cancelled = true;
    };
  }, [landing, fromInbox, fetched, clusterId]);

  if (!landing) return null;
  const alert = fromInbox || fetched || null;
  const outlets = alert ? outletsLabel(alert.outlets) : '';

  return (
    <aside className="al-ribbon" data-tier={alert?.tier || 'notable'} aria-label="You opened this story from an alert">
      <div className="al-ribbon-main">
        {alert ? <TierLabel tier={alert.tier} /> : <span className="al-tier" data-tier="notable">Alert</span>}
        <span className="al-ribbon-text">
          {alert ? firstReportedLabel(alert.firstSeenAt || alert.receivedAt) : 'Opened from a Meridian alert'}
          {outlets && <> · {outlets}</>}
        </span>
      </div>
      <Link href="/alerts" prefetch={false} className="al-ribbon-link">
        Alert settings <ArrowIcon size={12} />
      </Link>
    </aside>
  );
}

/** Below the story: the next three top stories of the same edition, and the front page. */
export function ContinueBrief({ clusterId, edition }) {
  const landing = useLanding();
  const [items, setItems] = useState(null);

  useEffect(() => {
    if (!landing) return undefined;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`/api/news?edition=${edition === 'finance' ? 'finance' : 'geopolitics'}`);
        const json = await res.json();
        if (!cancelled) setItems(res.ok ? continueStories(json.articles, clusterId, 3) : []);
      } catch {
        if (!cancelled) setItems([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [landing, edition, clusterId]);

  if (!landing) return null;
  const home = edition === 'finance' ? '/?edition=finance&from=alert' : '/';

  return (
    <section className="al-continue" aria-labelledby="al-continue-h">
      <div className="al-continue-head">
        <h2 id="al-continue-h">Continue with today&apos;s brief</h2>
        <Link href={home} prefetch={false} className="al-continue-all">
          See the full front page <ArrowIcon size={13} />
        </Link>
      </div>
      {items === null ? (
        <ul className="al-continue-list" aria-hidden="true">
          {[0, 1, 2].map((i) => (
            <li key={i} className="al-continue-card al-skel" />
          ))}
        </ul>
      ) : items.length > 0 ? (
        <ul className="al-continue-list">
          {items.map((s, i) => (
            <li key={s.clusterId}>
              <Link href={`/story/${s.clusterId}?edition=${edition}`} prefetch={false} className="al-continue-card">
                <span className="al-continue-n" aria-hidden="true">{i + 1}</span>
                <span className="al-continue-title">{s.title}</span>
                <span className="al-continue-meta">
                  {s.sourceName}
                  {s.publishedAt ? ` · ${timeAgo(s.publishedAt)}` : ''}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
