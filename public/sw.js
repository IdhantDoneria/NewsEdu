/* The Meridian Brief service worker.
 *
 * - /_next/static/*: cache-first (hashed, immutable).
 * - Page navigations: network-first, falling back to the last copy of that page,
 *   then to /offline.html.
 * - GET /api/news and /api/intel*: network-first with the last response as the
 *   offline fallback, so the front page and story lists still open offline.
 * Everything else (chat, briefing POSTs, third-party requests) is left alone.
 *   In particular /api/alerts* is never cached: alerts must be live.
 * - Meridian Alerts: `push` shows the dispatcher's notification, `notificationclick`
 *   lands the reader inside the app, `pushsubscriptionchange` re-subscribes
 *   (see docs/alerts-design.md, "Service worker push contract").
 */

const VERSION = 'v1';
const STATIC = `meridian-static-${VERSION}`;
const PAGES = `meridian-pages-${VERSION}`;
const DATA = `meridian-data-${VERSION}`;
const OFFLINE_URL = '/offline.html';
const NAV_TIMEOUT_MS = 6000;
const MAX_ENTRIES = { [PAGES]: 30, [DATA]: 40, [STATIC]: 120 };

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(PAGES)
      .then((cache) => cache.add(OFFLINE_URL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) {
        if (!key.endsWith(VERSION)) await caches.delete(key);
      }
      await self.clients.claim();
    })()
  );
});

async function trim(name) {
  const cache = await caches.open(name);
  const keys = await cache.keys();
  const extra = keys.length - (MAX_ENTRIES[name] || 50);
  for (let i = 0; i < extra; i++) await cache.delete(keys[i]);
}

function fetchWithTimeout(request, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  return fetch(request, { signal: ctrl.signal }).finally(() => clearTimeout(timer));
}

async function networkFirst(request, cacheName, timeoutMs) {
  const cache = await caches.open(cacheName);
  try {
    const response = await fetchWithTimeout(request, timeoutMs);
    if (response.ok) {
      cache.put(request, response.clone()).then(() => trim(cacheName));
    }
    return response;
  } catch (err) {
    const hit = await cache.match(request);
    if (hit) return hit;
    throw err;
  }
}

async function cacheFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(request);
  if (hit) return hit;
  const response = await fetch(request);
  if (response.ok) {
    cache.put(request, response.clone()).then(() => trim(cacheName));
  }
  return response;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/alerts')) return; // live data: straight to the network

  if (url.pathname.startsWith('/_next/static/')) {
    event.respondWith(cacheFirst(request, STATIC));
  } else if (request.mode === 'navigate') {
    event.respondWith(
      networkFirst(request, PAGES, NAV_TIMEOUT_MS).catch(() => caches.match(OFFLINE_URL))
    );
  } else if (url.pathname === '/api/news' || url.pathname.startsWith('/api/intel')) {
    event.respondWith(networkFirst(request, DATA, 8000));
  }
});

/* ------------------------------------------------------------------ */
/* Meridian Alerts: Web Push                                           */
/* ------------------------------------------------------------------ */

const ICON = '/icons/icon-192.png';
const BADGE = '/icons/badge-96.png';

/** Same-origin path only: a push payload can never send the reader elsewhere. */
function safeAlertUrl(raw) {
  try {
    const u = new URL(raw || '/', self.location.origin);
    return u.origin === self.location.origin ? u.pathname + u.search + u.hash : '/';
  } catch {
    return '/';
  }
}

async function updateBadge() {
  try {
    if (!self.navigator || !self.navigator.setAppBadge) return;
    const shown = await self.registration.getNotifications();
    if (shown.length) await self.navigator.setAppBadge(shown.length);
    else if (self.navigator.clearAppBadge) await self.navigator.clearAppBadge();
  } catch {
    /* badge is a nicety */
  }
}

self.addEventListener('push', (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = { title: event.data ? event.data.text() : '' };
  }
  const title = String(payload.title || 'Meridian alert').slice(0, 140);
  const options = {
    body: String(payload.body || '').slice(0, 220),
    tag: String(payload.tag || payload.id || 'meridian-alert'), // same tag replaces a repeat
    icon: ICON,
    badge: BADGE,
    timestamp: Number(payload.ts) || Date.now(),
    requireInteraction: payload.tier === 'critical',
    actions: [{ action: 'open', title: 'Read now' }],
    data: { id: payload.id || null, url: safeAlertUrl(payload.url), tier: payload.tier || null, test: Boolean(payload.test) },
  };
  event.waitUntil(self.registration.showNotification(title, options).then(updateBadge));
});

/** Ask a page to route client-side; if nobody answers within 450 ms, navigate it ourselves. */
function handOff(client, message, url) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (handled) => {
      if (settled) return;
      settled = true;
      resolve(handled);
    };
    try {
      const channel = new MessageChannel();
      channel.port1.onmessage = (e) => done(Boolean(e.data && e.data.handled));
      client.postMessage(message, [channel.port2]);
      setTimeout(() => done(false), 450);
    } catch {
      done(false);
    }
  }).then(async (handled) => {
    if (!handled && 'navigate' in client) {
      try {
        await client.navigate(url);
      } catch {
        /* cross-origin or detached client */
      }
    }
  });
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const url = safeAlertUrl(data.url);
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const existing = windows.find((c) => new URL(c.url).origin === self.location.origin);
      if (existing) {
        try {
          await existing.focus();
        } catch {
          /* focus can be refused; carry on */
        }
        await handOff(existing, { type: 'alert-opened', id: data.id, url }, url);
      } else {
        const opened = await self.clients.openWindow(url);
        if (opened) opened.postMessage({ type: 'alert-opened', id: data.id, url, navigated: true });
      }
      await updateBadge();
    })()
  );
});

self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(
    (async () => {
      try {
        let key = event.oldSubscription && event.oldSubscription.options && event.oldSubscription.options.applicationServerKey;
        if (!key) {
          const res = await fetch('/api/alerts/push/config', { cache: 'no-store' });
          const cfg = res.ok ? await res.json() : null;
          if (!cfg || !cfg.available || !cfg.publicKey) return;
          const pad = '='.repeat((4 - (cfg.publicKey.length % 4)) % 4);
          const raw = atob((cfg.publicKey + pad).replace(/-/g, '+').replace(/_/g, '/'));
          key = Uint8Array.from(raw, (ch) => ch.charCodeAt(0));
        }
        const sub = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
        // Preferences live in the page (localStorage); the server keeps the old ones for this endpoint
        // until the page reconciles on its next load (lib/client/alerts.js reconcilePush).
        await fetch('/api/alerts/push/subscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ subscription: sub.toJSON() }),
        });
      } catch {
        /* the page re-subscribes on its next visit */
      }
    })()
  );
});
