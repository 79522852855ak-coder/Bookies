// Сервис-воркер: приложение работает без интернета + приём файлов через «Поделиться»
const VERSION = 'v1.0.0';
const SHELL = [
  './', 'index.html', 'style.css', 'manifest.webmanifest',
  'app.js', 'db.js', 'zip.js', 'parsers.js', 'reader.js', 'pdfreader.js',
  'icon-192.png', 'icon-512.png',
  'pdf.min.mjs', 'pdf.worker.min.mjs',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open('shell-' + VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith('shell-') && k !== 'shell-' + VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method === 'POST' && url.pathname.endsWith('/share-target')) {
    e.respondWith((async () => {
      try {
        const form = await e.request.formData();
        const cache = await caches.open('share-inbox');
        let i = 0;
        for (const f of form.getAll('books')) {
          if (!(f instanceof File)) continue;
          await cache.put(new Request(`./__shared/${Date.now()}-${i++}`), new Response(f, { headers: { 'x-name': encodeURIComponent(f.name) } }));
        }
      } catch {}
      return Response.redirect('./?shared=1', 303);
    })());
    return;
  }
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  // Сначала сеть для страниц (чтобы обновления приходили), иначе кеш
  if (e.request.mode === 'navigate') {
    e.respondWith(fetch(e.request).then((r) => { const cp = r.clone(); caches.open('shell-' + VERSION).then((c) => c.put('index.html', cp)); return r; }).catch(() => caches.match('index.html')));
    return;
  }
  // Кеш сразу, а в фоне подтягиваем свежую версию (обновление применится при следующем запуске)
  e.respondWith(caches.match(e.request, { ignoreSearch: true }).then((hit) => {
    const net = fetch(e.request).then((r) => {
      if (r.ok) { const cp = r.clone(); caches.open('shell-' + VERSION).then((c) => c.put(e.request, cp)); }
      return r;
    });
    if (hit) { if (!/\.(mjs|wasm|pfb|ttf)$/.test(url.pathname)) net.catch(() => {}); return hit; }
    return net;
  }));
});
