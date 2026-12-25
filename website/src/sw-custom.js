const HTML_CACHE = 'na-runtime-html-v1';
const ASSET_CACHE = 'na-runtime-assets-v1';
const MAX_HTML_ENTRIES = 60;
const MAX_ASSET_ENTRIES = 120;

async function trimCache(cacheName, maxEntries) {
  const cache = await caches.open(cacheName);
  const keys = await cache.keys();
  if (keys.length <= maxEntries) return;
  const excess = keys.length - maxEntries;
  await Promise.all(keys.slice(0, excess).map((key) => cache.delete(key)));
}

async function networkFirst(event, request, cacheName, maxEntries) {
  const cache = await caches.open(cacheName);
  try {
    const response = await fetch(request);
    if (response.ok) {
      await cache.put(request, response.clone());
      event.waitUntil(trimCache(cacheName, maxEntries));
    }
    return response;
  } catch {
    const cached = (await cache.match(request)) || (await caches.match(request));
    if (cached) return cached;
    return Response.error();
  }
}

async function staleWhileRevalidate(event, request, cacheName, maxEntries) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);
  const networkPromise = fetch(request)
    .then((response) => {
      if (response.ok) {
        const writeTask = cache.put(request, response.clone()).then(() => trimCache(cacheName, maxEntries));
        event.waitUntil(writeTask);
      }
      return response;
    })
    .catch(() => cached || Response.error());

  if (cached) {
    event.waitUntil(networkPromise);
    return cached;
  }
  return networkPromise;
}

function buildPrecachedUrlSet(scopeUrl) {
  const urls = new Set();
  const manifest = Array.isArray(self.__WB_MANIFEST) ? self.__WB_MANIFEST : [];
  for (const entry of manifest) {
    const rawUrl = entry && entry instanceof Object && 'url' in entry ? String(entry.url) : String(entry);
    if (!rawUrl) continue;
    const resolved = new URL(rawUrl, scopeUrl);
    resolved.search = '';
    resolved.hash = '';
    urls.add(resolved.href);
    if (resolved.pathname.endsWith('/index.html')) {
      const dirWithSlash = new URL(resolved.href);
      dirWithSlash.pathname = dirWithSlash.pathname.slice(0, -'index.html'.length);
      urls.add(dirWithSlash.href);
      if (dirWithSlash.pathname.length > 1 && dirWithSlash.pathname.endsWith('/')) {
        const dirNoSlash = new URL(dirWithSlash.href);
        dirNoSlash.pathname = dirNoSlash.pathname.slice(0, -1);
        urls.add(dirNoSlash.href);
      }
    }
  }
  return urls;
}

export default function swCustom(params) {
  const activeCaches = new Set([HTML_CACHE, ASSET_CACHE]);
  const scopeUrl = new URL(self.registration.scope);
  const scopePath = scopeUrl.pathname.endsWith('/') ? scopeUrl.pathname : `${scopeUrl.pathname}/`;
  const precachedUrls = buildPrecachedUrlSet(scopeUrl.href);

  self.addEventListener('activate', (event) => {
    event.waitUntil(
      caches.keys().then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith('na-runtime-') && !activeCaches.has(key))
            .map((key) => caches.delete(key))
        )
      )
    );
  });

  if (!params || !params.offlineMode) return;

  self.addEventListener('fetch', (event) => {
    const { request } = event;
    if (request.method !== 'GET') return;

    const url = new URL(request.url);
    if (url.origin !== self.location.origin) return;
    if (url.pathname === `${scopePath}sw.js` || url.pathname === `${scopePath}manifest.json`) return;

    // Defer precached URLs to plugin-pwa's fetch listener to avoid double event.respondWith().
    const normalized = new URL(url.href);
    normalized.search = '';
    normalized.hash = '';
    if (precachedUrls.has(normalized.href)) return;

    if (request.mode === 'navigate') {
      event.respondWith(networkFirst(event, request, HTML_CACHE, MAX_HTML_ENTRIES));
      return;
    }

    if (
      url.pathname.startsWith(`${scopePath}assets/js/`) ||
      url.pathname.startsWith(`${scopePath}assets/css/`) ||
      url.pathname.startsWith(`${scopePath}fonts/`) ||
      url.pathname.startsWith(`${scopePath}img/`)
    ) {
      event.respondWith(staleWhileRevalidate(event, request, ASSET_CACHE, MAX_ASSET_ENTRIES));
    }
  });
}
