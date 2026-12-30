const CACHE = 'passion-edu-v68';
self.addEventListener('install', (e) => {
  self.skipWaiting();
});
self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  const url = e.request.url || '';
  const isFresh = e.request.mode === 'navigate' || url.includes('/api/') || url.includes('.html') || url.includes('.json');
  e.respondWith(
    fetch(e.request, isFresh ? { cache: 'no-store' } : undefined)
      .then((res) => res)
      .catch(() => caches.match(e.request))
  );
});
