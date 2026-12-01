// Liquidate service worker: keeps the game playable without internet (against the computer), and shows push
// notifications ("your turn") from api.php. vite.config.ts fills in the file list and version at build time and
// writes it to dist/sw.js. The server (api.php) is never cached.
const VERSION = '__VERSION__';
const FILES = __FILES__;
const CACHE = `liquidate-${VERSION}`;
const PAGE_TIMEOUT = 4000; // ms to wait for a fresh page before using the cached one

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches
      .open(CACHE)
      .then((c) => c.addAll(FILES))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('liquidate-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin || url.pathname.endsWith('.php')) return;
  if (req.mode === 'navigate') {
    // The page: fresh when online (so updates arrive), the cached copy when not.
    const cached = () => caches.match(req, { ignoreSearch: true }).then((hit) => hit || caches.match('./'));
    const fresh = fetch(req).then((res) => {
      if (res.ok && url.pathname.endsWith('/')) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(req, copy));
      }
      return res;
    });
    const timeout = new Promise((resolve) => setTimeout(resolve, PAGE_TIMEOUT));
    e.respondWith(
      Promise.race([fresh, timeout])
        .then((res) => res || cached().then((hit) => hit || fresh))
        .catch(() => cached()),
    );
    return;
  }
  // Scripts, styles, fonts and images have content hashes in their names: cache first. The investors' portraits
  // (.webp) aren't in FILES (too many to fetch up front): each is kept the first time it's shown.
  e.respondWith(
    caches.match(req).then(
      (hit) =>
        hit ||
        fetch(req).then((res) => {
          if (res.ok && url.pathname.endsWith('.webp')) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(req, copy));
          }
          return res;
        }),
    ),
  );
});

// A push from api.php: { title, body, tag, url }. A newer push about the same game replaces the older one (tag).
// While the game is open in a focused window, the page shows it itself (a toast, src/ui/app.ts), so no notification.
// Except in Safari (and every browser on an iPhone): it counts a push without a notification as a "silent push" and
// drops the subscription after three of them, so there the notification is always shown, next to the toast.
const silentPushRevoked = /AppleWebKit/.test(self.navigator.userAgent) && !/Chrome\//.test(self.navigator.userAgent);

self.addEventListener('push', (e) => {
  let msg = {};
  try {
    msg = e.data ? e.data.json() : {};
  } catch {
    msg = { body: e.data ? e.data.text() : '' };
  }
  const url = new URL(msg.url || './', self.registration.scope).href;
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windows) => {
      const open = windows.filter((w) => w.visibilityState === 'visible' && w.focused);
      if (open.length > 0) {
        for (const w of open) w.postMessage({ t: 'push', title: msg.title, body: msg.body, url });
        if (!silentPushRevoked) return undefined;
      }
      return self.registration.showNotification(msg.title || 'Liquidate', {
        body: msg.body || '',
        tag: msg.tag || 'liquidate',
        renotify: true,
        icon: 'icon-192.png',
        badge: 'badge.png',
        data: { url },
      });
    }),
  );
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || self.registration.scope;
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windows) => {
      for (const w of windows) {
        if (new URL(w.url).origin === new URL(url).origin && 'focus' in w) {
          w.postMessage({ t: 'open', url });
          return w.focus();
        }
      }
      return self.clients.openWindow(url);
    }),
  );
});
