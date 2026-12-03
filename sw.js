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

// ---- Update check (added): compares server files with the cached copy.
// If anything changed, the new files are cached and open pages get "update-ready",
// the page then shows "Доступна новая версия" with a button to reload.
let __updChecking = null;
async function __checkForUpdate(cacheName, files) {
  const fresh = [];
  for (const f of files) {
    const res = await fetch(f, { cache: 'no-cache' });
    if (!res.ok) throw new Error('fetch ' + f);
    fresh.push([f, res]);
  }
  const cache = await caches.open(cacheName);
  let changed = false;
  for (const [f, res] of fresh) {
    const old = await cache.match(f, { ignoreSearch: true });
    const a = new Uint8Array(await res.clone().arrayBuffer());
    const b = old ? new Uint8Array(await old.arrayBuffer()) : null;
    if (!b || a.length !== b.length || a.some((v, i) => v !== b[i])) { changed = true; break; }
  }
  if (!changed) return false;
  for (const [f, res] of fresh) await cache.put(f, res);
  return true;
}
self.addEventListener('message', e => {
  if (e.data !== 'check-update') return;
  if (!__updChecking) __updChecking = __checkForUpdate('shell-' + VERSION, SHELL).catch(() => false).finally(() => { __updChecking = null; });
  e.waitUntil(__updChecking.then(async changed => {
    if (!changed) return;
    const list = await self.clients.matchAll({ type: 'window' });
    list.forEach(c => c.postMessage('update-ready'));
  }));
});
