// Wildstack service worker: makes the game installable and shows a friendly page when offline.
// The game itself needs a live connection, so pages are always fetched fresh from the network
// ("network first"); the cached copies are only used when there's no connection.
const CACHE = 'wildstack-v3';
const SHELL = ['/offline.html', '/style.css', '/icons/icon-192-v2.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  if (req.url.includes('/api/') || req.url.includes('/ws')) return; // never cache live data
  if (req.mode === 'navigate') {
    e.respondWith(fetch(req).catch(() => caches.match('/offline.html')));
    return;
  }
  e.respondWith(fetch(req).catch(() => caches.match(req)));
});

// ---------- push notifications (invites, friend requests, your turn, friends' games) ----------
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { title: 'Wildstack', body: e.data ? e.data.text() : '' }; }
  e.waitUntil((async () => {
    // Don't buzz the phone about something the player is already looking at.
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (d.skipIfVisible !== false && wins.some((w) => w.visibilityState === 'visible')) return;
    await self.registration.showNotification(d.title || 'Wildstack', {
      body: d.body || '',
      icon: '/icons/icon-192-v2.png',
      badge: '/icons/icon-192-v2.png',
      tag: d.tag || undefined, // a newer notification with the same tag replaces the old one
      renotify: !!d.tag,
      data: { url: d.url || '/' },
    });
  })());
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || '/', self.location.origin).href;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    // Reuse an open game window if there is one; otherwise open a new one.
    for (const w of wins) {
      if (new URL(w.url).origin === self.location.origin && 'focus' in w) {
        await w.focus();
        if (new URL(w.url).href !== url) w.postMessage({ type: 'openUrl', url });
        return;
      }
    }
    await self.clients.openWindow(url);
  })());
});
