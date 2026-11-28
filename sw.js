// Polygon service worker: makes the game installable and playable offline.
//
// Strategy, by request type:
//  - The game page (polygon.html): network-first, falling back to the cached
//    copy when offline or slow. Cache-first would leave players on a stale
//    build after every update, so the cache here is only a safety net.
//  - CDN files (three.js, fonts): cache-first. They're version-pinned, so a
//    cached copy never goes stale.
//  - Icons and the manifest: stale-while-revalidate.
//  - Audio (.mp3): cache-first, served with Range support. Browsers request
//    media in byte ranges, which the Cache API can't answer or store.
//
// Service workers only run over https:// or http://localhost, not from a
// file:// URL, and sw.js must sit in the same folder as polygon.html.
//
// The CDN list is read from polygon.html itself at install time, so adding
// or bumping a library there just works.
// Bump CACHE to force every player to rebuild their cache. Do this whenever
// you replace an mp3 or icon, since those are cached until then.

const CACHE = 'polygon-v2';
const PAGE = './polygon.html';
const EXTRAS = [
  './manifest.webmanifest',
  './icon-192.png',
  './icon-512.png',
  './icon-maskable-512.png',
  './icon-180.png',
  './sfx-death.mp3',
  './music-main.mp3',
];
// Only used if scanning polygon.html for CDN files finds none (say, its markup changes).
const FALLBACK_LIBS = [
  'https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js',
  'https://cdn.jsdelivr.net/npm/three@0.128.0/examples/js/shaders/CopyShader.js',
  'https://cdn.jsdelivr.net/npm/three@0.128.0/examples/js/shaders/LuminosityHighPassShader.js',
  'https://cdn.jsdelivr.net/npm/three@0.128.0/examples/js/postprocessing/Pass.js',
  'https://cdn.jsdelivr.net/npm/three@0.128.0/examples/js/postprocessing/EffectComposer.js',
  'https://cdn.jsdelivr.net/npm/three@0.128.0/examples/js/postprocessing/RenderPass.js',
  'https://cdn.jsdelivr.net/npm/three@0.128.0/examples/js/postprocessing/ShaderPass.js',
  'https://cdn.jsdelivr.net/npm/three@0.128.0/examples/js/shaders/FXAAShader.js',
  'https://cdn.jsdelivr.net/npm/three@0.128.0/examples/js/postprocessing/UnrealBloomPass.js',
  'https://cdn.jsdelivr.net/npm/three@0.128.0/examples/js/utils/BufferGeometryUtils.js',
];
const CDN_HOSTS = ['cdnjs.cloudflare.com', 'cdn.jsdelivr.net', 'fonts.googleapis.com', 'fonts.gstatic.com'];
const NAV_TIMEOUT_MS = 4000; // slow connection? play the cached copy instead of waiting

// CORS fetches keep cached responses readable. A plain cross-origin <script>
// fetch comes back opaque, which counts for far more storage quota.
const corsRequest = (url) => new Request(url, { mode: 'cors', credentials: 'omit' });

// ---------------------------------------------------------------- install

self.addEventListener('install', (event) => {
  event.waitUntil(precache().then(() => self.skipWaiting()));
});

async function precache() {
  const cache = await caches.open(CACHE);

  // The page is the source of truth for which CDN files the game needs.
  const pageRes = await fetch(PAGE, { cache: 'reload' });
  if (!pageRes.ok) throw new Error('polygon.html not found next to sw.js');
  const html = await pageRes.clone().text();
  await cache.put(PAGE, pageRes);

  const libs = new Set();
  for (const m of html.matchAll(/<script[^>]+src=["'](https?:\/\/[^"']+)["']/g)) libs.add(m[1]);
  for (const m of html.matchAll(/<link[^>]+href=["'](https?:\/\/[^"']+)["']/g)) libs.add(m[1]);
  if (!libs.size) FALLBACK_LIBS.forEach((u) => libs.add(u));

  // Required: without these the game can't start offline, so a failure here
  // fails the install and the browser retries on the next visit.
  await Promise.all([...libs].map((u) => cache.add(corsRequest(u))));

  // Best effort: the game still plays without these.
  const fontCss = [...html.matchAll(/@import\s+url\(\s*['"]?(https?:\/\/[^'")\s]+)['"]?\s*\)/g)].map((m) => m[1]);
  await Promise.allSettled([
    ...EXTRAS.map((u) => cache.add(u)),
    ...fontCss.map((u) => cacheFontsFrom(cache, u)),
  ]);
}

