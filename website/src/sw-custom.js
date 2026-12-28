const HTML_CACHE = 'na-runtime-html-v1';
const IMMUTABLE_CACHE = 'na-runtime-immutable-v1';
const IMAGE_CACHE = 'na-runtime-images-v1';
const PRECACHE_PREFIX = 'workbox-precache-';
const MAX_HTML_ENTRIES = 60;
const MAX_IMMUTABLE_ENTRIES = 250;
const MAX_IMAGE_ENTRIES = 150;
// 3500ms serves cached HTML quickly on stalled connections; 10000ms aborts hung background refreshes.
const NETWORK_TIMEOUT_MS = 3500;
const NETWORK_BG_ABORT_MS = 10000;

function isCacheableResponse(response) {
  return Boolean(
    response &&
      response.ok &&
      response.status === 200 &&
      response.type !== 'opaque' &&
      response.type !== 'opaqueredirect'
  );
}

async function openCacheSafe(cacheName) {
  try {
    return await caches.open(cacheName);
  } catch {
    return null;
  }
}

async function matchCacheSafe(cache, request, options) {
  if (!cache) return undefined;
  try {
    return await cache.match(request, options);
  } catch {
    return undefined;
  }
}

async function matchAnyCacheSafe(request) {
  try {
    const exact = await caches.match(request);
    if (exact) return exact;
    const url = new URL(request.url);
    if (!url.search) {
      return await caches.match(request, { ignoreSearch: true });
    }
  } catch {
    return undefined;
  }
  return undefined;
}

async function trimCache(cacheName, maxEntries) {
  try {
    const cache = await caches.open(cacheName);
    const keys = await cache.keys();
    if (keys.length <= maxEntries) return;
    const excess = keys.length - maxEntries;
    await Promise.all(keys.slice(0, excess).map((key) => cache.delete(key)));
  } catch {
    // Ignore storage quota or deletion errors during background trim.
  }
}

function cachePutSafe(event, cache, request, response, cacheName, maxEntries) {
  if (!cache || !isCacheableResponse(response)) return;
  let clone;
  try {
    clone = response.clone();
  } catch {
    return;
  }
  const writeTask = cache
    .put(request, clone)
    .then(() => trimCache(cacheName, maxEntries))
    .catch(() => {});
  event.waitUntil(writeTask);
}

