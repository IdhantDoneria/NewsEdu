'use client';

/**
 * Browser shell for Meridian Alerts: localStorage, the polling controller,
 * Notification / service worker / Push wiring. Every decision (who gets
 * interrupted, merging, trimming, labels) lives in lib/alerts/client-logic.mjs
 * and is unit-tested; this file only touches the browser and never throws when
 * storage, Notification, serviceWorker or PushManager are missing.
 */

import {
  STORE_KEY,
  applyActions,
  classifyPlatform,
  emptyState,
  markRead,
  mergeFeed,
  migrateState,
  notificationSpec,
  planDelivery,
  pushPrefs,
  sampleAlert,
  sanitizeFeed,
  subscribedWithKey,
  subscriptionProof,
  unreadCount,
  updatePrefs,
  urlBase64ToUint8Array,
} from '../alerts/client-logic.mjs';

export { urlBase64ToUint8Array };

export const ALERTS_EVENT = 'meridian:alerts';
const POLL_VISIBLE_MS = 60e3;
const POLL_HIDDEN_MS = 5 * 60e3;
const MIN_GAP_MS = 15e3;
const SESSION_KEY = 'meridian.alerts.session';

/* ------------------------------ storage ------------------------------ */

export function loadState() {
  if (typeof window === 'undefined') return emptyState();
  try {
    const raw = window.localStorage.getItem(STORE_KEY);
    return migrateState(raw ? JSON.parse(raw) : null, Date.now());
  } catch {
    return emptyState();
  }
}

export function saveState(state) {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORE_KEY, JSON.stringify(state));
  } catch {
    // Storage full or blocked: alerts still work for this session, nothing persists.
  }
  try {
    window.dispatchEvent(new CustomEvent(ALERTS_EVENT));
  } catch {
    /* ignore */
  }
}

/** Read-modify-write against the freshest stored copy. */
export function updateState(fn) {
  const next = fn(loadState());
  saveState(next);
  return next;
}

/** Mark alert(s) read from anywhere (story ribbon, front page handoff). */
export function markAlertRead(ids) {
  return updateState((s) => markRead(s, ids, Date.now()));
}

export function tzOffsetMinutes() {
  return -new Date().getTimezoneOffset();
}

/**
 * The reader's topic interests (lib/client/userState.js owns this profile; we
 * read the stored JSON directly so the alerts provider does not pull the whole
 * topic taxonomy into every page's first load).
 */
export function readerInterests() {
  try {
    const p = JSON.parse(window.localStorage.getItem('meridian.profile.v1') || 'null');
    return Array.isArray(p?.interests) ? p.interests.filter((t) => typeof t === 'string') : [];
  } catch {
    return [];
  }
}

/** Once per browser session: count the visit and keep the timezone offset fresh. */
export function startSession() {
  if (typeof window === 'undefined') return loadState();
  let first = true;
  try {
    first = !window.sessionStorage.getItem(SESSION_KEY);
    window.sessionStorage.setItem(SESSION_KEY, '1');
  } catch {
    /* session storage unavailable: count once per load */
  }
  return updateState((s) => {
    const tz = tzOffsetMinutes();
    let next = s.prefs.tzOffset === tz ? s : updatePrefs(s, {}, { tzOffset: tz });
    if (first) {
      const now = Date.now();
      next = { ...next, visits: { count: next.visits.count + 1, lastAt: now } };
    }
    return next;
  });
}

/* ------------------------------ platform ------------------------------ */

export function detectPlatform() {
  if (typeof window === 'undefined') return classifyPlatform({});
  const standalone =
    (typeof window.matchMedia === 'function' && window.matchMedia('(display-mode: standalone)').matches) || window.navigator.standalone === true;
  return classifyPlatform({
    ua: navigator.userAgent || '',
    platform: navigator.platform || '',
    maxTouchPoints: navigator.maxTouchPoints || 0,
    standalone,
    hasNotification: 'Notification' in window,
    hasServiceWorker: 'serviceWorker' in navigator,
    hasPushManager: 'PushManager' in window,
    secure: window.isSecureContext !== false,
  });
}

/** 'granted' | 'denied' | 'default' | 'unsupported' */
export function getPermission() {
  if (typeof window === 'undefined' || !('Notification' in window)) return 'unsupported';
  return Notification.permission;
}

