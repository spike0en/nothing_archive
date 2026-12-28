const MAX_BODY_BYTES = 8192;
const MAX_OPEN_SHOWCASE_PRS = 15;
const SUBMIT_RATE_LIMIT = 3;
const LOOKUP_RATE_LIMIT = 30;
const RATE_WINDOW_SECONDS = 900;
const CATALOG_CACHE_SECONDS = 60;
const TURNSTILE_MAX_AGE_MS = 300_000;
const ALLOWED_PLATFORMS = new Set(['Android', 'iOS', 'Windows', 'Linux', 'macOS', 'Web']);
const PLACEHOLDER_RE = /^(n\/?a|tbd|todo|none|null|test|testing|demo|sample|placeholder|app name|developer|desc|description|string)$/i;
const FORGE_HOSTS = new Set(['github.com', 'gitlab.com', 'codeberg.org']);
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const SPAM_URL_RE = /(?:https?:\/\/|www\.)/i;
const REPEAT_CHAR_RE = /(.)\1{6,}/;
const PLAY_ID_RE = /^[a-zA-Z0-9._]{3,120}$/;

const TURNSTILE_ACTION = 'showcase-submit';
const FORBIDDEN_CATEGORIES = new Set(['ported apps']);
const TWO_COLUMN_SUBCATEGORIES = new Set(['icon packs']);

function hasSpamPattern(value) {
  const cleaned = sanitizeCell(value);
  return SPAM_URL_RE.test(cleaned) || REPEAT_CHAR_RE.test(cleaned);
}

function isAppStoreUrl(raw) {
  try {
    const host = new URL(raw).hostname.toLowerCase().replace(/^www\./, '');
    return host === 'apps.apple.com';
  } catch {
    return false;
  }
}

function cleanStoreTitle(raw) {
  return String(raw || '')
    .replace(/[™®]/g, '')
    .split(/\s+(?:[:|\-—–])\s+|:\s+/)[0]
    .trim();
}

function humanizeRepoSlug(repoSlug) {
  return String(repoSlug || '')
    .replace(/\.git$/i, '')
    .replace(/[-_]+/g, ' ')
    .trim()
    .replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
}

async function sha256Hex(input) {
  const data = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function putCache(cache, key, response, ctx) {
  let task;
  try {
    task = Promise.resolve(cache.put(key, response)).catch(() => {});
  } catch {
    return null;
  }
  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(task);
    return null;
  }
  return task;
}

async function checkRateLimit(request, bucketName, maxRequests, windowSeconds, ctx) {
  try {
    const cache = globalThis.caches?.default;
    if (!cache) return { allowed: true };
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const ipHash = await sha256Hex(ip);
    const windowId = Math.floor(Date.now() / (windowSeconds * 1000));
    const key = new Request(`https://rate-limit.internal/${bucketName}/${ipHash}/${windowId}`);
    const existing = await cache.match(key);
    const count = existing ? Number(await existing.text()) || 0 : 0;
    if (count >= maxRequests) {
      return { allowed: false, retryAfter: windowSeconds };
    }
    const putTask = putCache(
      cache,
      key,
      new Response(String(count + 1), {
        headers: { 'Cache-Control': `public, max-age=${windowSeconds}` },
      }),
      ctx,
    );
    if (putTask) await putTask;
    return { allowed: true };
  } catch {
    return { allowed: true };
  }
}

