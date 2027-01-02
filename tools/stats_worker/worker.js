const MAX_BODY_BYTES = 1024;
const PULSE_RATE_LIMIT = 30;
const RATE_WINDOW_SECONDS = 900;
const VISITOR_CACHE_SECONDS = 86400;
const PAGEVIEW_COOLDOWN_SECONDS = 1800;
const SUMMARY_CACHE_SECONDS = 300;
const BADGE_CACHE_SECONDS = 1800;
const PRUNE_RETENTION_DAYS = 3;
const DEFAULT_MAX_DAILY_PATHS = 500;
const DEFAULT_MAX_DAILY_SECTIONS = 500;
const MAX_PATH_LENGTH = 160;
const SALT_CACHE_LIMIT = 7;
// India Standard Time is fixed at UTC+05:30 with no daylight saving time.
const IST_OFFSET_MS = 330 * 60 * 1000;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const SUMMARY_TIMEZONE = 'Asia/Kolkata';

const PATH_RE = /^\/[a-zA-Z0-9/_.-]*$/;
const SECTION_RE = /^[a-z0-9_-]{1,64}$/;
const BOT_UA_RE = /(?:\bbot\b|(?:google|bing|yandex|duckduck|baidu|apple|ahrefs|semrush|byte|gpt|claude|discord|slack|telegram|whatsapp|twitter|linkedin|petal|mj12|dot|sezn|sogou|exa|amazon|meta|oai-search|anthropic|perplexity|cc)bot|crawl|spider|slurp|curl|wget|python-requests|go-http-client|headless|playwright|puppeteer|phantom|lighthouse|bingpreview|facebookexternalhit)/i;

// Keep recent IST day salts in isolate memory to avoid a D1 read on every pulse.
const saltCache = new Map();

function getIstDayString(nowMs = Date.now()) {
  return new Date(nowMs + IST_OFFSET_MS).toISOString().slice(0, 10);
}

function getIstDayOffset(daysOffset, nowMs = Date.now()) {
  return getIstDayString(nowMs + daysOffset * MS_PER_DAY);
}