/** Best-effort, browser-aware instruction for un-blocking notifications. */
export function unblockHelp() {
  const ua = typeof navigator === 'undefined' ? '' : navigator.userAgent || '';
  if (/iPhone|iPad|iPod/.test(ua)) return 'Open Settings, then Notifications, choose Meridian and turn on Allow Notifications.';
  if (/Android/.test(ua)) return 'Tap the lock icon in the address bar, choose Permissions, then set Notifications to Allow.';
  if (/Firefox/.test(ua)) return 'Click the lock icon in the address bar, clear the blocked Notifications permission, then reload.';
  if (/Safari/.test(ua) && !/Chrome|Chromium/.test(ua)) return 'Open Safari, Settings, Websites, Notifications, and set this site to Allow.';
  return 'Click the lock icon in the address bar, set Notifications to Allow, then reload this page.';
}

/* ------------------------------ service worker ------------------------------ */

const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);

/** The page's service worker registration, registering it if nothing is there yet. */
export async function ensureRegistration() {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return null;
  try {
    let reg = await navigator.serviceWorker.getRegistration('/');
    if (!reg) reg = await navigator.serviceWorker.register('/sw.js');
    return await withTimeout(navigator.serviceWorker.ready, 5000).catch(() => reg);
  } catch {
    return null;
  }
}

/* ------------------------------ badge ------------------------------ */

export function setBadge(count) {
  try {
    if (typeof navigator === 'undefined') return;
    if (count > 0 && navigator.setAppBadge) navigator.setAppBadge(count).catch(() => {});
    else if (navigator.clearAppBadge) navigator.clearAppBadge().catch(() => {});
  } catch {
    /* unsupported */
  }
}

/* ------------------------------ system notifications ------------------------------ */

/** Show a system notification through the service worker (works on Android and desktop). */
export async function showSystemNotification(alert) {
  if (getPermission() !== 'granted') return false;
  const { title, options } = notificationSpec(alert);
  try {
    const reg = await ensureRegistration();
    if (reg?.showNotification) {
      await reg.showNotification(title, options);
      return true;
    }
    // No service worker: a plain Notification (desktop browsers only).
    const n = new Notification(title, { body: options.body, tag: options.tag, icon: options.icon });
    n.onclick = () => {
      window.focus();
      window.location.assign(options.data.url);
      n.close();
    };
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------ network ------------------------------ */

async function request(path, { method = 'GET', body, signal, timeout = 10000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  signal?.addEventListener?.('abort', () => ctrl.abort());
  try {
    const res = await fetch(path, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      cache: method === 'GET' ? 'no-store' : undefined,
      signal: ctrl.signal,
    });
    let json = null;
    try {
      json = await res.json();
    } catch {
      /* not JSON */
    }
    return { ok: res.ok, status: res.status, json };
  } catch {
    return { ok: false, status: 0, json: null };
  } finally {
    clearTimeout(timer);
  }
}

/** @returns {Promise<{ok:true,feed:object}|{ok:false,kind:'not-found'|'unavailable'|'network'|'error'}>} */
export async function fetchFeed(signal) {
  const res = await request('/api/alerts', { signal });
  if (res.ok && res.json) return { ok: true, feed: sanitizeFeed(res.json) };
  if (res.status === 404) return { ok: false, kind: 'not-found' };
  if (res.status === 503) return { ok: false, kind: 'unavailable' };
  if (res.status === 0) return { ok: false, kind: 'network' };
  return { ok: false, kind: 'error' };
}

/* ------------------------------ push ------------------------------ */

export function pushApi(path, body) {
  return request(`/api/alerts/push/${path}`, { method: 'POST', body });
}

/** Subscribe this browser to Web Push and register it with the backend. Safe to repeat. */
export async function subscribePush(publicKey, prefs) {
  const reg = await ensureRegistration();
  if (!reg?.pushManager) return { status: 'unsupported' };
  let sub = await reg.pushManager.getSubscription();
  if (sub && !subscribedWithKey(sub.options?.applicationServerKey, publicKey)) {
    // The site's key changed: the push service would reject messages for the old one.
    await sub.unsubscribe().catch(() => {});
    sub = null;
  }
  if (!sub) {
    try {
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(publicKey) });
    } catch {
      return { status: 'failed' };
    }
  }
  const json = sub.toJSON();
  const proof = subscriptionProof(json);
  if (!proof) return { status: 'failed' };
  const res = await pushApi('subscribe', { subscription: json, prefs: pushPrefs(prefs, readerInterests()) });
  if (res.status === 503) return { status: 'unavailable' };
  if (res.status === 0) return { status: 'offline', proof };
  if (!res.ok) return { status: 'failed' };
  return { status: 'on', proof };
}