async function lookupMetadata(rawUrl) {
  const parsed = new URL(rawUrl);
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  const pathname = parsed.pathname.replace(/\/+$/, '');

  if (FORGE_HOSTS.has(host)) {
    const parts = pathname.split('/').filter(Boolean);
    if (parts.length < 2) {
      return { status: 400, body: { ok: false, error: 'Repository URL must include owner and repository name.' } };
    }
    return {
      status: 200,
      body: {
        ok: true,
        kind: 'forge',
        developer: sanitizeCell(parts[0]).slice(0, 80),
        name: sanitizeCell(humanizeRepoSlug(parts[1])).slice(0, 80),
      },
    };
  }

  if (host === 'play.google.com' && pathname.toLowerCase() === '/store/apps/details') {
    const appId = parsed.searchParams.get('id') || '';
    if (!PLAY_ID_RE.test(appId)) {
      return { status: 400, body: { ok: false, error: 'Invalid Google Play app ID.' } };
    }
    const storeUrl = `https://play.google.com/store/apps/details?id=${encodeURIComponent(appId)}&hl=en`;
    const res = await fetch(storeUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) {
      return { status: 502, body: { ok: false, error: 'Could not read Google Play listing.' } };
    }
    const html = await res.text();
    const ldRe = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
    let match;
    let name = '';
    let developer = '';
    while ((match = ldRe.exec(html)) !== null) {
      try {
        const parsedLd = JSON.parse(match[1]);
        if (parsedLd && parsedLd['@type'] === 'SoftwareApplication') {
          name = sanitizeCell(cleanStoreTitle(parsedLd.name || '')).slice(0, 80);
          developer = sanitizeCell(parsedLd.author?.name || '').slice(0, 80);
          break;
        }
      } catch {
        // Skip malformed JSON-LD script blocks.
      }
    }
    if (!name && !developer) {
      return { status: 404, body: { ok: false, error: 'No app metadata found for this Google Play link.' } };
    }
    return {
      status: 200,
      body: { ok: true, kind: 'playStore', platform: 'Android', name, developer },
    };
  }

  if (host === 'apps.apple.com') {
    const idMatch = pathname.match(/\/id(\d{4,15})/);
    if (!idMatch) {
      return { status: 400, body: { ok: false, error: 'Invalid App Store URL.' } };
    }
    const res = await fetch(`https://itunes.apple.com/lookup?id=${encodeURIComponent(idMatch[1])}`, {
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) {
      return { status: 502, body: { ok: false, error: 'Could not read App Store listing.' } };
    }
    const data = await res.json();
    const first = Array.isArray(data?.results) ? data.results[0] : null;
    if (!first) {
      return { status: 404, body: { ok: false, error: 'No app metadata found for this App Store link.' } };
    }
    return {
      status: 200,
      body: {
        ok: true,
        kind: 'appStore',
        platform: 'iOS',
        name: sanitizeCell(cleanStoreTitle(first.trackName || '')).slice(0, 80),
        developer: sanitizeCell(first.artistName || '').slice(0, 80),
      },
    };
  }

  return { status: 400, body: { ok: false, error: 'Lookup supports Google Play, App Store, and forge URLs only.' } };
}

function sanitizeCell(value) {
  return String(value || '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/[\u202A-\u202E\u2066-\u2069]/g, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\|/g, '/')
    .replace(/[<>{}[\]\\]/g, '')
    .trim();
}

function hasMeaningfulText(value, minAlnum) {
  const cleaned = sanitizeCell(value);
  if (!cleaned || PLACEHOLDER_RE.test(cleaned)) return false;
  const alnum = cleaned.match(/[a-z0-9]/gi) || [];
  return alnum.length >= minAlnum;
}

function isValidPublicHttpUrl(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed || trimmed.length > 400 || /[\u0000-\u001F\u007F\s]/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    if (!host.includes('.') || IPV4_RE.test(host) || host.startsWith('[')) return false;
    if (
      host === 'localhost' ||
      host === 'example.com' ||
      host.endsWith('.example.com') ||
      host.endsWith('.local') ||
      host.endsWith('.invalid')
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function normalizeName(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function normalizeUrl(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    const pathname = parsed.pathname.replace(/\/+$/, '').toLowerCase();

    if (host === 'play.google.com' && pathname === '/store/apps/details') {
      const appId = parsed.searchParams.get('id')?.toLowerCase() || '';
      return appId ? `${host}${pathname}?id=${appId}` : '';
    }
    if (host === 'apps.apple.com') {
      const idMatch = pathname.match(/\/id(\d+)/);
      return idMatch ? `${host}/app/id${idMatch[1]}` : `${host}${pathname}`;
    }
    if (FORGE_HOSTS.has(host)) {
      const parts = pathname.split('/').filter(Boolean);
      if (parts.length >= 2) {
        const repo = parts[1].replace(/\.git$/, '');
        return `${host}/${parts[0]}/${repo}`;
      }
    }
    return `${host}${pathname.replace(/\.git$/, '')}`;
  } catch {
    return '';
  }
}

function getAllowedOrigins(env) {
  const list = (env.ALLOWED_ORIGIN || 'https://nothingarchive.tech')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length > 0 ? list : ['https://nothingarchive.tech'];
}

function corsHeaders(env, origin) {
  const allowed = getAllowedOrigins(env);
  const allow = origin && allowed.includes(origin) ? origin : allowed[0];
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    Vary: 'Origin',
  };
}

function jsonResponse(body, status, headers) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...headers,
    },
  });
}

