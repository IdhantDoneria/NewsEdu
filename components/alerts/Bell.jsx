'use client';

import dynamic from 'next/dynamic';
import { useEffect, useRef, useState } from 'react';

import Guard from '../Guard';
import { useAlerts } from './AlertsContext';
import { BellIcon, CloseIcon } from './icons';

const AlertsPanel = dynamic(() => import('./AlertsPanel'), { ssr: false });

function BellInner({ a }) {
  const btnRef = useRef(null);
  const [ringing, setRinging] = useState(false);
  const [edition, setEdition] = useState('geopolitics');
  const { unread, panelOpen, hydrated, ringKey, nudgeOpen, registerBell } = a;

  useEffect(() => registerBell(), [registerBell]);

  // One gentle ring per newly arrived alert.
  useEffect(() => {
    if (!ringKey) return undefined;
    setRinging(true);
    const t = setTimeout(() => setRinging(false), 1400);
    return () => clearTimeout(t);
  }, [ringKey]);

  // The panel is portalled to <body>, so carry the page's edition accent across.
  useEffect(() => {
    const ed = btnRef.current?.closest('[data-edition]')?.getAttribute('data-edition');
    if (ed) setEdition(ed);
  }, [panelOpen, nudgeOpen]);

  const count = hydrated ? unread : 0;
  const label = count > 0 ? `Alerts, ${count} unread` : 'Alerts';

  return (
    <span className="al-bell-wrap">
      <button
        ref={btnRef}
        type="button"
        className={`al-bell${ringing ? ' ringing' : ''}`}
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={panelOpen}
        aria-controls="alerts-panel"
        onClick={a.togglePanel}
        data-open={panelOpen ? 'true' : 'false'}
      >
        <BellIcon />
        {count > 0 && (
          <span className="al-bell-badge" aria-hidden="true">
            {count > 9 ? '9+' : count}
          </span>
        )}
      </button>

      {nudgeOpen && !panelOpen && (
        <div className="al-nudge" role="status">
          <p>Get alerts for what truly breaks</p>
          <div className="al-nudge-actions">
            <button type="button" className="al-nudge-go" onClick={a.openOnboarding}>
              Set up
            </button>
            <button type="button" className="al-nudge-x" onClick={a.dismissNudge} aria-label="Dismiss this tip">
              <CloseIcon size={14} />
            </button>
          </div>
        </div>
      )}

      {panelOpen && <AlertsPanel anchorRef={btnRef} edition={edition} />}
    </span>
  );
}

/** The bell for a page's top bar. Renders nothing outside <AlertsProvider>. */
export default function Bell() {
  const a = useAlerts();
  return a ? (
    <Guard name="alerts-bell">
      <BellInner a={a} />
    </Guard>
  ) : null;
}
