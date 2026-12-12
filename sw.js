// Service Worker: macht die App offline startfähig.
// Strategie "Netz zuerst": Ist das Netz da, kommt immer die neueste Fassung von GitHub Pages
// (Updates brauchen also keine Versionsnummer). Ohne Netz oder bei sehr langsamer Verbindung
// wird die zuletzt gespeicherte Fassung verwendet. Zugriffe auf Dropbox werden nie zwischengespeichert.

const CACHE = 'aufgaben-app';
const SHELL = [
  './',
  './index.html',
  './manifest.webmanifest',
  './config.js',
  './css/app.css',
  './js/app.js',
  './js/store.js',
  './js/merge.js',
  './js/sync.js',
  './js/dropbox.js',
  './js/errors.js',
  './js/dates.js',
  './js/icons.js',
  './js/attachments.js',
  './js/search.js',
  './js/repeat.js',
  './js/msimport.js',
  './js/badge.js',
  './icons/icon-192.png',
  './icons/apple-touch-icon.png',
  './icons/favicon.svg',
];
const TIMEOUT_MS = 4000;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  if (new URL(req.url).origin !== self.location.origin) return;
  event.respondWith(networkFirst(req));
});

async function networkFirst(request) {
  const cache = await caches.open(CACHE);
  const isNavigation = request.mode === 'navigate';
  const key = isNavigation ? new Request('./index.html') : request;

  const network = (isNavigation ? fetch(request) : fetch(request, { cache: 'no-cache' }))
    .then((res) => {
      if (res.ok) cache.put(key, res.clone());
      return res;
    });

  try {
    return await Promise.race([network, timeout(TIMEOUT_MS)]);
  } catch {
    const cached = await cache.match(key, { ignoreSearch: true });
    if (cached) return cached;
    return network;
  }
}

function timeout(ms) {
  return new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms));
}