async function verifyTurnstile(secret, token, remoteIp, allowedHostnames) {
  const form = new URLSearchParams();
  form.set('secret', secret);
  form.set('response', token);
  if (remoteIp) form.set('remoteip', remoteIp);

  const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    body: form,
  });
  if (!res.ok) return false;
  const data = await res.json();
  if (data?.success !== true) return false;
  const hostname = String(data.hostname || '').toLowerCase();
  if (allowedHostnames.size > 0 && !allowedHostnames.has(hostname)) return false;
  if (data.action !== TURNSTILE_ACTION) return false;
  if (data.challenge_ts) {
    const challengeMs = Date.parse(data.challenge_ts);
    if (!Number.isNaN(challengeMs) && Date.now() - challengeMs > TURNSTILE_MAX_AGE_MS) {
      return false;
    }
  }
  return true;
}

async function fetchCatalogFile(repo, path, token, ctx) {
  const cache = globalThis.caches?.default;
  const cacheKey = cache
    ? new Request(`https://catalog-cache.internal/file/${encodeURIComponent(repo)}/${encodeURIComponent(path)}`)
    : null;
  if (cache && cacheKey) {
    try {
      const cached = await cache.match(cacheKey);
      if (cached && cached.ok) {
        return await cached.text();
      }
    } catch {
      // Fall through to GitHub fetch if edge cache lookup fails.
    }
  }
  const res = await fetch(`https://api.github.com/repos/${repo}/contents/${path}?ref=main`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github.raw+json',
      'User-Agent': 'nothing-archive-showcase-worker',
    },
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch ${path}: HTTP ${res.status}`);
  }
  const text = await res.text();
  if (cache && cacheKey) {
    const putTask = putCache(
      cache,
      cacheKey,
      new Response(text, {
        headers: {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Cache-Control': `public, max-age=${CATALOG_CACHE_SECONDS}`,
        },
      }),
      ctx,
    );
    if (putTask) await putTask;
  }
  return text;
}

async function fetchOpenShowcasePrs(repo, token, ctx) {
  const cache = globalThis.caches?.default;
  const cacheKey = cache
    ? new Request(`https://catalog-cache.internal/pulls/${encodeURIComponent(repo)}`)
    : null;
  if (cache && cacheKey) {
    try {
      const cached = await cache.match(cacheKey);
      if (cached && cached.ok) {
        const cachedPrs = await cached.json();
        if (Array.isArray(cachedPrs)) return cachedPrs;
      }
    } catch {
      // Fall through to GitHub fetch if edge cache lookup fails.
    }
  }
  const res = await fetch(`https://api.github.com/repos/${repo}/pulls?state=open&per_page=100`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'nothing-archive-showcase-worker',
    },
  });
  if (!res.ok) return [];
  const prs = await res.json();
  const filtered = Array.isArray(prs)
    ? prs
        .filter((pr) => typeof pr.head?.ref === 'string' && pr.head.ref.startsWith('showcase/add-'))
        .map((pr) => ({
          number: pr.number,
          title: typeof pr.title === 'string' ? pr.title : '',
          body: typeof pr.body === 'string' ? pr.body : '',
        }))
    : [];
  if (cache && cacheKey) {
    const putTask = putCache(
      cache,
      cacheKey,
      new Response(JSON.stringify(filtered), {
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': `public, max-age=${CATALOG_CACHE_SECONDS}`,
        },
      }),
      ctx,
    );
    if (putTask) await putTask;
  }
  return filtered;
}

