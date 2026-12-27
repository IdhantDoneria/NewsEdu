'use client';

import dynamic from 'next/dynamic';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';

import Guard from '../Guard';
import { AlertsContext } from './AlertsContext';
import {
  ALERTS_EVENT,
  detectPlatform,
  disableAlerts,
  enableAlerts,
  finishSetupInAppOnly,
  getPermission,
  loadState,
  markAlertRead,
  readerInterests,
  reconcilePush,
  sendTestAlert,
  setBadge,
  startAlertsController,
  startSession,
  syncPushPrefs,
  tzOffsetMinutes,
  updateState,
} from '@/lib/client/alerts';
import {
  channelStatus,
  classifyPlatform,
  emptyState,
  isPaused,
  pauseUntil,
  safeInternalUrl,
  sampleAlert,
  shouldShowNudge,
  unreadCount,
  updatePrefs,
} from '@/lib/alerts/client-logic.mjs';

// Everything heavy is split out: the provider itself is a few KB of glue.
const AlertToast = dynamic(() => import('./AlertToast'), { ssr: false });
const AlertsOnboarding = dynamic(() => import('./AlertsOnboarding'), { ssr: false });

const NUDGE_DELAY_MS = 20e3;
const NUDGE_VISIBLE_MS = 14e3;

/**
 * Mounted once from app/layout.js. Owns the stored alert state, the polling
 * controller (in-app toasts and system notifications), the bell nudge and the
 * onboarding sheet. Components read it through useAlerts().
 */
