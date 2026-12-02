// Service worker: tiene in cache solo l'interfaccia dell'app.
// Le chiamate all'API di Transitous e le mappe non vengono mai messe in cache.
const VERSION = 'move-italia-v17';
const SHELL = [
  './',
  'index.html',
  'css/style.css',
  'js/app.js',
  'js/api.js',
  'js/ui.js',
  'js/util.js',
  'js/map.js',
  'js/i18n.js',
  'js/lang-en.js',
  'js/scioperi.js',
  'js/vehicles.js',
  'js/config.js',
  'js/basemap.js',
  'js/icons.js',
  'proxy/gtfsrt.js',
  'manifest.webmanifest',
  'icons/icon.svg',
  'icons/icon-192.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  // Rete prima, cache come riserva (così gli aggiornamenti arrivano subito).
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok && !url.pathname.endsWith('scioperi.json')) {
          const copy = res.clone();
          caches.open(VERSION).then((c) => c.put(e.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(e.request).then((r) => r || caches.match('index.html'))),
  );
});