function addPrecachedUrl(urls, rawUrl, scopeUrl) {
  if (!rawUrl) return;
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

function buildPrecachedUrlSet(scopeUrl) {
  const urls = new Set();
  const manifest = Array.isArray(self.__WB_MANIFEST) ? self.__WB_MANIFEST : [];
  for (const entry of manifest) {
    const rawUrl = entry && entry instanceof Object && 'url' in entry ? String(entry.url) : String(entry);
    addPrecachedUrl(urls, rawUrl, scopeUrl);
  }
  return urls;
}

// Hydrate precached URLs from workbox-precache-* because plugin-pwa keeps its manifest local.
async function loadPrecachedUrls(scopeUrl, precachedUrls) {
  const keys = await caches.keys();
  const precacheNames = keys.filter((key) => key.startsWith(PRECACHE_PREFIX));
  await Promise.all(
    precacheNames.map(async (name) => {
      const cache = await caches.open(name);
      const requests = await cache.keys();
      for (const req of requests) {
        addPrecachedUrl(precachedUrls, req.url, scopeUrl);
      }
    })
  );
}

async function matchPrecache(request, precachedUrls, scopeUrl) {
  try {
    const keys = await caches.keys();
    const precacheNames = keys.filter((key) => key.startsWith(PRECACHE_PREFIX));
    if (precacheNames.length === 0) return undefined;

    const url = new URL(request.url);
    const hasSearch = Boolean(url.search);

    for (const name of precacheNames) {
      const cache = await caches.open(name);
      const exact = await cache.match(request);
      if (exact) {
        addPrecachedUrl(precachedUrls, request.url, scopeUrl);
        return exact;
      }
      if (!hasSearch) {
        const revisioned = await cache.match(request, { ignoreSearch: true });
        if (revisioned) {
          addPrecachedUrl(precachedUrls, request.url, scopeUrl);
          return revisioned;
        }
        if (request.mode === 'navigate') {
          const dirPath = url.pathname.endsWith('/') ? url.pathname : `${url.pathname}/`;
          const indexUrl = `${url.origin}${dirPath}index.html`;
          const indexMatch = await cache.match(indexUrl, { ignoreSearch: true });
          if (indexMatch) {
            addPrecachedUrl(precachedUrls, indexUrl, scopeUrl);
            return indexMatch;
          }
        }
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

async function networkFirst(event, request, cacheName, maxEntries, precachedUrls, scopeUrl) {
  const precached = await matchPrecache(request, precachedUrls, scopeUrl);
  if (precached) return precached;

  const cache = await openCacheSafe(cacheName);
  const cached = await matchCacheSafe(cache, request);

  if (!cached) {
    try {
      const response = await fetch(request);
      cachePutSafe(event, cache, request, response, cacheName, maxEntries);
      return response;
    } catch {
      const fallback = await matchAnyCacheSafe(request);
      if (fallback) return fallback;
      return Response.error();
    }
  }

  const controller = globalThis.AbortController !== undefined ? new AbortController() : null;
  let bgAbortId = null;
  if (controller) {
    bgAbortId = setTimeout(() => controller.abort(), NETWORK_BG_ABORT_MS);
  }

  const networkPromise = fetch(request, controller ? { signal: controller.signal } : undefined)
    .then((response) => {
      if (bgAbortId !== null) clearTimeout(bgAbortId);
      cachePutSafe(event, cache, request, response, cacheName, maxEntries);
      return response;
    })
    .catch(() => {
      if (bgAbortId !== null) clearTimeout(bgAbortId);
      return null;
    });

  let timeoutId = null;
  const timeoutPromise = new Promise((resolve) => {
    timeoutId = setTimeout(() => resolve(null), NETWORK_TIMEOUT_MS);
  });

  let networkResponse;
  try {
    networkResponse = await Promise.race([networkPromise, timeoutPromise]);
  } finally {
    if (timeoutId !== null) clearTimeout(timeoutId);
  }

  if (networkResponse) {
    return networkResponse;
  }

  event.waitUntil(networkPromise.catch(() => {}));
  return cached;
}

async function cacheFirst(event, request, cacheName, maxEntries, precachedUrls, scopeUrl) {
  const precached = await matchPrecache(request, precachedUrls, scopeUrl);
  if (precached) return precached;

  const cache = await openCacheSafe(cacheName);
  const cached = await matchCacheSafe(cache, request);
  if (cached) return cached;

  try {
    const response = await fetch(request);
    cachePutSafe(event, cache, request, response, cacheName, maxEntries);
    return response;
  } catch {
    const fallback = await matchAnyCacheSafe(request);
    if (fallback) return fallback;
    return Response.error();
  }
}

async function staleWhileRevalidate(event, request, cacheName, maxEntries, precachedUrls, scopeUrl) {
  const precached = await matchPrecache(request, precachedUrls, scopeUrl);
  if (precached) return precached;

  const cache = await openCacheSafe(cacheName);
  const cached = await matchCacheSafe(cache, request);
  const networkPromise = fetch(request)
    .then((response) => {
      cachePutSafe(event, cache, request, response, cacheName, maxEntries);
      return response;
    })
    .catch(async () => cached || (await matchAnyCacheSafe(request)) || Response.error());

  if (cached) {
    event.waitUntil(networkPromise.catch(() => {}));
    return cached;
  }
  return networkPromise;
}

export default function swCustom(params) {
  const activeCaches = new Set([HTML_CACHE, IMMUTABLE_CACHE, IMAGE_CACHE]);
  const scopeUrl = new URL(self.registration.scope);
  const scopePath = scopeUrl.pathname.endsWith('/') ? scopeUrl.pathname : `${scopeUrl.pathname}/`;
  const precachedUrls = buildPrecachedUrlSet(scopeUrl.href);

  self.addEventListener('activate', (event) => {
    const cleanupTask = caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith('na-runtime-') && !activeCaches.has(key))
            .map((key) => caches.delete(key))
        )
      )
      .catch(() => {});
    const hydrateTask =
      params && params.offlineMode
        ? loadPrecachedUrls(scopeUrl.href, precachedUrls).catch(() => {})
        : Promise.resolve();
    event.waitUntil(Promise.all([cleanupTask, hydrateTask]));
  });

  if (!params || !params.offlineMode) return;

  loadPrecachedUrls(scopeUrl.href, precachedUrls).catch(() => {});

  self.addEventListener('fetch', (event) => {
    const { request } = event;
    if (request.method !== 'GET') return;

    const url = new URL(request.url);
    if (url.origin !== self.location.origin) return;
    if (url.pathname === `${scopePath}sw.js` || url.pathname === `${scopePath}manifest.json`) return;

    // Defer precached URLs without query strings to plugin-pwa's fetch listener to avoid double event.respondWith().
    if (!url.search) {
      const normalized = new URL(url.href);
      normalized.hash = '';
      if (precachedUrls.has(normalized.href)) return;
    }

    if (request.mode === 'navigate') {
      event.respondWith(
        networkFirst(event, request, HTML_CACHE, MAX_HTML_ENTRIES, precachedUrls, scopeUrl.href)
      );
      return;
    }

    if (
      url.pathname.startsWith(`${scopePath}assets/js/`) ||
      url.pathname.startsWith(`${scopePath}assets/css/`) ||
      url.pathname.startsWith(`${scopePath}fonts/`)
    ) {
      event.respondWith(
        cacheFirst(event, request, IMMUTABLE_CACHE, MAX_IMMUTABLE_ENTRIES, precachedUrls, scopeUrl.href)
      );
      return;
    }

    if (url.pathname.startsWith(`${scopePath}img/`)) {
      event.respondWith(
        staleWhileRevalidate(event, request, IMAGE_CACHE, MAX_IMAGE_ENTRIES, precachedUrls, scopeUrl.href)
      );
    }
  });
}
