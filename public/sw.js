/* The Meridian Brief service worker.
 *
 * - /_next/static/*: cache-first (hashed, immutable).
 * - Page navigations: network-first, falling back to the last copy of that page,
 *   then to /offline.html. Tapping a link inside the app never requests the page
 *   itself, so PwaRegister reports where the reader is and a copy is kept then.
 * - GET /api/news and /api/intel*: network-first with the last response as the
 *   offline fallback, so the front page and story lists still open offline.
 * A slow network only gives way to a saved copy; with nothing saved the request
 * is left to finish, however long it takes, and is never cut off.
 * Everything else (chat, briefing POSTs, third-party requests) is left alone.
 *   In particular /api/alerts* is never cached: alerts must be live.
 * - Meridian Alerts: `push` shows the dispatcher's notification, `notificationclick`
 *   lands the reader inside the app, `pushsubscriptionchange` re-subscribes
 *   (see docs/alerts-design.md, "Service worker push contract").
 */

const VERSION = 'v2';
const SHELL = `meridian-shell-${VERSION}`; // the offline page: never trimmed
const STATIC = `meridian-static-${VERSION}`;
const PAGES = `meridian-pages-${VERSION}`;
const DATA = `meridian-data-${VERSION}`;
const OFFLINE_URL = '/offline.html';
const SLOW_PAGE_MS = 6000;
const SLOW_DATA_MS = 8000;
const PAGE_FRESH_MS = 24 * 3600 * 1000; // re-save a page the reader revisits by tapping at most daily
const MAX_ENTRIES = { [PAGES]: 60, [DATA]: 120, [STATIC]: 120 };

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL)
      .then((cache) => cache.add(new Request(OFFLINE_URL, { cache: 'reload' })))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) {
        if (key.startsWith('meridian-') && !key.endsWith(`-${VERSION}`)) await caches.delete(key);
      }
      await self.clients.claim();
    })()
  );
});

/* Storage can be full, blocked or cleared at any moment: neither helper ever throws. */

async function saved(name, request, options) {
  try {
    return await (await caches.open(name)).match(request, { ignoreVary: true, ...options });
  } catch {
    return undefined;
  }
}

async function save(name, request, response) {
  try {
    const cache = await caches.open(name);
    await cache.put(request, response);
    const keys = await cache.keys();
    for (const key of keys.slice(0, Math.max(0, keys.length - MAX_ENTRIES[name]))) await cache.delete(key);
  } catch {
    /* this copy just is not kept */
  }
}

/** Resolves once `response` has been stored, when it is a complete page or reply of our own. */
const keep = (event, name, network) =>
  event.waitUntil(
    network.then(
      (response) => (response.ok && !response.redirected ? save(name, event.request, response.clone()) : undefined),
      () => {}
    )
  );

/** Save a page the reader is on, unless a recent copy exists. */
async function keepPage(raw) {
  const url = new URL(raw, self.location.origin);
  if (url.origin !== self.location.origin) return;
  const request = new Request(url.origin + url.pathname + url.search);
  const copy = await saved(PAGES, request, { ignoreSearch: true });
  if (copy && Date.now() - Date.parse(copy.headers.get('date')) < PAGE_FRESH_MS) return;
  const response = await fetch(request);
  if (response.ok && !response.redirected) await save(PAGES, request, response);
}

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'meridian:page') event.waitUntil(keepPage(event.data.url).catch(() => {}));
});

async function networkFirst(event, name, slowMs) {
  const network = fetch(event.request);
  keep(event, name, network); // registered first, so it clones the body before anyone reads it
  const isPage = event.request.mode === 'navigate';
  const copy = (await saved(name, event.request)) || (isPage && (await saved(name, event.request, { ignoreSearch: true })));
  if (!copy) return network;
  const answered = network.then(
    (response) => (response.status >= 500 ? copy : response),
    () => copy
  );
  if (!slowMs) return answered;
  return Promise.race([answered, new Promise((resolve) => setTimeout(() => resolve(copy), slowMs))]);
}

async function cacheFirst(event, name) {
  const hit = await saved(name, event.request);
  if (hit) return hit;
  const network = fetch(event.request);
  keep(event, name, network);
  return network;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  const path = url.pathname;

  if (path.startsWith('/_next/static/')) {
    event.respondWith(cacheFirst(event, STATIC));
  } else if (request.mode === 'navigate') {
    event.respondWith(
      networkFirst(event, PAGES, SLOW_PAGE_MS).catch(async () => (await saved(SHELL, OFFLINE_URL)) || Response.error())
    );
  } else if (path === '/api/news' || path === '/api/intel' || (path.startsWith('/api/intel/') && path !== '/api/intel/metrics')) {
    // An AI analysis takes as long as it takes: only a failure falls back to the saved one.
    const writesAnalysis = path.startsWith('/api/intel/') && !url.searchParams.has('fast');
    event.respondWith(networkFirst(event, DATA, writesAnalysis ? 0 : SLOW_DATA_MS));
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