export default function AlertsProvider({ children }) {
  const router = useRouter();
  const [hydrated, setHydrated] = useState(false);
  const [state, setState] = useState(emptyState);
  const [permission, setPermission] = useState('unsupported');
  const [platform, setPlatform] = useState(() => classifyPlatform({}));
  const [feedStatus, setFeedStatus] = useState('idle'); // idle | ok | not-found | unavailable | network | error
  const [panelOpen, setPanelOpen] = useState(false);
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const [toast, setToast] = useState(null);
  const [ringKey, setRingKey] = useState(0);
  const [nudgeOpen, setNudgeOpen] = useState(false);
  const [interests, setInterests] = useState([]);

  const controller = useRef(null);
  const bells = useRef(0);
  const lastActivity = useRef(0);
  const syncTimer = useRef(null);
  const stateRef = useRef(state);
  stateRef.current = state;

  const reload = useCallback(() => {
    setState(loadState());
    setPermission(getPermission());
    setInterests(readerInterests());
  }, []);

  /* ----------------------------- boot ----------------------------- */
  useEffect(() => {
    setState(startSession());
    setPermission(getPermission());
    setPlatform(detectPlatform());
    setInterests(readerInterests());
    setHydrated(true);

    const onChange = () => setState(loadState());
    const onVisible = () => setPermission(getPermission());
    const onProfile = () => setInterests(readerInterests());
    window.addEventListener(ALERTS_EVENT, onChange);
    window.addEventListener('meridian:profile', onProfile);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);

    let reconciled = false;
    controller.current = startAlertsController({
      onToast: (alert) => setToast(alert),
      onFeed: ({ status, push }) => {
        setFeedStatus(status);
        // The feed carries the push key, so this is the first moment push can be put right.
        if (push?.available && !reconciled) {
          reconciled = true;
          reconcilePush();
        }
      },
      onFresh: () => setRingKey((k) => k + 1),
    });

    const activity = () => {
      lastActivity.current = Date.now();
    };
    window.addEventListener('pointerdown', activity, { passive: true });
    window.addEventListener('keydown', activity, { passive: true });
    window.addEventListener('scroll', activity, { passive: true });

    return () => {
      controller.current?.stop();
      window.removeEventListener(ALERTS_EVENT, onChange);
      window.removeEventListener('meridian:profile', onProfile);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
      window.removeEventListener('pointerdown', activity);
      window.removeEventListener('keydown', activity);
      window.removeEventListener('scroll', activity);
    };
  }, []);

  /* ----------------- notificationclick -> stay inside the app ----------------- */
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return undefined;
    const onMessage = (e) => {
      const msg = e.data;
      if (!msg || msg.type !== 'alert-opened') return;
      if (msg.id) markAlertRead(msg.id);
      const url = safeInternalUrl(msg.url || '');
      const port = e.ports && e.ports[0];
      if (url && port) {
        router.push(url);
        port.postMessage({ handled: true });
      }
      controller.current?.refresh({ force: true });
    };
    navigator.serviceWorker.addEventListener('message', onMessage);
    return () => navigator.serviceWorker.removeEventListener('message', onMessage);
  }, [router]);

  /* ----------------------------- app badge ----------------------------- */
  const unread = unreadCount(state);
  useEffect(() => {
    if (!hydrated) return;
    setBadge(panelOpen ? 0 : unread);
  }, [hydrated, unread, panelOpen]);

  /* ----------------------------- nudge ----------------------------- */
  useEffect(() => {
    if (!hydrated || !shouldShowNudge(loadState())) return undefined;
    let cancelled = false;
    let timer = window.setTimeout(function attempt() {
      if (cancelled) return;
      const quiet = Date.now() - lastActivity.current > 3000;
      const busy = document.visibilityState !== 'visible' || document.querySelector('[role="dialog"]');
      if (bells.current > 0 && quiet && !busy && shouldShowNudge(loadState())) {
        updateState((s) => ({ ...s, nudge: { ...s.nudge, shownAt: Date.now(), count: (s.nudge.count || 0) + 1 } }));
        setNudgeOpen(true);
        return;
      }
      timer = window.setTimeout(attempt, 4000);
    }, NUDGE_DELAY_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [hydrated]);

  const dismissNudge = useCallback(() => {
    setNudgeOpen(false);
    updateState((s) => ({ ...s, nudge: { ...s.nudge, dismissedAt: Date.now() } }));
  }, []);

  useEffect(() => {
    if (!nudgeOpen) return undefined;
    const t = window.setTimeout(dismissNudge, NUDGE_VISIBLE_MS);
    return () => window.clearTimeout(t);
  }, [nudgeOpen, dismissNudge]);

  /* ----------------------------- actions ----------------------------- */
  const closePanel = useCallback(() => setPanelOpen(false), []);
  const openOnboarding = useCallback(() => {
    setPanelOpen(false);
    setNudgeOpen(false);
    setOnboardingOpen(true);
  }, []);
  const closeOnboarding = useCallback(() => {
    setOnboardingOpen(false);
    // Closing without finishing counts as "not now": remember it, never nag.
    updateState((s) => (s.setup.done ? s : { ...s, setup: { ...s.setup, dismissedAt: Date.now() } }));
  }, []);

  const openPanel = useCallback(() => {
    const s = loadState();
    // Tapping the bell before setup with nothing to show: go straight to setup.
    if (!s.setup.done && s.inbox.length === 0) {
      openOnboarding();
      return;
    }
    setNudgeOpen(false);
    setPanelOpen(true);
  }, [openOnboarding]);

  const togglePanel = useCallback(() => {
    if (panelOpen) setPanelOpen(false);
    else openPanel();
  }, [panelOpen, openPanel]);

  const markOneRead = useCallback((id) => markAlertRead(id), []);
  const markAllRead = useCallback(() => markAlertRead('all'), []);

  const scheduleSync = useCallback(() => {
    window.clearTimeout(syncTimer.current);
    syncTimer.current = window.setTimeout(() => syncPushPrefs(loadState()), 900);
  }, []);

  const setPrefs = useCallback(
    (patch) => {
      // Touching any preference counts as having set alerts up: no more nudging.
      updateState((s) => {
        const next = updatePrefs(s, patch, { tzOffset: tzOffsetMinutes() });
        return s.setup.done ? next : { ...next, setup: { ...next.setup, done: true } };
      });
      scheduleSync();
    },
    [scheduleSync]
  );

  const pause = useCallback(
    (kind) => {
      const until = kind ? pauseUntil(kind, Date.now(), tzOffsetMinutes()) : 0;
      setPrefs({ pausedUntil: until });
    },
    [setPrefs]
  );

  const enable = useCallback(async () => {
    const result = await enableAlerts();
    reload();
    controller.current?.deliver();
    return result;
  }, [reload]);

  const finishInAppOnly = useCallback(() => {
    finishSetupInAppOnly();
    reload();
  }, [reload]);

  const disable = useCallback(async () => {
    await disableAlerts();
    reload();
  }, [reload]);

  const sendTest = useCallback(async () => {
    const r = await sendTestAlert();
    if (r.via === 'toast') setToast({ ...sampleAlert(), sample: true });
    return r;
  }, []);

  const refresh = useCallback(() => controller.current?.refresh({ force: true }), []);

  const registerBell = useCallback(() => {
    bells.current += 1;
    return () => {
      bells.current -= 1;
    };
  }, []);

  const openAlert = useCallback(
    (alert) => {
      if (!alert.sample) markAlertRead(alert.id);
      const url = safeInternalUrl(alert.url);
      if (url) router.push(url);
    },
    [router]
  );

  const channels = useMemo(
    () => channelStatus({ platform, permission, prefs: state.prefs, push: state.push, pushInfo: state.pushInfo }),
    [platform, permission, state.prefs, state.push, state.pushInfo]
  );

  const value = useMemo(
    () => ({
      hydrated,
      state,
      prefs: state.prefs,
      inbox: state.inbox,
      unread,
      permission,
      platform,
      channels,
      feedStatus,
      interests,
      paused: isPaused(state.prefs),
      panelOpen,
      onboardingOpen,
      nudgeOpen,
      ringKey,
      openPanel,
      closePanel,
      togglePanel,
      openOnboarding,
      closeOnboarding,
      dismissNudge,
      markOneRead,
      markAllRead,
      setPrefs,
      pause,
      enable,
      disable,
      finishInAppOnly,
      sendTest,
      refresh,
      registerBell,
      openAlert,
    }),
    [
      hydrated, state, unread, permission, platform, channels, feedStatus, interests, panelOpen, onboardingOpen, nudgeOpen, ringKey,
      openPanel, closePanel, togglePanel, openOnboarding, closeOnboarding, dismissNudge, markOneRead, markAllRead, setPrefs, pause,
      enable, disable, finishInAppOnly, sendTest, refresh, registerBell, openAlert,
    ]
  );

  return (
    <AlertsContext.Provider value={value}>
      {children}
      {toast && (
        <Guard key={toast.id} name="alert-toast" onError={() => setToast(null)}>
          <AlertToast
            alert={toast}
            onClose={() => setToast(null)}
            onOpen={() => {
              openAlert(toast);
              setToast(null);
            }}
          />
        </Guard>
      )}
      {onboardingOpen && (
        <Guard name="alerts-setup" onError={closeOnboarding}>
          <AlertsOnboarding />
        </Guard>
      )}
    </AlertsContext.Provider>
  );
}