export async function unsubscribePush(proof) {
  if (proof) await pushApi('unsubscribe', { endpoint: proof.endpoint, auth: proof.auth }).catch(() => {});
  try {
    const reg = await navigator.serviceWorker?.getRegistration('/');
    const sub = await reg?.pushManager?.getSubscription();
    await sub?.unsubscribe();
  } catch {
    /* ignore */
  }
}

/** Keep the server's copy of the reader's preferences in step (best effort). */
export async function syncPushPrefs(state) {
  if (!state.push) return { ok: false };
  const res = await pushApi('prefs', { endpoint: state.push.endpoint, auth: state.push.auth, prefs: pushPrefs(state.prefs, readerInterests()) });
  if (res.status === 404) return { ok: await restorePush() };
  return { ok: res.ok, status: res.status };
}

const RESYNC_MS = 6 * 3600e3;

/** The server lost our record: register it again now. Resolves to whether it is back. */
async function restorePush() {
  updateState((s) => (s.push ? { ...s, push: { ...s.push, syncedAt: 0 } } : s));
  await reconcilePush();
  return Boolean(loadState().push?.syncedAt);
}

/**
 * Keep background push working without the reader doing anything. This browser
 * holds the master copy of its subscription, so a few times a day it registers
 * it again: that restores a record the server lost, picks up a rotated
 * subscription or site key, and sends changed interests. It also turns push on
 * for readers who enabled notifications before the site supported it.
 */
export async function reconcilePush() {
  const state = loadState();
  const { available, publicKey } = state.pushInfo;
  if (!available || !publicKey || !state.setup.done || !state.prefs.local) return;
  if (getPermission() !== 'granted' || !detectPlatform().canPush) return;
  if (state.push && state.push.key === publicKey && Date.now() - (state.push.syncedAt || 0) < RESYNC_MS) return;
  try {
    const r = await subscribePush(publicKey, state.prefs);
    if (r.status === 'on') updateState((s) => ({ ...s, push: { ...r.proof, key: publicKey, syncedAt: Date.now() } }));
  } catch {
    /* try again next load */
  }
}

/* ------------------------------ enable / disable / test ------------------------------ */

async function askPermission() {
  if (!('Notification' in window)) return 'unsupported';
  try {
    const r = Notification.requestPermission();
    return (r && typeof r.then === 'function' ? await r : await new Promise((ok) => Notification.requestPermission(ok))) || Notification.permission;
  } catch {
    return Notification.permission;
  }
}

/**
 * Turn system notifications (and background push when the backend has it) on.
 * Must be called from a user gesture. Never throws.
 * @returns {Promise<{ok:boolean, code:string, push?:string}>}
 *   code: 'ok' | 'ios-install' | 'unsupported' | 'insecure' | 'denied' | 'dismissed'
 *   push: 'on' | 'unavailable' | 'unsupported' | 'offline' | 'failed'
 */
export async function enableAlerts() {
  const platform = detectPlatform();
  if (platform.kind === 'ios-install') return { ok: false, code: 'ios-install' };
  if (platform.kind === 'unsupported') return { ok: false, code: platform.reason === 'insecure' ? 'insecure' : 'unsupported' };
  const permission = await askPermission();
  if (permission === 'denied') return { ok: false, code: 'denied' };
  if (permission !== 'granted') return { ok: false, code: 'dismissed' };

  await ensureRegistration();
  const state = loadState();
  let push = 'unavailable';
  let proof = state.push;
  if (state.pushInfo.available && state.pushInfo.publicKey) {
    if (!platform.canPush) push = 'unsupported';
    else if (typeof navigator !== 'undefined' && navigator.onLine === false) push = 'offline';
    else {
      const r = await subscribePush(state.pushInfo.publicKey, { ...state.prefs, local: true });
      push = r.status;
      if (r.status === 'on') proof = { ...r.proof, key: state.pushInfo.publicKey, syncedAt: Date.now() };
    }
  }
  updateState((s) => ({
    ...updatePrefs(s, { local: true }),
    setup: { ...s.setup, done: true, enabledAt: Date.now() },
    push: push === 'on' ? proof : s.push,
  }));
  return { ok: true, code: 'ok', push };
}

/** Keep in-app alerts only (no permission asked). */
export function finishSetupInAppOnly() {
  return updateState((s) => ({ ...updatePrefs(s, { local: false }), setup: { ...s.setup, done: true, enabledAt: Date.now() } }));
}

export async function disableAlerts() {
  const state = loadState();
  await unsubscribePush(state.push);
  return updateState((s) => ({ ...updatePrefs(s, { local: false }), push: null }));
}

