const CACHE = 'passion-edu-v69';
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
const isStaticAsset = (url) => {
  const cleanUrl = url.split('?')[0].toLowerCase();
  if (cleanUrl.endsWith('/sw.js')) return false;
  if (/\.(jpg|jpeg|png|webp|svg|gif|ico|woff2?|ttf|otf|css|js)$/.test(cleanUrl)) return true;
  return (
    url.includes('fonts.googleapis.com') ||
    url.includes('fonts.gstatic.com') ||
    url.includes('cdn.tailwindcss.com') ||
    url.includes('unpkg.com') ||
    url.includes('cdnjs.cloudflare.com') ||
    url.includes('cdn.jsdelivr.net')
  );
};
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  const url = e.request.url || '';
  if (!url.startsWith('http')) return;
  const isFresh =
    e.request.mode === 'navigate' ||
    url.includes('/api/') ||
    url.includes('.html') ||
    url.includes('.json');
  if (isFresh) {
    e.respondWith(
      fetch(e.request, { cache: 'no-store' })
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((cache) => cache.put(e.request, copy));
          }
          return res;
        })
        .catch(() => caches.match(e.request))
    );
    return;
  }
  if (isStaticAsset(url)) {
    e.respondWith(
      caches.match(e.request).then((cached) => {
        const fetchPromise = fetch(e.request)
          .then((res) => {
            if (res && (res.ok || res.type === 'opaque')) {
              const copy = res.clone();
              caches.open(CACHE).then((cache) => cache.put(e.request, copy));
            }
            return res;
          })
          .catch(() => cached);
        return cached || fetchPromise;
      })
    );
    return;
  }
  e.respondWith(
    fetch(e.request)
      .then((res) => res)
      .catch(() => caches.match(e.request))
  );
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