function hasSectionTable(markdown, category, subCategory) {
  const lines = markdown.split(/\r?\n/);
  const catTarget = category.toLowerCase();
  const subTarget = subCategory.toLowerCase();

  let catStart = -1;
  let catEnd = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith('## ')) {
      const heading = trimmed.slice(3).trim().toLowerCase();
      if (catStart === -1 && heading === catTarget) catStart = i;
      else if (catStart !== -1) {
        catEnd = i;
        break;
      }
    }
  }
  if (catStart === -1) return false;

  let sectionStart = catStart;
  let sectionEnd = catEnd;
  if (subTarget && subTarget !== 'none') {
    let foundSub = -1;
    for (let i = catStart + 1; i < catEnd; i++) {
      const trimmed = lines[i].trim();
      if (trimmed.startsWith('### ')) {
        const heading = trimmed.slice(4).trim().toLowerCase();
        if (foundSub === -1 && heading === subTarget) foundSub = i;
        else if (foundSub !== -1) {
          sectionEnd = i;
          break;
        }
      }
    }
    if (foundSub === -1) return false;
    sectionStart = foundSub;
  } else {
    // Cap at the first ### heading so omitting subCategory never silently picks the first child table.
    for (let i = catStart + 1; i < catEnd; i++) {
      if (lines[i].trim().startsWith('### ')) {
        sectionEnd = i;
        break;
      }
    }
  }

  for (let i = sectionStart + 1; i < sectionEnd; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith('|') && /^[\s|:-]+$/.test(trimmed) && trimmed.includes('-')) {
      return true;
    }
  }
  return false;
}

function extractRowName(rowLine) {
  const m = rowLine.match(/^\|\s*\[([^\]]+)\]/);
  return m ? m[1].trim() : '';
}

function extractRowDeveloper(rowLine) {
  const cols = rowLine.replace(/^\|/, '').replace(/\|$/, '').split('|');
  return cols.length >= 2 ? cols[1].trim() : '';
}

function findDuplicate(markdowns, targets, targetName, targetDev) {
  const re = /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g;
  for (const { file, content } of markdowns) {
    for (const line of content.split(/\r?\n/)) {
      if (!line.trim().startsWith('|')) continue;
      if (/^[\s|:-]+$/.test(line.trim())) continue;
      let m;
      re.lastIndex = 0;
      while ((m = re.exec(line)) !== null) {
        const normalized = normalizeUrl(m[2]);
        if (normalized && targets.includes(normalized)) {
          return { file, name: extractRowName(line) || m[1].trim(), url: m[2].trim() };
        }
      }
      if (
        targetName.length >= 2 &&
        targetDev.length >= 2 &&
        normalizeName(extractRowName(line)) === targetName &&
        normalizeName(extractRowDeveloper(line)) === targetDev
      ) {
        return { file, name: extractRowName(line), url: '' };
      }
    }
  }
  return null;
}

