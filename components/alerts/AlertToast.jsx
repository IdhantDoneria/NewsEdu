'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { TierLabel } from './AlertCard';
import { ArrowIcon, CloseIcon } from './icons';
import { metaLine } from '@/lib/alerts/client-logic.mjs';

const SHOW_MS = 9000;
const EXIT_MS = 180;
const SWIPE_PX = 70;

/**
 * Live toast: one at a time, compact, never over the chat launcher. The
 * hairline at the top counts down the 9 s and pauses on hover, focus and when
 * the tab is hidden. Swipe, Esc or the close button dismiss it.
 */
export default function AlertToast({ alert, onClose, onOpen }) {
  const ref = useRef(null);
  const timer = useRef(null);
  const remaining = useRef(SHOW_MS);
  const startedAt = useRef(0);
  const [paused, setPaused] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const drag = useRef(null);
  const hovered = useRef(false);
  const focused = useRef(false);

  const dismiss = useCallback(() => {
    setLeaving(true);
    window.setTimeout(onClose, EXIT_MS);
  }, [onClose]);

  const open = useCallback(() => {
    setLeaving(true);
    window.setTimeout(onOpen, 90);
  }, [onOpen]);

  // Countdown with pause/resume.
  useEffect(() => {
    if (paused || leaving) return undefined;
    startedAt.current = Date.now();
    timer.current = window.setTimeout(dismiss, remaining.current);
    return () => {
      window.clearTimeout(timer.current);
      remaining.current = Math.max(800, remaining.current - (Date.now() - startedAt.current));
    };
  }, [paused, leaving, dismiss]);

  const syncPause = useCallback(() => {
    setPaused(hovered.current || focused.current || document.visibilityState !== 'visible' || drag.current != null);
  }, []);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      const active = document.activeElement;
      const noDialog = !document.querySelector('[role="dialog"]');
      if ((ref.current && ref.current.contains(active)) || (noDialog && (active === document.body || !active))) dismiss();
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('visibilitychange', syncPause);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('visibilitychange', syncPause);
    };
  }, [dismiss, syncPause]);

  const onPointerDown = (e) => {
    if (e.target.closest('button')) return;
    drag.current = { x: e.clientX, y: e.clientY };
    e.currentTarget.setPointerCapture?.(e.pointerId);
    syncPause();
  };
  const onPointerMove = (e) => {
    if (!drag.current) return;
    setOffset({ x: Math.max(0, e.clientX - drag.current.x), y: Math.min(0, e.clientY - drag.current.y) });
  };
  const onPointerUp = () => {
    if (!drag.current) return;
    const { x, y } = offset;
    drag.current = null;
    if (x > SWIPE_PX || y < -SWIPE_PX * 0.7) {
      dismiss();
    } else {
      setOffset({ x: 0, y: 0 });
      syncPause();
    }
  };

  if (typeof document === 'undefined') return null;

  const meta = alert.sample ? 'Sample alert' : metaLine(alert);
  const swiping = drag.current != null;

  return createPortal(
    <div className="al-root al-toast-root" data-al-edition={alert.edition}>
      <div
        ref={ref}
        className={`al-toast${leaving ? ' leaving' : ''}${paused ? ' paused' : ''}`}
        data-tier={alert.tier}
        role="status"
        aria-live="polite"
        aria-atomic="true"
        style={{
          transform: offset.x || offset.y ? `translate(${offset.x}px, ${offset.y}px)` : undefined,
          opacity: offset.x ? Math.max(0.3, 1 - offset.x / 240) : undefined,
          transition: swiping ? 'none' : undefined,
        }}
        onMouseEnter={() => {
          hovered.current = true;
          syncPause();
        }}
        onMouseLeave={() => {
          hovered.current = false;
          syncPause();
        }}
        onFocus={() => {
          focused.current = true;
          syncPause();
        }}
        onBlur={() => {
          focused.current = false;
          syncPause();
        }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      >
        <span className="al-toast-progress" aria-hidden="true">
          <span style={{ animationDuration: `${SHOW_MS}ms`, animationPlayState: paused ? 'paused' : 'running' }} />
        </span>
        <div className="al-toast-top">
          <TierLabel tier={alert.tier} />
          <span className="al-toast-meta">{meta}</span>
          <button type="button" className="al-icon-btn al-toast-x" onClick={dismiss} aria-label="Dismiss alert">
            <CloseIcon size={14} />
          </button>
        </div>
        <p className="al-toast-title">{alert.title}</p>
        {alert.why && <p className="al-toast-why">{alert.why}</p>}
        <div className="al-toast-actions">
          <button type="button" className="al-btn-primary al-btn-sm" onClick={open}>
            {alert.sample ? 'Open settings' : 'Read now'} <ArrowIcon size={13} />
          </button>
          <button type="button" className="al-text-btn" onClick={dismiss}>
            Later
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
