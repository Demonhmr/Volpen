/* Волпень — сервис-воркер: работа без интернета.
   При изменении файлов приложения увеличьте VERSION (и ?v= у styles.css, game.js, share.js, app.js в index.html) —
   старый кэш удалится сам. Хостинг отдаёт .js/.css с кэшем на 7 дней, поэтому файлы берём мимо HTTP-кэша. */
var VERSION = 'mp-v23';
var SHELL = [
  './', 'index.html', 'styles.css', 'app.js', 'game.js', 'share.js', 'metrika.js', 'data/predictions.json', 'manifest.webmanifest',
  'assets/card-air.jpg', 'assets/card-earth.jpg', 'assets/card-fire.jpg', 'assets/card-water.jpg', 'assets/card-love.jpg',
  'assets/bg-ornament.webp', 'assets/ornament-blur.jpg', 'assets/paper.webp', 'assets/emblem-hd.webp',
  'assets/btn-share.webp', 'assets/btn-gear.webp', 'assets/btn-love.webp', 'assets/btn-ok.webp', 'assets/love-banner.webp',
  'assets/favicon.png', 'assets/volpen-wordmark.png', 'assets/fonts.css',
  'assets/fonts/cormorant-garamond-normal-cyrillic.woff2', 'assets/fonts/cormorant-garamond-normal-latin.woff2',
  'assets/fonts/manrope-normal-cyrillic.woff2', 'assets/fonts/manrope-normal-latin.woff2',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png'
];

self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(VERSION).then(function (c) { return c.addAll(SHELL.map(function (u) { return new Request(u, { cache: 'reload' }); })); }).then(function () { return self.skipWaiting(); }));
});

self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k !== VERSION; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});

function networkFirst(req) {
  return fetch(req, { cache: 'no-cache' }).then(function (res) {
    if (res.ok) { var copy = res.clone(); caches.open(VERSION).then(function (c) { c.put(req, copy); }); }
    return res;
  }).catch(function () { return caches.match(req, { ignoreSearch: true }); });
}

function staleWhileRevalidate(req, cacheName) {
  return caches.open(cacheName).then(function (c) {
    return c.match(req, { ignoreSearch: cacheName === VERSION }).then(function (hit) {
      var fresh = fetch(req, cacheName === VERSION ? { cache: 'no-cache' } : undefined).then(function (res) {
        if (res.ok || res.type === 'opaque') c.put(req, res.clone());
        return res;
      }).catch(function () { return hit; });
      return hit || fresh;
    });
  });
}

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;
  var url = new URL(req.url);

  if (url.origin !== location.origin) return;

  // Страница: свежая из сети, без сети — из кэша
  if (req.mode === 'navigate') {
    e.respondWith(fetch(req).catch(function () { return caches.match('index.html'); })); return;
  }
  // Предсказания: всегда пробуем свежие, чтобы замена текстов доходила сразу
  if (url.pathname.endsWith('/data/predictions.json')) { e.respondWith(networkFirst(req)); return; }

  // Остальное (стили, скрипты, картинки): быстро из кэша, обновляем в фоне
  e.respondWith(staleWhileRevalidate(req, VERSION));
});
