// JC's Calendar service worker: lets the app open without a connection.
// After changing any file, bump the number below (v1 to v2) so phones pick up the new version.
const CACHE = 'jm-cal-v21';
const FILES = ['./', './index.html', './style.css', './app.js', './config.js', './manifest.json', './icon-192.png', './icon-512.png'];
const EXTRA_HOSTS = ['www.gstatic.com', 'fonts.googleapis.com', 'fonts.gstatic.com'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Try the internet first so updates show straight away; fall back to the saved copy when offline.
// Firebase sign-in and data calls are left alone (Firebase handles those itself).
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin && !EXTRA_HOSTS.includes(url.hostname)) return;
  // Our own files: always ask GitHub whether they've changed (skips the 10-minute browser cache),
  // so an update shows the next time the app is opened. Fonts and Firebase files use the normal cache.
  const fresh = url.origin === self.location.origin
    ? fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' })
    : fetch(req);
  e.respondWith(
    fresh
      .then((res) => {
        if (res && (res.ok || res.type === 'opaque')) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req).then((r) => r || (req.mode === 'navigate' ? caches.match('./index.html') : undefined)))
  );
});

// Notifications: messages arrive from the GitHub sender (notify/send.js) through Firebase Cloud Messaging.
self.addEventListener('push', (e) => {
  let p = {};
  try { p = e.data ? e.data.json() : {}; } catch (x) { p = { data: { title: 'Calendar', body: e.data ? e.data.text() : '' } }; }
  const d = p.data || (p.notification ? { title: p.notification.title, body: p.notification.body } : p);
  const title = d.title || 'Mary & John’s Calendar';
  e.waitUntil(self.registration.showNotification(title, {
    body: d.body || '',
    icon: './icon-192.png',
    badge: './icon-192.png',
    tag: d.tag || undefined,
    data: { e: d.e || '' }
  }));
});

// Tapping a notification opens the calendar at the entry it was about.
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const id = (e.notification.data && e.notification.data.e) || '';
  const url = self.registration.scope + (id ? '?e=' + encodeURIComponent(id) : '');
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const c of list) {
        if (c.url.startsWith(self.registration.scope) && 'focus' in c) {
          if (id && 'navigate' in c) return c.navigate(url).then((w) => (w || c).focus());
          return c.focus();
        }
      }
      return self.clients.openWindow(url);
    })
  );
});