function parsePositiveInt(raw, fallback) {
  const parsed = Number.parseInt(String(raw ?? ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function getAllowedOrigins(env) {
  const list = String(env.ALLOWED_ORIGINS || 'https://nothingarchive.tech')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return list.length > 0 ? list : ['https://nothingarchive.tech'];
}

function pulseCorsHeaders(env, origin) {
  const allowed = getAllowedOrigins(env);
  const allow = origin && allowed.includes(origin) ? origin : allowed[0];
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function publicCorsHeaders(env, origin) {
  const allowed = getAllowedOrigins(env);
  const allow = origin && allowed.includes(origin) ? origin : '*';
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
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

async function sha256Hex(input) {
  const data = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function getClientIp(request, env) {
  if (env.ALLOW_TEST_IP_HEADER === 'true') {
    const testIp = (request.headers.get('X-Test-Client-IP') || '').trim();
    if (testIp) return testIp;
  }
  const cfIp = (request.headers.get('CF-Connecting-IP') || '').trim();
  if (cfIp) return cfIp;
  const forwarded = (request.headers.get('X-Forwarded-For') || '').split(',')[0].trim();
  if (forwarded) return forwarded;
  return '127.0.0.1';
}

function isBotUserAgent(ua) {
  if (!ua || !ua.trim()) return true;
  return BOT_UA_RE.test(ua);
}

function normalizePath(raw) {
  if (typeof raw !== 'string') return null;
  let value = raw.trim();
  const queryOrHashIdx = value.search(/[?#]/);
  if (queryOrHashIdx !== -1) {
    value = value.slice(0, queryOrHashIdx);
  }
  if (!value.startsWith('/')) return null;
  value = value.replace(/\/{2,}/g, '/');
  if (value.length > 1) {
    value = value.replace(/\/+$/, '');
  }
  if (!value || value.length > MAX_PATH_LENGTH) return null;
  if (value.includes('..')) return null;
  if (!PATH_RE.test(value)) return null;
  return value;
}

function normalizeSection(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/^#+/, '').toLowerCase();
  if (!cleaned || !SECTION_RE.test(cleaned)) return null;
  return cleaned;
}

async function cachePutSafe(cache, key, response) {
  if (!cache) return;
  try {
    await cache.put(key, response);
  } catch {
    // Ignore edge cache write failures so telemetry degrades cleanly.
  }
}

async function cacheMatchSafe(cache, key) {
  if (!cache) return null;
  try {
    return await cache.match(key);
  } catch {
    return null;
  }
}

async function checkPulseRateLimit(ip, maxRequests, windowSeconds) {
  const cache = globalThis.caches?.default;
  if (!cache) return { allowed: true };
  const ipHash = await sha256Hex(ip);
  const nowMs = Date.now();
  const windowMs = windowSeconds * 1000;
  const windowId = Math.floor(nowMs / windowMs);
  const retryAfter = Math.max(1, Math.ceil(((windowId + 1) * windowMs - nowMs) / 1000));
  const key = new Request(`https://stats-rl.internal/pulse/${ipHash}/${windowId}`);
  const existing = await cacheMatchSafe(cache, key);
  const count = existing ? Number(await existing.text()) || 0 : 0;
  if (count >= maxRequests) {
    return { allowed: false, retryAfter };
  }
  await cachePutSafe(
    cache,
    key,
    new Response(String(count + 1), {
      headers: { 'Cache-Control': `public, max-age=${windowSeconds}` },
    }),
  );
  return { allowed: true };
}

function rememberSalt(day, salt) {
  if (saltCache.size >= SALT_CACHE_LIMIT) {
    saltCache.clear();
  }
  saltCache.set(day, salt);
}

function deferCachePut(cache, key, response, ctx) {
  const task = cachePutSafe(cache, key, response);
  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(task);
    return null;
  }
  return task;
}

async function runD1BatchWithRetry(db, statements) {
  try {
    return await db.batch(statements);
  } catch (firstErr) {
    // Retry once on transient D1 contention or network blips before failing cleanly.
    await new Promise((resolve) => setTimeout(resolve, 40 + Math.floor(Math.random() * 40)));
    try {
      return await db.batch(statements);
    } catch {
      throw firstErr;
    }
  }
}

async function getDailySalt(db, day, cache, ctx) {
  const cached = saltCache.get(day);
  if (cached) return cached;

  const saltCacheKey = new Request(`https://stats-salt.internal/${day}`);
  const edgeCached = await cacheMatchSafe(cache, saltCacheKey);
  if (edgeCached && edgeCached.ok) {
    const edgeSalt = (await edgeCached.text()).trim();
    if (edgeSalt) {
      rememberSalt(day, edgeSalt);
      return edgeSalt;
    }
  }

  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const candidate = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

  // Converge concurrent global isolates on one salt in a single D1 round-trip.
  const [, selectRes] = await runD1BatchWithRetry(db, [
    db.prepare('INSERT OR IGNORE INTO daily_salts (day, salt) VALUES (?, ?)').bind(day, candidate),
    db.prepare('SELECT salt FROM daily_salts WHERE day = ?').bind(day),
  ]);
  const persisted = selectRes?.results?.[0];
  const finalSalt = persisted && typeof persisted.salt === 'string' && persisted.salt
    ? persisted.salt
    : candidate;

  rememberSalt(day, finalSalt);
  const putTask = deferCachePut(
    cache,
    saltCacheKey,
    new Response(finalSalt, {
      headers: { 'Cache-Control': `public, max-age=${VISITOR_CACHE_SECONDS}` },
    }),
    ctx,
  );
  if (putTask) await putTask;
  return finalSalt;
}

function shouldBypassReadCache(url, env) {
  if (env.DISABLE_SUMMARY_CACHE === 'true') return true;
  if (env.ALLOW_TEST_IP_HEADER === 'true' && url.searchParams.get('fresh') === '1') return true;
  return false;
}

async function handlePulse(request, url, env, cors, ctx) {
  const includeSummary = url.searchParams.get('summary') === '1';
  const origin = request.headers.get('Origin') || '';
  const allowedOrigins = getAllowedOrigins(env);
  if (!origin || !allowedOrigins.includes(origin)) {
    return jsonResponse({ ok: false, error: 'Origin not allowed.' }, 403, cors);
  }

  const ua = request.headers.get('User-Agent') || '';
  if (isBotUserAgent(ua)) {
    return jsonResponse({ ok: false, error: 'Automated clients are not accepted.' }, 403, cors);
  }

  const mediaType = (request.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
  if (mediaType !== 'application/json' && mediaType !== 'text/plain') {
    return jsonResponse({ ok: false, error: 'Expected application/json or text/plain.' }, 415, cors);
  }

  const contentLength = Number(request.headers.get('Content-Length') || '0');
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    return jsonResponse({ ok: false, error: 'Payload too large.' }, 413, cors);
  }

  const ip = getClientIp(request, env);
  const rate = await checkPulseRateLimit(ip, PULSE_RATE_LIMIT, RATE_WINDOW_SECONDS);
  if (!rate.allowed) {
    return jsonResponse(
      { ok: false, error: 'Rate limit exceeded.' },
      429,
      { ...cors, 'Retry-After': String(rate.retryAfter) },
    );
  }

  const rawBuffer = await request.arrayBuffer();
  if (rawBuffer.byteLength > MAX_BODY_BYTES) {
    return jsonResponse({ ok: false, error: 'Payload too large.' }, 413, cors);
  }
  const rawText = new TextDecoder().decode(rawBuffer).trim();
  if (!rawText) {
    return jsonResponse({ ok: false, error: 'Empty payload.' }, 400, cors);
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

  const path = normalizePath(body.path);
  if (!path) {
    return jsonResponse({ ok: false, error: 'Invalid path.' }, 400, cors);
  }
  const section = normalizeSection(body.section);

  if (!env.STATS_DB) {
    return jsonResponse({ ok: false, error: 'Telemetry database is not configured.' }, 503, cors);
  }

  const day = getIstDayString();
  const cache = globalThis.caches?.default;
  let dailySalt;
  try {
    dailySalt = await getDailySalt(env.STATS_DB, day, cache, ctx);
  } catch {
    return jsonResponse({ ok: false, error: 'Telemetry storage is temporarily unavailable.' }, 503, cors);
  }

  const visitorHash = await sha256Hex(`${dailySalt}:${ip}:${ua}`);
  const pageHash = await sha256Hex(path);
  const sectionHash = section ? await sha256Hex(`${path}\0${section}`) : null;

  const pagePvKey = new Request(`https://stats-pv.internal/${day}/${visitorHash}/${pageHash}`);
  const secPvKey = sectionHash
    ? new Request(`https://stats-sec.internal/${day}/${visitorHash}/${sectionHash}`)
    : null;

  const [pagePvHit, secPvHit] = await Promise.all([
    cacheMatchSafe(cache, pagePvKey),
    secPvKey ? cacheMatchSafe(cache, secPvKey) : Promise.resolve(null),
  ]);

  const recordPage = !pagePvHit;
  const recordSection = Boolean(section && !secPvHit);

  if (!recordPage && !recordSection) {
    if (includeSummary) {
      return handleSummary(url, env, cors, ctx);
    }
    return new Response(null, { status: 204, headers: cors });
  }

  const seenKey = new Request(`https://stats-seen.internal/${day}/${visitorHash}`);
  const seenHit = recordPage ? Boolean(await cacheMatchSafe(cache, seenKey)) : true;

  const maxDailyPaths = parsePositiveInt(env.MAX_DAILY_PATHS, DEFAULT_MAX_DAILY_PATHS);
  const maxDailySections = parsePositiveInt(env.MAX_DAILY_SECTIONS, DEFAULT_MAX_DAILY_SECTIONS);

  const statements = [];

  if (recordPage) {
    // Atomically check and insert the visitor hash inside one D1 transaction to prevent double-counting.
    if (seenHit) {
      statements.push(
        env.STATS_DB
          .prepare(
            `INSERT INTO daily_totals (day, unique_visitors, pageviews)
             VALUES (?, 0, 1)
             ON CONFLICT (day) DO UPDATE SET pageviews = pageviews + 1`,
          )
          .bind(day),
      );
    } else {
      statements.push(
        env.STATS_DB
          .prepare(
            `INSERT INTO daily_totals (day, unique_visitors, pageviews)
             VALUES (
               ?,
               CASE WHEN EXISTS (SELECT 1 FROM daily_visitor_hashes WHERE day = ? AND hash = ?) THEN 0 ELSE 1 END,
               1
             )
             ON CONFLICT (day) DO UPDATE SET
               unique_visitors = unique_visitors + excluded.unique_visitors,
               pageviews = pageviews + 1`,
          )
          .bind(day, day, visitorHash),
        env.STATS_DB
          .prepare('INSERT OR IGNORE INTO daily_visitor_hashes (day, hash) VALUES (?, ?)')
          .bind(day, visitorHash),
      );
    }

    statements.push(
      env.STATS_DB
        .prepare(
          `INSERT INTO daily_pages (day, path, views)
           SELECT ?, ?, 1
           WHERE EXISTS (SELECT 1 FROM daily_pages WHERE day = ? AND path = ?)
              OR (SELECT COUNT(*) FROM daily_pages WHERE day = ?) < ?
           ON CONFLICT (day, path) DO UPDATE SET views = views + 1`,
        )
        .bind(day, path, day, path, day, maxDailyPaths),
    );
  }

  if (recordSection) {
    statements.push(
      env.STATS_DB
        .prepare(
          `INSERT INTO daily_sections (day, path, section, views)
           SELECT ?, ?, ?, 1
           WHERE EXISTS (SELECT 1 FROM daily_sections WHERE day = ? AND path = ? AND section = ?)
              OR (SELECT COUNT(*) FROM daily_sections WHERE day = ?) < ?
           ON CONFLICT (day, path, section) DO UPDATE SET views = views + 1`,
        )
        .bind(day, path, section, day, path, section, day, maxDailySections),
    );
  }

  try {
    await runD1BatchWithRetry(env.STATS_DB, statements);
  } catch {
    return jsonResponse({ ok: false, error: 'Telemetry storage is temporarily unavailable.' }, 503, cors);
  }

  if (recordPage && !seenHit) {
    const seenPut = deferCachePut(
      cache,
      seenKey,
      new Response('1', {
        headers: { 'Cache-Control': `public, max-age=${VISITOR_CACHE_SECONDS}` },
      }),
      ctx,
    );
    if (seenPut) await seenPut;
  }

  if (recordPage) {
    const pvPut = deferCachePut(
      cache,
      pagePvKey,
      new Response('1', {
        headers: { 'Cache-Control': `public, max-age=${PAGEVIEW_COOLDOWN_SECONDS}` },
      }),
      ctx,
    );
    if (pvPut) await pvPut;
  }

  if (recordSection && secPvKey) {
    const secPut = deferCachePut(
      cache,
      secPvKey,
      new Response('1', {
        headers: { 'Cache-Control': `public, max-age=${PAGEVIEW_COOLDOWN_SECONDS}` },
      }),
      ctx,
    );
    if (secPut) await secPut;
  }

  if (includeSummary) {
    return handleSummary(url, env, cors, ctx);
  }
  return new Response(null, { status: 204, headers: cors });
}

async function querySummary(db) {
  const nowMs = Date.now();
  const today = getIstDayString(nowMs);
  const cutoff30d = getIstDayOffset(-29, nowMs);
  const cutoff90d = getIstDayOffset(-89, nowMs);

  const [totalsRes, metaRes, seriesRes, monthlyRes, pagesRes, sectionsRes] = await db.batch([
    db
      .prepare(
        `SELECT
           MIN(day) AS first_day,
           COALESCE(SUM(unique_visitors), 0) AS total_unique_visitors,
           COALESCE(SUM(pageviews), 0) AS total_pageviews,
           COALESCE(SUM(CASE WHEN day = ? THEN unique_visitors ELSE 0 END), 0) AS last_24h_unique_visitors,
           COALESCE(SUM(CASE WHEN day >= ? THEN unique_visitors ELSE 0 END), 0) AS last_30d_unique_visitors
         FROM daily_totals`,
      )
      .bind(today, cutoff30d),
    db.prepare('SELECT value FROM legacy_meta WHERE key = ?').bind('tracking_since'),
    db
      .prepare(
        `SELECT day, unique_visitors, pageviews
         FROM daily_totals
         WHERE day >= ?
         ORDER BY day ASC
         LIMIT 90`,
      )
      .bind(cutoff90d),
    db.prepare(
      `SELECT
         substr(day, 1, 7) AS month,
         COALESCE(SUM(unique_visitors), 0) AS unique_visitors,
         COALESCE(SUM(pageviews), 0) AS pageviews,
         COUNT(*) AS days
       FROM daily_totals
       GROUP BY month
       ORDER BY month ASC`,
    ),
    db
      .prepare(
        `SELECT path, SUM(views) AS views
         FROM daily_pages
         WHERE day >= ?
         GROUP BY path
         ORDER BY views DESC, path ASC
         LIMIT 12`,
      )
      .bind(cutoff30d),
    db
      .prepare(
        `SELECT path, section, SUM(views) AS views
         FROM daily_sections
         WHERE day >= ?
         GROUP BY path, section
         ORDER BY views DESC, path ASC, section ASC
         LIMIT 10`,
      )
      .bind(cutoff30d),
  ]);

  const totalsRow = totalsRes.results?.[0] || {};
  const metaRow = metaRes.results?.[0] || null;
  const firstDay = typeof totalsRow.first_day === 'string' && totalsRow.first_day ? totalsRow.first_day : null;
  const legacySince = metaRow && typeof metaRow.value === 'string' && metaRow.value ? metaRow.value : null;
  let trackingSince = firstDay || legacySince || today;
  if (firstDay && legacySince && legacySince < firstDay) {
    trackingSince = legacySince;
  }

  return {
    timezone: SUMMARY_TIMEZONE,
    trackingSince,
    totalUniqueVisitors: Number(totalsRow.total_unique_visitors) || 0,
    totalPageviews: Number(totalsRow.total_pageviews) || 0,
    last24hUniqueVisitors: Number(totalsRow.last_24h_unique_visitors) || 0,
    last30dUniqueVisitors: Number(totalsRow.last_30d_unique_visitors) || 0,
    dailySeries: (seriesRes.results || []).map((row) => ({
      day: String(row.day),
      uniqueVisitors: Number(row.unique_visitors) || 0,
      pageviews: Number(row.pageviews) || 0,
    })),
    monthlySeries: (monthlyRes.results || []).map((row) => ({
      month: String(row.month),
      uniqueVisitors: Number(row.unique_visitors) || 0,
      pageviews: Number(row.pageviews) || 0,
      days: Number(row.days) || 0,
    })),
    topPages: (pagesRes.results || []).map((row) => ({
      path: String(row.path),
      views: Number(row.views) || 0,
    })),
    topSections: (sectionsRes.results || []).map((row) => ({
      path: String(row.path),
      section: String(row.section),
      views: Number(row.views) || 0,
    })),
    generatedAt: new Date().toISOString(),
  };
}

async function handleSummary(url, env, cors, ctx) {
  if (!env.STATS_DB) {
    return jsonResponse({ ok: false, error: 'Telemetry database is not configured.' }, 503, cors);
  }

  const bypassCache = shouldBypassReadCache(url, env);
  const cache = globalThis.caches?.default;
  const cacheKey = new Request('https://stats-summary.internal/v1/summary');
  const clientCacheHeader = 'public, max-age=60';

  if (!bypassCache && cache) {
    const cached = await cacheMatchSafe(cache, cacheKey);
    if (cached && cached.ok) {
      return new Response(cached.body, {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': clientCacheHeader,
          ...cors,
        },
      });
    }
  }

  const summary = await querySummary(env.STATS_DB);
  const payload = JSON.stringify(summary);
  const hasTraffic = summary.totalPageviews > 0 || summary.totalUniqueVisitors > 0;
  // Never cache an empty zero-traffic snapshot so launch-day visits appear immediately.
  const cacheHeader = bypassCache || !hasTraffic ? 'no-store' : clientCacheHeader;

  if (!bypassCache && hasTraffic && cache) {
    const putTask = deferCachePut(
      cache,
      cacheKey,
      new Response(payload, {
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': `public, max-age=${SUMMARY_CACHE_SECONDS}`,
        },
      }),
      ctx,
    );
    if (putTask) await putTask;
  }

  return new Response(payload, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': cacheHeader,
      ...cors,
    },
  });
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatCompactCount(value) {
  const n = Math.max(0, Math.floor(Number(value) || 0));
  if (n < 1000) return String(n);
  if (n < 1_000_000) {
    const formatted = (n / 1000).toFixed(n >= 100_000 ? 0 : 1).replace(/\.0$/, '');
    return `${formatted}k`;
  }
  const formatted = (n / 1_000_000).toFixed(n >= 100_000_000 ? 0 : 1).replace(/\.0$/, '');
  return `${formatted}M`;
}

function renderBadgeSvg(label, valueText) {
  const safeLabel = escapeXml(label);
  const safeValue = escapeXml(valueText);
  // Estimate 6.5px per character at 11px Verdana plus horizontal padding.
  const leftWidth = Math.max(88, Math.round(label.length * 6.5 + 16));
  const rightWidth = Math.max(36, Math.round(valueText.length * 7 + 16));
  const totalWidth = leftWidth + rightWidth;
  const leftCenter = Math.round(leftWidth / 2);
  const rightCenter = Math.round(leftWidth + rightWidth / 2);

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth}" height="20" role="img" aria-label="${safeLabel}: ${safeValue}">`,
    `<title>${safeLabel}: ${safeValue}</title>`,
    `<clipPath id="r"><rect width="${totalWidth}" height="20" rx="3" fill="#fff"/></clipPath>`,
    '<g clip-path="url(#r)">',
    `<rect width="${leftWidth}" height="20" fill="#141414"/>`,
    `<rect x="${leftWidth}" width="${rightWidth}" height="20" fill="#d71920"/>`,
    '</g>',
    '<g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" text-rendering="geometricPrecision" font-size="11">',
    `<text x="${leftCenter}" y="14">${safeLabel}</text>`,
    `<text x="${rightCenter}" y="14" font-weight="600">${safeValue}</text>`,
    '</g>',
    '</svg>',
  ].join('');
}

async function handleBadge(url, env, cors, ctx) {
  if (!env.STATS_DB) {
    return jsonResponse({ ok: false, error: 'Telemetry database is not configured.' }, 503, cors);
  }

  const bypassCache = shouldBypassReadCache(url, env);
  const cache = globalThis.caches?.default;
  const cacheKey = new Request('https://stats-badge.internal/v1/badge.svg');

  if (!bypassCache && cache) {
    const cached = await cacheMatchSafe(cache, cacheKey);
    if (cached && cached.ok) {
      return new Response(cached.body, {
        status: 200,
        headers: {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Cache-Control': `public, max-age=${BADGE_CACHE_SECONDS}`,
          ...cors,
        },
      });
    }
  }

  const row = await env.STATS_DB
    .prepare('SELECT COALESCE(SUM(unique_visitors), 0) AS total_unique_visitors FROM daily_totals')
    .first();
  const totalVisitors = Number(row?.total_unique_visitors) || 0;
  const svg = renderBadgeSvg('Archive Visitors', formatCompactCount(totalVisitors));
  const hasVisitors = totalVisitors > 0;

  if (!bypassCache && hasVisitors && cache) {
    const putTask = deferCachePut(
      cache,
      cacheKey,
      new Response(svg, {
        headers: {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Cache-Control': `public, max-age=${BADGE_CACHE_SECONDS}`,
        },
      }),
      ctx,
    );
    if (putTask) await putTask;
  }

  return new Response(svg, {
    status: 200,
    headers: {
      'Content-Type': 'image/svg+xml; charset=utf-8',
      'Cache-Control': hasVisitors ? `public, max-age=${BADGE_CACHE_SECONDS}` : 'no-store',
      ...cors,
    },
  });
}

async function constantTimeTokenMatch(provided, expected) {
  if (!provided || !expected) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(provided)),
    crypto.subtle.digest('SHA-256', enc.encode(expected)),
  ]);
  const bytesA = new Uint8Array(a);
  const bytesB = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < bytesA.length; i++) {
    diff |= bytesA[i] ^ bytesB[i];
  }
  return diff === 0;
}