// Caches a Google Fonts stylesheet plus its Latin font files, the only
// subset this game's text uses. Anything else a browser asks for later gets
// cached at runtime anyway.
async function cacheFontsFrom(cache, cssUrl) {
  const res = await fetch(corsRequest(cssUrl));
  if (!res.ok) return;
  const css = await res.clone().text();
  await cache.put(cssUrl, res);
  const files = [...css.matchAll(/\/\*\s*latin\s*\*\/\s*@font-face\s*\{[^}]*?url\(\s*['"]?([^'")\s]+)['"]?\s*\)/g)].map((m) => m[1]);
  await Promise.allSettled([...new Set(files)].map((u) => cache.add(corsRequest(u))));
}

// --------------------------------------------------------------- activate

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith('polygon-') && key !== CACHE) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

// ------------------------------------------------------------------ fetch

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (url.origin === location.origin) {
    if (/\.mp3$/.test(url.pathname)) {
      event.respondWith(audioCacheFirst(req));
      return;
    }
    if (req.mode === 'navigate') {
      if (isGamePage(url)) event.respondWith(networkFirstPage(event));
      return;
    }
    event.respondWith(staleWhileRevalidate(event));
  } else if (CDN_HOSTS.includes(url.hostname)) {
    event.respondWith(cacheFirst(req));
  }
});

function isGamePage(url) {
  const scopePath = new URL(self.registration.scope).pathname;
  return url.pathname === scopePath || /\/polygon(\.html)?$/.test(url.pathname);
}

async function networkFirstPage(event) {
  const cache = await caches.open(CACHE);
  const net = fetch(event.request, { cache: 'no-cache' }).then((res) => {
    if (res.ok) cache.put(PAGE, res.clone()); // keep the offline copy current
    return res;
  });
  event.waitUntil(net.catch(() => {})); // let a slow request finish and refresh the cache
  try {
    return await Promise.race([
      net,
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), NAV_TIMEOUT_MS)),
    ]);
  } catch (err) {
    return (await cache.match(PAGE, { ignoreSearch: true })) || Response.error();
  }
}

async function cacheFirst(req) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(req.url, { ignoreVary: true });
  if (hit) return hit;
  const res = await fetch(corsRequest(req.url));
  if (res.ok) cache.put(req.url, res.clone());
  return res;
}

async function audioCacheFirst(req) {
  const cache = await caches.open(CACHE);
  let res = await cache.match(req.url, { ignoreVary: true });
  if (!res) {
    try {
      res = await fetch(req.url); // always the full file, never a range
    } catch (err) {
      return Response.error();
    }
    if (res.status === 200) cache.put(req.url, res.clone());
  }
  return serveRange(req, res);
}

async function serveRange(req, res) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get('range') || '');
  if (!m || res.status !== 200) return res;
  const buf = await res.arrayBuffer();
  const size = buf.byteLength;
  const start = m[1] === '' ? Math.max(size - Number(m[2]), 0) : Number(m[1]);
  const end = m[1] === '' || m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  if (start > end || start >= size) {
    return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
  }
  return new Response(buf.slice(start, end + 1), {
    status: 206,
    headers: {
      'Content-Type': res.headers.get('Content-Type') || 'audio/mpeg',
      'Content-Range': `bytes ${start}-${end}/${size}`,
      'Content-Length': String(end - start + 1),
    },
  });
}

async function staleWhileRevalidate(event) {
  const req = event.request;
  const cache = await caches.open(CACHE);
  const hit = await cache.match(req, { ignoreVary: true });
  const net = fetch(req)
    .then((res) => {
      if (res.status === 200 && res.type === 'basic') cache.put(req, res.clone());
      return res;
    })
    .catch(() => null);
  if (hit) {
    event.waitUntil(net);
    return hit;
  }
  return (await net) || Response.error();
}
