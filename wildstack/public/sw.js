// Wildstack service worker: makes the game installable and shows a friendly page when offline.
// The game itself needs a live connection, so pages are always fetched fresh from the network
// ("network first"); the cached copies are only used when there's no connection.
const CACHE = 'wildstack-v2';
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