async function handleExport(request, env, cors) {
  const expectedToken = String(env.BACKUP_TOKEN || '').trim();
  if (!expectedToken) {
    return jsonResponse({ ok: false, error: 'Not found.' }, 404, cors);
  }
  if (!env.STATS_DB) {
    return jsonResponse({ ok: false, error: 'Telemetry database is not configured.' }, 503, cors);
  }

  const authHeader = request.headers.get('Authorization') || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  const providedToken = match ? match[1].trim() : '';
  const authorized = await constantTimeTokenMatch(providedToken, expectedToken);
  if (!authorized) {
    return jsonResponse(
      { ok: false, error: 'Unauthorized.' },
      401,
      { ...cors, 'Cache-Control': 'no-store' },
    );
  }

  // Export aggregate tables only. Never expose daily_visitor_hashes or daily_salts.
  const [totalsRes, pagesRes, sectionsRes, legacyRes] = await env.STATS_DB.batch([
    env.STATS_DB.prepare(
      'SELECT day, unique_visitors, pageviews FROM daily_totals ORDER BY day ASC',
    ),
    env.STATS_DB.prepare(
      'SELECT day, path, views FROM daily_pages ORDER BY day ASC, path ASC',
    ),
    env.STATS_DB.prepare(
      'SELECT day, path, section, views FROM daily_sections ORDER BY day ASC, path ASC, section ASC',
    ),
    env.STATS_DB.prepare(
      'SELECT key, value FROM legacy_meta ORDER BY key ASC',
    ),
  ]);

  const payload = {
    version: 1,
    timezone: SUMMARY_TIMEZONE,
    exportedAt: new Date().toISOString(),
    tables: {
      daily_totals: (totalsRes.results || []).map((r) => ({
        day: String(r.day),
        unique_visitors: Number(r.unique_visitors) || 0,
        pageviews: Number(r.pageviews) || 0,
      })),
      daily_pages: (pagesRes.results || []).map((r) => ({
        day: String(r.day),
        path: String(r.path),
        views: Number(r.views) || 0,
      })),
      daily_sections: (sectionsRes.results || []).map((r) => ({
        day: String(r.day),
        path: String(r.path),
        section: String(r.section),
        views: Number(r.views) || 0,
      })),
      legacy_meta: (legacyRes.results || []).map((r) => ({
        key: String(r.key),
        value: String(r.value),
      })),
    },
  };

  return jsonResponse(payload, 200, { ...cors, 'Cache-Control': 'no-store' });
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin') || '';
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      const cors = url.pathname === '/v1/pulse'
        ? pulseCorsHeaders(env, origin)
        : publicCorsHeaders(env, origin);
      return new Response(null, { status: 204, headers: cors });
    }

    if (request.method === 'POST' && url.pathname === '/v1/pulse') {
      return handlePulse(request, url, env, pulseCorsHeaders(env, origin), ctx);
    }

    const publicCors = publicCorsHeaders(env, origin);

    if (request.method === 'GET' && url.pathname === '/v1/health') {
      if (!env.STATS_DB) {
        return jsonResponse({ ok: false, error: 'Database binding is missing.' }, 503, publicCors);
      }
      return jsonResponse(
        { ok: true, service: 'nothing-archive-stats' },
        200,
        { ...publicCors, 'Cache-Control': 'no-store' },
      );
    }

    if (request.method === 'GET' && url.pathname === '/v1/summary') {
      return handleSummary(url, env, publicCors, ctx);
    }

    if (request.method === 'GET' && url.pathname === '/v1/badge.svg') {
      return handleBadge(url, env, publicCors, ctx);
    }

    if (request.method === 'GET' && url.pathname === '/v1/export') {
      return handleExport(request, env, publicCors);
    }

    return jsonResponse({ ok: false, error: 'Not found.' }, 404, publicCors);
  },

  async scheduled(_controller, env, _ctx) {
    if (!env.STATS_DB) return;
    const cutoffDay = getIstDayOffset(-PRUNE_RETENTION_DAYS);
    await env.STATS_DB.batch([
      env.STATS_DB.prepare('DELETE FROM daily_visitor_hashes WHERE day < ?').bind(cutoffDay),
      env.STATS_DB.prepare('DELETE FROM daily_salts WHERE day < ?').bind(cutoffDay),
    ]);
    for (const day of saltCache.keys()) {
      if (day < cutoffDay) saltCache.delete(day);
    }
  },
};