function findDuplicateInOpenPrs(prs, targets, targetName, targetDev) {
  const re = /https?:\/\/[^\s)>\]]+/g;
  for (const pr of prs) {
    const body = String(pr.body || '');
    const titleMatch = String(pr.title || '').replace(/^docs\(showcase\):\s*Add\s+/i, '').trim();
    const urls = body.match(re) || [];
    for (const raw of urls) {
      const norm = normalizeUrl(raw);
      if (norm && targets.includes(norm)) {
        return { number: pr.number, title: titleMatch || pr.title };
      }
    }
    const rowMatch = body.match(/^\|\s*\[[^\]]+\]\([^)]+\)\s*\|[^|]+\|/m);
    const prDev = rowMatch ? normalizeName(extractRowDeveloper(rowMatch[0])) : '';
    if (
      targetName.length >= 2 &&
      targetDev.length >= 2 &&
      prDev &&
      normalizeName(titleMatch) === targetName &&
      prDev === targetDev
    ) {
      return { number: pr.number, title: titleMatch };
    }
  }
  return null;
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin') || '';
    const allowedOrigins = getAllowedOrigins(env);
    const cors = corsHeaders(env, origin);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    if (!origin || !allowedOrigins.includes(origin)) {
      return jsonResponse({ ok: false, error: 'Origin not allowed.' }, 403, cors);
    }

    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/lookup') {
      const rate = await checkRateLimit(request, 'lookup', LOOKUP_RATE_LIMIT, RATE_WINDOW_SECONDS, ctx);
      if (!rate.allowed) {
        return jsonResponse(
          { ok: false, error: 'Lookup rate limit reached. Try again later.' },
          429,
          { ...cors, 'Retry-After': String(rate.retryAfter) },
        );
      }
      const targetUrl = String(url.searchParams.get('url') || '').trim();
      if (!isValidPublicHttpUrl(targetUrl)) {
        return jsonResponse({ ok: false, error: 'Provide a valid public http or https URL.' }, 400, cors);
      }
      try {
        const cache = globalThis.caches?.default;
        const cacheKey = new Request(`https://lookup-cache.internal/${encodeURIComponent(normalizeUrl(targetUrl) || targetUrl)}`);
        if (cache) {
          const cached = await cache.match(cacheKey);
          if (cached) {
            const headers = new Headers(cached.headers);
            for (const [name, value] of Object.entries(cors)) {
              headers.set(name, value);
            }
            if (!headers.has('Content-Type')) {
              headers.set('Content-Type', 'application/json; charset=utf-8');
            }
            return new Response(cached.body, { status: 200, headers });
          }
        }
        const result = await lookupMetadata(targetUrl);
        if (result.status === 200 && cache) {
          const payload = JSON.stringify(result.body);
          const putTask = putCache(
            cache,
            cacheKey,
            new Response(payload, {
              headers: {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': 'public, max-age=3600',
              },
            }),
            ctx,
          );
          if (putTask) await putTask;
          return new Response(payload, {
            status: result.status,
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              ...cors,
            },
          });
        }
        return jsonResponse(result.body, result.status, cors);
      } catch {
        return jsonResponse({ ok: false, error: 'Metadata lookup unavailable.' }, 502, cors);
      }
    }

    if (request.method !== 'POST' || url.pathname !== '/submit') {
      return jsonResponse({ ok: false, error: 'Not found.' }, 404, cors);
    }

    const submitRate = await checkRateLimit(request, 'submit', SUBMIT_RATE_LIMIT, RATE_WINDOW_SECONDS, ctx);
    if (!submitRate.allowed) {
      return jsonResponse(
        { ok: false, error: 'Too many submissions. Wait 15 minutes or use Edit on GitHub.' },
        429,
        { ...cors, 'Retry-After': String(submitRate.retryAfter) },
      );
    }

    const contentType = request.headers.get('Content-Type') || '';
    if (!contentType.toLowerCase().includes('application/json')) {
      return jsonResponse({ ok: false, error: 'Expected application/json.' }, 415, cors);
    }

    const contentLength = Number(request.headers.get('Content-Length') || '0');
    if (contentLength > MAX_BODY_BYTES) {
      return jsonResponse({ ok: false, error: 'Payload too large.' }, 413, cors);
    }

    const rawText = await request.text();
    if (!rawText.trim() || rawText.length > MAX_BODY_BYTES) {
      return jsonResponse({ ok: false, error: 'Empty or oversized payload.' }, 400, cors);
    }

    if (!env.TURNSTILE_SECRET_KEY || !env.GITHUB_TOKEN) {
      return jsonResponse({ ok: false, error: 'Submission service is not configured.' }, 503, cors);
    }

    let body;
    try {
      body = JSON.parse(rawText);
    } catch {
      return jsonResponse({ ok: false, error: 'Invalid JSON body.' }, 400, cors);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return jsonResponse({ ok: false, error: 'Invalid JSON body.' }, 400, cors);
    }

    // Drop honeypot bot submissions quietly without touching Turnstile or GitHub API.
    if (body.hp && String(body.hp).trim() !== '') {
      return jsonResponse({ ok: true, message: 'Submission queued.' }, 202, cors);
    }

    const source = body.source === 'projects' ? 'projects' : body.source === 'apps' ? 'apps' : '';
    const name = sanitizeCell(body.name).slice(0, 80);
    const developer = sanitizeCell(body.developer).slice(0, 80);
    const rawPrimaryUrl = String(body.url || '').trim().slice(0, 400);
    const rawRepoUrl = String(body.repoUrl || '').trim().slice(0, 400);
    const rawIosUrl = String(body.iosUrl || '').trim().slice(0, 400);
    const category = sanitizeCell(body.category).slice(0, 120);
    const subCategory = sanitizeCell(body.subCategory).slice(0, 120);
    const description = sanitizeCell(body.description).slice(0, 360);
    const platforms = Array.isArray(body.platforms)
      ? [...new Set(body.platforms.map((p) => sanitizeCell(p)).filter((p) => ALLOWED_PLATFORMS.has(p)))]
      : [];
    const turnstileToken = String(body.turnstileToken || '').trim();
    const isTwoColSub = TWO_COLUMN_SUBCATEGORIES.has(subCategory.toLowerCase());

    if (body.confirmed !== true) {
      return jsonResponse({ ok: false, error: 'Confirm you read the contribution guidelines before submitting.' }, 400, cors);
    }
    if (!source || !category || (source === 'projects' && !isTwoColSub && platforms.length === 0)) {
      return jsonResponse({ ok: false, error: 'Missing required submission fields.' }, 400, cors);
    }
    if (FORBIDDEN_CATEGORIES.has(category.toLowerCase())) {
      return jsonResponse({ ok: false, error: 'This category does not accept automated submissions.' }, 400, cors);
    }
    if (!hasMeaningfulText(name, 2) || !hasMeaningfulText(developer, 2) || (!isTwoColSub && !hasMeaningfulText(description, 10))) {
      return jsonResponse({ ok: false, error: 'Name, developer, and description cannot be blank or placeholders.' }, 400, cors);
    }
    if (hasSpamPattern(name) || hasSpamPattern(developer) || (!isTwoColSub && hasSpamPattern(description))) {
      return jsonResponse({ ok: false, error: 'Entries cannot contain raw URLs or repeated spam characters.' }, 400, cors);
    }
    if (!isValidPublicHttpUrl(rawPrimaryUrl) || (rawRepoUrl && !isValidPublicHttpUrl(rawRepoUrl))) {
      return jsonResponse({ ok: false, error: 'URLs must be valid public http or https links.' }, 400, cors);
    }
    if (rawIosUrl && (!isValidPublicHttpUrl(rawIosUrl) || !isAppStoreUrl(rawIosUrl))) {
      return jsonResponse({ ok: false, error: 'iOS URL must be a valid apps.apple.com link.' }, 400, cors);
    }
    if (!turnstileToken) {
      return jsonResponse({ ok: false, error: 'Complete the verification check first.' }, 400, cors);
    }

    const primaryUrl = new URL(rawPrimaryUrl).href;
    const repoUrl = rawRepoUrl ? new URL(rawRepoUrl).href : '';
    const iosUrl = rawIosUrl ? new URL(rawIosUrl).href : '';
    const allowedHostnames = new Set(
      getAllowedOrigins(env)
        .map((orig) => {
          try {
            return new URL(orig).hostname.toLowerCase();
          } catch {
            return '';
          }
        })
        .filter(Boolean),
    );

    const ip = request.headers.get('CF-Connecting-IP') || '';
    let humanOk = false;
    try {
      humanOk = await verifyTurnstile(env.TURNSTILE_SECRET_KEY, turnstileToken, ip, allowedHostnames);
    } catch {
      return jsonResponse({ ok: false, error: 'Verification service unavailable. Retry shortly.' }, 502, cors);
    }
    if (!humanOk) {
      return jsonResponse({ ok: false, error: 'Verification failed. Retry and submit again.' }, 403, cors);
    }

    const repo = env.GITHUB_REPO || 'spike0en/nothing_archive';
    let appsMd;
    let projectsMd;
    let openPrs;
    try {
      [appsMd, projectsMd, openPrs] = await Promise.all([
        fetchCatalogFile(repo, 'website/docs/apps.md', env.GITHUB_TOKEN, ctx),
        fetchCatalogFile(repo, 'website/docs/projects.md', env.GITHUB_TOKEN, ctx),
        fetchOpenShowcasePrs(repo, env.GITHUB_TOKEN, ctx),
      ]);
    } catch {
      return jsonResponse({ ok: false, error: 'Catalog service unavailable. Retry shortly.' }, 502, cors);
    }

    if (openPrs.length >= MAX_OPEN_SHOWCASE_PRS) {
      return jsonResponse(
        {
          ok: false,
          code: 'QUEUE_FULL',
          error: 'Submission queue is full while pending PRs are reviewed. Use Edit on GitHub or try again later.',
        },
        429,
        cors,
      );
    }

    const targetMd = source === 'apps' ? appsMd : projectsMd;
    if (!hasSectionTable(targetMd, category, subCategory)) {
      return jsonResponse({ ok: false, error: 'Selected category or subcategory does not exist.' }, 400, cors);
    }

    const targets = [normalizeUrl(primaryUrl), normalizeUrl(repoUrl), normalizeUrl(iosUrl)].filter(Boolean);
    const targetName = normalizeName(name);
    const targetDev = normalizeName(developer);

    const duplicate = findDuplicate(
      [
        { file: 'apps.md', content: appsMd },
        { file: 'projects.md', content: projectsMd },
      ],
      targets,
      targetName,
      targetDev,
    );
    if (duplicate) {
      return jsonResponse(
        {
          ok: false,
          code: 'DUPLICATE_URL',
          error: `Already listed as "${duplicate.name}" in ${duplicate.file}.`,
        },
        409,
        cors,
      );
    }

    const pendingDup = findDuplicateInOpenPrs(openPrs, targets, targetName, targetDev);
    if (pendingDup) {
      return jsonResponse(
        {
          ok: false,
          code: 'DUPLICATE_PENDING_PR',
          error: `Already pending review in PR #${pendingDup.number} (${pendingDup.title}).`,
        },
        409,
        cors,
      );
    }

    let dispatchRes;
    try {
      dispatchRes = await fetch(`https://api.github.com/repos/${repo}/dispatches`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.GITHUB_TOKEN}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
          'User-Agent': 'nothing-archive-showcase-worker',
        },
        body: JSON.stringify({
          event_type: 'showcase-submission',
          client_payload: {
            source,
            name,
            developer,
            url: primaryUrl,
            repoUrl,
            iosUrl,
            category,
            subCategory,
            platforms,
            description,
          },
        }),
      });
    } catch {
      return jsonResponse({ ok: false, error: 'Could not reach GitHub to queue submission PR.' }, 502, cors);
    }

    if (!dispatchRes.ok) {
      return jsonResponse({ ok: false, error: 'Could not queue submission PR.' }, 502, cors);
    }

    return jsonResponse(
      { ok: true, message: 'Submission queued. A review PR will open shortly.' },
      202,
      cors,
    );
  },
};
