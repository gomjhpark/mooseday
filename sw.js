// 이전 안내만 남긴 버전: 예전 캐시를 지우고 안내 화면을 보여 준다.
const CACHE = 'work-calendar-moved-1';
const FILES = ['./', 'index.html', 'manifest.webmanifest', 'icons/cute/moose-main-480.jpg', 'icons/moose-main-180.png', 'icons/moose-main-192.png', 'icons/favicon-32.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(fetch(e.request).catch(() => caches.match(e.request, { ignoreSearch: true }).then(r => r || caches.match('index.html'))));
});
