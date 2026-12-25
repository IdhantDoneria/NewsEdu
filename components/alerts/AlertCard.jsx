'use client';

import Link from 'next/link';

import { TIER_META, metaLine } from '@/lib/alerts/client-logic.mjs';

/** Tier label with a quiet live dot for breaking and critical. */
export function TierLabel({ tier }) {
  const meta = TIER_META[tier] || TIER_META.notable;
  return (
    <span className="al-tier" data-tier={tier}>
      {meta.live && <span className="al-live" aria-hidden="true" />}
      {meta.label}
    </span>
  );
}

/**
 * One alert in the inbox. The whole card is a single link to the story, so a
 * tap anywhere lands in the app (client-side navigation).
 */
export default function AlertCard({ alert, now, onOpen }) {
  const unread = !alert.readAt;
  return (
    <li className="al-card" data-tier={alert.tier} data-unread={unread ? 'true' : 'false'}>
      <Link
        href={alert.url}
        prefetch={false}
        className="al-card-link"
        onClick={() => onOpen?.(alert)}
        aria-label={`${TIER_META[alert.tier]?.label || 'Alert'}${unread ? ', unread' : ''}: ${alert.title}`}
      >
        <span className="al-card-head">
          <TierLabel tier={alert.tier} />
          {unread && <span className="al-unread" aria-hidden="true" />}
        </span>
        <span className="al-card-title">{alert.title}</span>
        {alert.why && <span className="al-card-why">{alert.why}</span>}
        <span className="al-card-meta">{metaLine(alert, now)}</span>
      </Link>
    </li>
  );
}
