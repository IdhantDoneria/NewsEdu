'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import AlertCard from './AlertCard';
import { useAlerts } from './AlertsContext';
import { ArrowIcon, CloseIcon, MeridianMark } from './icons';
import { useDialog, useTick } from './useDialog';
import { channelSummary, pausedLabel, panelOrder } from '@/lib/alerts/client-logic.mjs';

const DWELL_READ_MS = 1400;

/** Popover on desktop, bottom sheet on phones (the switch is pure CSS). */
export default function AlertsPanel({ anchorRef, edition }) {
  const a = useAlerts();
  const rootRef = useRef(null);
  const listRef = useRef(null);
  const closeRef = useRef(null);
  const [anchor, setAnchor] = useState(null);
  const [drag, setDrag] = useState(0);
  const dragStart = useRef(null);
  const now = useTick(60000);

  const { closePanel, markAllRead, unread, inbox, prefs, state, channels, feedStatus } = a;

  useDialog({ active: true, rootRef, onClose: closePanel, initialFocusRef: closeRef, returnFocusRef: anchorRef, lockScroll: false });

  // Anchor the popover under the bell.
  useEffect(() => {
    const place = () => {
      const r = anchorRef.current?.getBoundingClientRect();
      if (r) setAnchor({ top: Math.round(r.bottom + 10), right: Math.max(12, Math.round(window.innerWidth - r.right - 4)) });
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [anchorRef]);

  // Seen is read: once the reader has had a moment with the list the markers fade.
  useEffect(() => {
    if (unread === 0) return undefined;
    const t = setTimeout(markAllRead, DWELL_READ_MS);
    return () => clearTimeout(t);
  }, [unread, markAllRead]);

  const onListKey = (e) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
    const links = [...(listRef.current?.querySelectorAll('a.al-card-link') || [])];
    if (!links.length) return;
    const i = links.indexOf(document.activeElement);
    let next = i;
    if (e.key === 'ArrowDown') next = Math.min(links.length - 1, i + 1);
    else if (e.key === 'ArrowUp') next = Math.max(0, i - 1);
    else if (e.key === 'Home') next = 0;
    else next = links.length - 1;
    e.preventDefault();
    links[next]?.focus();
  };

  const onOpen = useCallback(
    (alert) => {
      a.markOneRead(alert.id);
      closePanel();
    },
    [a, closePanel]
  );

  // Phones: drag the handle or header down to dismiss the sheet.
  const onPointerDown = (e) => {
    if (e.target.closest('button, a')) return;
    dragStart.current = e.clientY;
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const onPointerMove = (e) => {
    if (dragStart.current == null) return;
    setDrag(Math.max(0, e.clientY - dragStart.current));
  };
  const onPointerUp = () => {
    if (dragStart.current == null) return;
    dragStart.current = null;
    if (drag > 90) closePanel();
    else setDrag(0);
  };

  if (typeof document === 'undefined') return null;

  const paused = pausedLabel(prefs, now);
  const failed = feedStatus !== 'idle' && feedStatus !== 'ok';
  const empty = inbox.length === 0;

  return createPortal(
    <div className="al-root" data-al-edition={edition}>
      <div className="al-backdrop" onClick={closePanel} aria-hidden="true" />
      <section
        id="alerts-panel"
        ref={rootRef}
        className="al-panel"
        role="dialog"
        aria-modal="true"
        aria-label="Alerts"
        tabIndex={-1}
        style={{
          '--al-top': anchor ? `${anchor.top}px` : '64px',
          '--al-right': anchor ? `${anchor.right}px` : '16px',
          '--al-drag': `${drag}px`,
        }}
        data-dragging={drag > 0 ? 'true' : 'false'}
      >
        <div
          className="al-sheet-drag"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
        >
          <span className="al-handle" aria-hidden="true" />
          <header className="al-panel-head">
            <div>
              <h2>Alerts</h2>
              <p aria-live="polite">{unread > 0 ? `${unread} unread` : empty ? 'Nothing waiting' : 'All caught up'}</p>
            </div>
            <div className="al-panel-actions">
              <button type="button" className="al-text-btn" onClick={markAllRead} disabled={unread === 0}>
                Mark all read
              </button>
              <button ref={closeRef} type="button" className="al-icon-btn" onClick={closePanel} aria-label="Close alerts">
                <CloseIcon />
              </button>
            </div>
          </header>
        </div>

        <div className="al-panel-body">
          {paused && (
            <div className="al-strip" role="status">
              <span>{paused}</span>
              <button type="button" className="al-text-btn" onClick={() => a.pause(null)}>
                Resume
              </button>
            </div>
          )}

          {!state.setup.done && !empty && (
            <div className="al-strip al-strip-cta">
              <span>Get alerts outside this tab</span>
              <button type="button" className="al-text-btn" onClick={a.openOnboarding}>
                Set up <ArrowIcon size={12} />
              </button>
            </div>
          )}

          {failed && !empty && (
            <p className="al-note" role="status">
              Couldn&apos;t refresh just now. Showing the latest alerts we received.
            </p>
          )}

          {empty ? (
            failed ? (
              <div className="al-empty">
                <MeridianMark />
                <h3>Alerts are unavailable right now</h3>
                <p>{feedStatus === 'network' ? 'You seem to be offline.' : 'We could not reach the alerts feed.'} Nothing is lost: we will try again shortly.</p>
                <button type="button" className="al-btn-quiet" onClick={() => a.refresh()}>
                  Try again
                </button>
              </div>
            ) : (
              <div className="al-empty">
                <MeridianMark />
                <h3>Nothing urgent</h3>
                <p>We only interrupt you when it matters.</p>
                {!state.setup.done && (
                  <button type="button" className="al-btn-quiet" onClick={a.openOnboarding}>
                    Set up alerts
                  </button>
                )}
              </div>
            )
          ) : (
            <ul className="al-list" ref={listRef} onKeyDown={onListKey} aria-label="Recent alerts">
              {panelOrder(inbox).map((alert) => (
                <AlertCard key={alert.id} alert={alert} now={now} onOpen={onOpen} />
              ))}
            </ul>
          )}
        </div>

        <footer className="al-panel-foot">
          <span className="al-foot-status">{channelSummary(channels)}</span>
          <Link href="/alerts" prefetch={false} className="al-foot-link" onClick={closePanel}>
            Settings <ArrowIcon size={12} />
          </Link>
        </footer>
      </section>
    </div>,
    document.body
  );
}
