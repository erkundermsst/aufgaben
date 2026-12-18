// Service Worker: macht die App offline startfähig.
// Strategie "Netz zuerst": Ist das Netz da, kommt immer die neueste Fassung von GitHub Pages
// (Updates brauchen also keine Versionsnummer). Ohne Netz oder bei sehr langsamer Verbindung
// wird die zuletzt gespeicherte Fassung verwendet. Zugriffe auf Dropbox werden hier nie zwischengespeichert
// (Anhänge speichert die App selbst auf dem Gerät, siehe js/filecache.js).
//
// Offline-Start (Fehler vom 13.12.2026: im Flugmodus blieb die App weiß): Antwortet das Netz gar nicht,
// wartete früher jede Datei 4 Sekunden – nacheinander geladen ergab das rund 16 Sekunden weiße Seite.
// Jetzt: Meldet das Gerät „offline“, sofort aus dem Speicher. Sonst wartet nur die erste Anfrage kurz; ist
// das Netz dann nicht da, kommen alle weiteren Dateien eine Weile sofort aus dem Speicher.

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
  './js/filecache.js',
  './js/search.js',
  './js/repeat.js',
  './js/msimport.js',
  './js/badge.js',
  './js/links.js',
  './js/eingang.js',
  './icons/icon-192.png',
  './icons/apple-touch-icon.png',
  './icons/favicon.svg',
  './icons/favicon-32.png',
];
const NAV_TIMEOUT_MS = 2500; // Seite selbst: so lange aufs Netz warten
const TIMEOUT_MS = 4000; // übrige Dateien
const OFFLINE_HOLD_MS = 20000; // nach einem Netzausfall so lange gleich den Speicher nehmen

let offlineUntil = 0;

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
  const fromCache = () => cache.match(key, { ignoreSearch: true });

  // Gerät meldet „offline“ (z. B. Flugmodus) oder das Netz fiel gerade aus: gar nicht erst warten
  if (self.navigator.onLine === false || Date.now() < offlineUntil) {
    const cached = await fromCache();
    if (cached) return cached;
  }

  const network = (isNavigation ? fetch(request) : fetch(request, { cache: 'no-cache' }))
    .then((res) => {
      if (res.ok) cache.put(key, res.clone());
      offlineUntil = 0; // Netz ist wieder da
      return res;
    });

  try {
    return await Promise.race([network, timeout(isNavigation ? NAV_TIMEOUT_MS : TIMEOUT_MS)]);
  } catch {
    offlineUntil = Date.now() + OFFLINE_HOLD_MS;
    network.catch(() => {}); // läuft im Hintergrund weiter; kommt die Antwort noch, landet sie im Speicher
    const cached = await fromCache();
    if (cached) return cached;
    return network;
  }
}

function timeout(ms) {
  return new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms));
}