/**
 * "Send a test alert". Push route when subscribed, else a local system
 * notification; when neither is possible the caller shows an in-app sample.
 * @returns {Promise<{via:'push'|'system'|'toast', ok:boolean, error?:string}>}
 */
export async function sendTestAlert() {
  const state = loadState();
  if (state.push) {
    const proof = { endpoint: state.push.endpoint, auth: state.push.auth };
    let res = await pushApi('test', proof);
    if (res.status === 404 && (await restorePush())) res = await pushApi('test', proof);
    if (res.ok) return { via: 'push', ok: true };
    if (res.status === 429) return { via: 'push', ok: false, error: 'rate-limited' };
    if (res.status === 0) return { via: 'push', ok: false, error: 'offline' };
    // 404/503/other: fall through to a local sample instead of failing.
  }
  if (getPermission() === 'granted' && (await showSystemNotification(sampleAlert()))) return { via: 'system', ok: true };
  return { via: 'toast', ok: true };
}

/* ------------------------------ controller ------------------------------ */

/**
 * Poll the feed, merge it, decide who to interrupt and deliver.
 * @param {{onToast:(alert:object)=>void, onFeed?:(info:{status:string,push?:object})=>void, onFresh?:(alerts:object[])=>void}} h
 * @returns {{stop:()=>void, refresh:(opts?:{force?:boolean})=>Promise<void>, deliver:()=>Promise<void>}}
 */
export function startAlertsController({ onToast, onFeed, onFresh }) {
  let stopped = false;
  let timer = null;
  let inflight = false;
  let idleHandle = null;
  const isVisible = () => document.visibilityState === 'visible';

  async function deliver() {
    if (stopped) return;
    const state = loadState();
    const now = Date.now();
    const canSystem = getPermission() === 'granted' && state.setup.done;
    const actions = planDelivery(state, { now, interests: readerInterests(), visible: isVisible(), canSystem });
    if (!actions.length) return;
    saveState(applyActions(state, actions, now)); // claim first so another tab cannot repeat it
    for (const a of actions) {
      const item = state.inbox.find((x) => x.id === a.id);
      if (!item) continue;
      if (a.action === 'toast') onToast?.(item);
      else if (a.action === 'system') await showSystemNotification(item);
    }
  }

  async function refresh({ force = false } = {}) {
    if (stopped || inflight) return;
    const before = loadState();
    if (!force && Date.now() - before.lastPollAt < MIN_GAP_MS) {
      await deliver();
      return;
    }
    inflight = true;
    let res;
    try {
      res = await fetchFeed();
    } finally {
      inflight = false;
    }
    if (stopped) return;
    if (!res.ok) {
      onFeed?.({ status: res.kind });
      await deliver();
      return;
    }
    const now = Date.now();
    const { state, fresh } = mergeFeed(loadState(), res.feed, now);
    saveState({ ...state, pushInfo: { ...res.feed.push, at: now } });
    onFeed?.({ status: 'ok', push: res.feed.push });
    if (fresh.length) onFresh?.(fresh);
    await deliver();
  }

  const schedule = () => {
    clearTimeout(timer);
    if (stopped) return;
    timer = setTimeout(async () => {
      await refresh().catch(() => {});
      schedule();
    }, isVisible() ? POLL_VISIBLE_MS : POLL_HIDDEN_MS);
  };

  const onVisibility = () => {
    if (isVisible()) refresh().catch(() => {});
    schedule();
  };
  const onFocusOrOnline = () => refresh().catch(() => {});
  const onStorage = (e) => {
    if (e.key === STORE_KEY) window.dispatchEvent(new CustomEvent(ALERTS_EVENT));
  };

  // First poll after first paint: idle callback with a 3 s ceiling.
  const first = () => {
    refresh({ force: true })
      .catch(() => {})
      .finally(schedule);
  };
  if ('requestIdleCallback' in window) idleHandle = window.requestIdleCallback(first, { timeout: 3000 });
  else timer = setTimeout(first, 3000);

  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('focus', onFocusOrOnline);
  window.addEventListener('online', onFocusOrOnline);
  window.addEventListener('storage', onStorage);

  return {
    refresh,
    deliver,
    stop() {
      stopped = true;
      clearTimeout(timer);
      if (idleHandle != null && 'cancelIdleCallback' in window) window.cancelIdleCallback(idleHandle);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', onFocusOrOnline);
      window.removeEventListener('online', onFocusOrOnline);
      window.removeEventListener('storage', onStorage);
    },
  };
}

export { unreadCount };
