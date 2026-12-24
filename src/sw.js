// Zero-dependency offline app-shell Service Worker for the standalone mPlay3r Web/PWA build.
// Intentionally skips range requests, audio files, blob:/mplay3r: URLs, and cross-origin traffic.
//
// scripts/build-sw.mjs fills in the two constants below in www/sw.js. Unfilled (dev server), nothing is cached.
//
// Versions are never mixed: each one has its own cache, filled completely at install time and served first.
// A new worker therefore waits (no skipWaiting) until the tabs of the previous version are closed.

const VERSION = 'dev';
// Path relative to this file -> integrity hash, or '' when the file name already contains one.
const PRECACHE = {};

// The scope keeps two copies of mPlay3r published on the same origin apart.
const CACHE_PREFIX = `mplay3r-shell:${self.registration.scope}:`;
const CACHE_NAME = CACHE_PREFIX + VERSION;
const AUDIO_EXT_RE = /\.(?:mp3|flac|wav|ogg|oga|opus|m4a|aac|webm|weba)$/i;
const ASSETS = new Map(Object.entries(PRECACHE).map(([path, integrity]) => [new URL(path, self.location).href, integrity]));

self.addEventListener('install', event => {
  // 'reload' skips the HTTP cache; a file that does not match its hash fails the whole installation.
  const requests = [...ASSETS].map(([url, integrity]) => new Request(url, { cache: 'reload', integrity }));
  event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(requests)));
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches
      .keys()
      // Only mPlay3r's own caches: other sites may share the origin.
      .then(keys => keys.filter(key => key === 'mplay3r-shell-v1' || (key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)))
      .then(keys => Promise.all(keys.map(key => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

async function respond(request, key) {
  // Never caches.match(): it would also search the caches of other versions.
  const cached = ASSETS.has(key) && (await (await caches.open(CACHE_NAME)).match(key, { ignoreVary: true }));
  if (cached) {
    return cached;
  }
  return fetch(request).catch(
    () =>
      new Response('mPlay3r is offline and this file is not cached.', {
        status: 503,
        statusText: 'Offline',
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      }),
  );
}

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET' || request.headers.has('range')) {
    return;
  }

  const url = new URL(request.url);
  if (url.origin !== self.location.origin || !/^https?:$/.test(url.protocol)) {
    return;
  }

  if (AUDIO_EXT_RE.test(url.pathname)) {
    return;
  }

  url.hash = '';
  const navigation = request.mode === 'navigate';
  if (navigation) {
    // './?x' and './index.html' are the same page as './'.
    url.search = '';
    url.pathname = url.pathname.replace(/\/index\.html$/, '/');
  }

  // Anything else is left to the browser.
  if (navigation || ASSETS.has(url.href)) {
    event.respondWith(respond(request, url.href));
  }
});
