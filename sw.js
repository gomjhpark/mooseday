// 오프라인에서도 열리도록 캐시. 온라인이면 항상 최신 파일을 먼저 받아온다.
const CACHE = 'work-calendar-v9';
const FILES = [
  './', 'index.html', 'dinners.js', 'manifest.webmanifest',
  'icons/moose-main-180.png', 'icons/moose-main-192.png', 'icons/favicon-32.png',
  'icons/cute/moose-office-sprite.jpg', 'icons/cute/moose-home-sprite.jpg', 'icons/career/moose-home-sprite.jpg',
  'icons/cute/moose-office-injured-sprite.jpg', 'icons/cute/moose-office-injured-120.jpg', 'icons/cute/moose-office-injured-480.jpg',
  ...['new-year', 'lunar-new-year', 'independence-march', 'labor-day', 'childrens-day', 'buddha-birthday', 'election-day',
      'memorial-day', 'constitution-day', 'liberation-day', 'chuseok', 'foundation-day', 'hangul-day', 'christmas',
      'substitute-holiday'].map(n => `icons/holiday/moose-${n}.webp`),
  ...['cute', 'career', 'injured'].flatMap(k => ['.webp', '-480.jpg', '-120.jpg'].map(x => `icons/dinner/moose-${k}-dinner${x}`)),
  ...['main', 'office', 'home'].flatMap(n => [120, 480].flatMap(s =>
    [`icons/cute/moose-${n}-${s}.jpg`, `icons/career/moose-${n}-${s}.png`]))
];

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
  if (e.request.method !== 'GET') return;
  if (new URL(e.request.url).origin !== location.origin) return; // 날씨 등 바깥 주소는 캐시하지 않는다
  e.respondWith(
    fetch(e.request)
      .then(res => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then(c => c.put(e.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: true }).then(r => r || caches.match('index.html')))
  );
});
