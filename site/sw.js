// Neon Pulse service worker: the game shell works without a network.
// Stale-while-revalidate for the shell; the API and live rooms always go to the network.
const CACHE = 'neon-pulse-1.0.0';
const ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './js/main.js',
  './js/game.js',
  './js/sound.js',
  './js/net.js',
  './js/i18n.js',
  './js/store.js',
  './vendor/qrcode.js',
  './fonts/orbitron.woff2',
  './fonts/owners-black.otf',
  './artnomad.webp',
  './sfx/tw-key.mp3',
  './sfx/tw-bell.mp3',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname === '/ws') return;

  event.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const key = req.mode === 'navigate' ? './' : req;
      const cached = await cache.match(key, { ignoreSearch: req.mode === 'navigate' });
      const network = fetch(req)
        .then((res) => {
          if (res && res.ok && req.mode !== 'navigate') cache.put(key, res.clone());
          else if (res && res.ok) cache.put('./', res.clone());
          return res;
        })
        .catch(() => cached);
      if (cached) {
        event.waitUntil(network);
        return cached;
      }
      return network;
    })
  );
});
