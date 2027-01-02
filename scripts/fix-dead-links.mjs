#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const REQUEST_TIMEOUT_MS = 15000;
const WAYBACK_DELAY_MS = 3000;
const PLAY_STORE_REGIONS = ['US', 'GB', 'IN', 'DE', 'JP'];
let lastWaybackFetchAt = 0;

const DEVICES_PATH = 'website/docs/devices.md';
const APPS_PATH = 'website/docs/apps.md';
const PROJECTS_PATH = 'website/docs/projects.md';
const GUIDES_PATH = 'website/docs/guides.md';
const SHOWCASE_CONFIG_PATH = 'website/src/data/showcase-config.json';

const CATALOG_PATHS = new Set([APPS_PATH, PROJECTS_PATH]);
const GITHUB_RESERVED_OWNERS = new Set([
  'about',
  'account',
  'collections',
  'contact',
  'enterprise',
  'events',
  'explore',
  'features',
  'issues',
  'login',
  'marketplace',
  'new',
  'notifications',
  'orgs',
  'pricing',
  'pulls',
  'search',
  'security',
  'settings',
  'signup',
  'site',
  'sponsors',
  'topics',
  'trending',
]);

const GENERIC_NOTHING_TITLE_RE =
  /^(Nothing\s*\|\s*[A-Z]{2}|Phones\s*\|\s*Nothing|Accessories\s*\|\s*Nothing|Audio\s*\|\s*Nothing|Page\s+not\s+found|404\b|429\b)/i;

function parseArgs(argv) {
  const opts = {
    reportPath: null,
    summaryPath: null,
    statusPath: null,
    rootDir: process.cwd(),
    dryRun: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--report' && argv[i + 1]) {
      opts.reportPath = argv[++i];
    } else if (arg === '--summary' && argv[i + 1]) {
      opts.summaryPath = argv[++i];
    } else if (arg === '--status-file' && argv[i + 1]) {
      opts.statusPath = argv[++i];
    } else if (arg === '--root' && argv[i + 1]) {
      opts.rootDir = path.resolve(argv[++i]);
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    }
  }
  return opts;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function detectEol(content) {
  return content.includes('\r\n') ? '\r\n' : '\n';
}

function normalizeRelPath(inputPath, rootDir) {
  if (!inputPath) return '';
  let p = String(inputPath).replace(/\\/g, '/');
  const rootPosix = rootDir.replace(/\\/g, '/').replace(/\/+$/, '');
  if (p.startsWith('file://')) {
    p = p.replace(/^file:\/\//, '');
  }
  if (p.toLowerCase().startsWith(rootPosix.toLowerCase() + '/')) {
    p = p.slice(rootPosix.length + 1);
  }
  return p.replace(/^\.\//, '');
}

function slugify(name) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function parseGithubRepoUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.hostname !== 'github.com' && parsed.hostname !== 'www.github.com') {
    return null;
  }
  const parts = parsed.pathname.split('/').filter(Boolean);
  if (parts.length < 2) return null;

  const owner = parts[0];
  const repo = parts[1].replace(/\.git$/i, '');
  if (GITHUB_RESERVED_OWNERS.has(owner.toLowerCase())) return null;

  return {
    owner,
    repo,
    isRepoRoot: parts.length === 2 && !parsed.hash,
    canonicalRoot: `https://github.com/${owner}/${repo}`,
  };
}

function isPlayStoreUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.hostname === 'play.google.com' &&
      parsed.pathname === '/store/apps/details' &&
      parsed.searchParams.has('id')
    );
  } catch {
    return false;
  }
}

function isDeadLycheeError(entry) {
  const code = entry?.status?.code;
  if (code === 402 || code === 404 || code === 410) {
    return true;
  }
  const text = `${entry?.status?.text ?? ''} ${entry?.status?.details ?? ''}`;
  return /dns error|failed to lookup address|no such host|name or service not known/i.test(text);
}

function parseGithubReleaseTagUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.hostname !== 'github.com' && parsed.hostname !== 'www.github.com') {
    return null;
  }
  const match = parsed.pathname.match(/^\/([^/]+)\/([^/]+)\/releases\/tag\/([^/]+)\/?$/);
  if (!match) return null;
  return {
    owner: match[1],
    repo: match[2],
    tag: decodeURIComponent(match[3]),
  };
}

function isTransientStatus(entry) {
  const code = entry?.status?.code;
  if (typeof code === 'number' && code >= 500 && code < 600) {
    return true;
  }
  const text = `${entry?.status?.text ?? ''} ${entry?.status?.details ?? ''}`;
  return /timeout|timed out|bad gateway|service unavailable|gateway timeout/i.test(text);
}

async function recheckTransientUrl(url, token) {
  const release = parseGithubReleaseTagUrl(url);
  if (release) {
    const headers = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    try {
      const apiUrl = `https://api.github.com/repos/${encodeURIComponent(release.owner)}/${encodeURIComponent(release.repo)}/releases/tags/${encodeURIComponent(release.tag)}`;
      const { resp, cleanup } = await fetchWithTimeout(apiUrl, { headers, redirect: 'follow' });
      try {
        await resp.body?.cancel().catch(() => {});
        if (resp.status === 200) return true;
      } finally {
        cleanup();
      }
    } catch {
      // Fall through to direct URL recheck.
    }
  }

  try {
    const { resp, cleanup } = await fetchWithTimeout(url, { redirect: 'follow' });
    try {
      await resp.body?.cancel().catch(() => {});
      return resp.status >= 200 && resp.status < 300;
    } finally {
      cleanup();
    }
  } catch {
    return false;
  }
}

function toReviewItem(file, entry) {
  return {
    file,
    url: entry.url,
    status: formatErrorStatus(entry),
    transient: isTransientStatus(entry),
    playStore404: isPlayStoreUrl(entry.url) && entry?.status?.code === 404,
  };
}

async function filterResolvedReviewErrors(reviewItems, token, checkPlayStoreUrl) {
  const playIndices = [];
  const transientIndices = [];
  for (let i = 0; i < reviewItems.length; i++) {
    if (reviewItems[i].playStore404) {
      playIndices.push(i);
    } else if (reviewItems[i].transient) {
      transientIndices.push(i);
    }
  }
  if (playIndices.length === 0 && transientIndices.length === 0) return reviewItems;

  const recoveredIndices = new Set();

  if (playIndices.length > 0) {
    const playResults = await runPool(playIndices, 4, (idx) =>
      checkPlayStoreUrl(reviewItems[idx].url),
    );
    for (let i = 0; i < playIndices.length; i++) {
      const idx = playIndices[i];
      if (playResults[i] === 'ok') {
        console.error(
          `[recheck] Play Store listing is live in another region (${reviewItems[idx].url})`,
        );
        recoveredIndices.add(idx);
      }
    }
  }

  if (transientIndices.length > 0) {
    await sleep(2000);
    const recovered = await runPool(transientIndices, 4, (idx) =>
      recheckTransientUrl(reviewItems[idx].url, token),
    );
    for (let i = 0; i < transientIndices.length; i++) {
      const idx = transientIndices[i];
      if (recovered[i]) {
        console.error(`[recheck] Transient error recovered (${reviewItems[idx].url})`);
        recoveredIndices.add(idx);
      }
    }
  }

  return reviewItems.filter((_, idx) => !recoveredIndices.has(idx));
}

async function fetchWithTimeout(url, init = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      ...init,
      signal: controller.signal,
      headers: {
        'User-Agent': USER_AGENT,
        ...(init.headers ?? {}),
      },
    });
    return { resp, cleanup: () => clearTimeout(timer) };
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}

async function readPartialText(resp, maxBytes = 65536) {
  if (!resp.body) return '';
  const reader = resp.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let received = 0;
  let text = '';
  try {
    while (received < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      text += decoder.decode(value, { stream: true });
      if (/<\/title>/i.test(text)) break;
    }
    text += decoder.decode();
  } finally {
    await reader.cancel().catch(() => {});
  }
  return text;
}

async function runPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function runWorker() {
    while (nextIndex < items.length) {
      const current = nextIndex++;
      results[current] = await worker(items[current], current);
    }
  }

  const count = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: count }, () => runWorker()));
  return results;
}

function formatErrorStatus(entry) {
  const code = entry?.status?.code;
  const text = entry?.status?.text ?? 'Error';
  return code ? `${code} (${text})` : text;
}

function createGithubChecker(token) {
  const cache = new Map();

  return function checkGithubRepo(owner, repo) {
    const key = `${owner.toLowerCase()}/${repo.toLowerCase()}`;
    if (cache.has(key)) return cache.get(key);

    const headers = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    const promise = (async () => {
      try {
        const { resp, cleanup } = await fetchWithTimeout(
          `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
          { headers, redirect: 'follow' },
        );
        try {
          if (resp.status === 200) {
            const data = await resp.json();
            return {
              status: 'ok',
              htmlUrl: data.html_url,
              archived: Boolean(data.archived),
            };
          } else if (resp.status === 404) {
            await resp.body?.cancel().catch(() => {});
            return { status: 'not_found', code: 404 };
          } else {
            await resp.body?.cancel().catch(() => {});
            return { status: 'error', code: resp.status };
          }
        } finally {
          cleanup();
        }
      } catch (err) {
        return { status: 'error', message: String(err?.message ?? err) };
      }
    })();

    cache.set(key, promise);
    return promise;
  };
}

function createPlayStoreChecker() {
  const cache = new Map();

  return function checkPlayStoreUrl(rawUrl) {
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return Promise.resolve('unknown');
    }
    const pkgId = parsed.searchParams.get('id');
    if (!pkgId) return Promise.resolve('unknown');

    if (cache.has(pkgId)) return cache.get(pkgId);

    // Google Play returns HTTP 404 when a listing is unavailable in the caller region.
    const promise = (async () => {
      let sawUnknown = false;
      for (const gl of PLAY_STORE_REGIONS) {
        const probeUrl = new URL(parsed.toString());
        probeUrl.searchParams.set('gl', gl);
        try {
          const { resp, cleanup } = await fetchWithTimeout(probeUrl.toString(), {
            redirect: 'follow',
          });
          try {
            await resp.body?.cancel().catch(() => {});
            if (resp.status === 200) return 'ok';
            if (resp.status !== 404) sawUnknown = true;
          } finally {
            cleanup();
          }
        } catch {
          sawUnknown = true;
        }
      }
      return sawUnknown ? 'unknown' : 'not_found';
    })();

    cache.set(pkgId, promise);
    return promise;
  };
}

function extractTitle(html) {
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return match ? match[1].replace(/\s+/g, ' ').trim() : '';
}

function isValidProductSnapshotTitle(title) {
  if (!title) return false;
  return !GENERIC_NOTHING_TITLE_RE.test(title);
}

const MIN_WAYBACK_HTML_BYTES = 10000;
let waybackReplayRateLimited = false;

async function queryWaybackCdx(targetUrl) {
  const cdxUrl =
    `https://web.archive.org/cdx/search/cdx?url=${encodeURIComponent(targetUrl)}` +
    '&output=json&filter=statuscode:200&filter=mimetype:text/html&collapse=timestamp:6&limit=-5';
  try {
    const { resp, cleanup } = await fetchWithTimeout(cdxUrl, {}, 20000);
    try {
      if (!resp.ok) {
        await resp.body?.cancel().catch(() => {});
        return [];
      }
      const rows = await resp.json();
      if (!Array.isArray(rows) || rows.length < 2) return [];
      // Newest snapshots first, skipping tiny error stubs.
      return rows
        .slice(1)
        .reverse()
        .map((row) => ({
          timestamp: row[1],
          original: row[2],
          length: Number(row[6] ?? 0),
        }))
        .filter((item) => item.timestamp && item.original && item.length >= MIN_WAYBACK_HTML_BYTES);
    } finally {
      cleanup();
    }
  } catch {
    return [];
  }
}

async function verifyWaybackSnapshot(snapshotUrl) {
  if (waybackReplayRateLimited) return 'rate_limited';

  const waitMs = Math.max(0, lastWaybackFetchAt + WAYBACK_DELAY_MS - Date.now());
  if (waitMs > 0) await sleep(waitMs);
  lastWaybackFetchAt = Date.now();

  try {
    const { resp, cleanup } = await fetchWithTimeout(snapshotUrl, { redirect: 'follow' }, 15000);
    try {
      if (resp.status === 429) {
        await resp.body?.cancel().catch(() => {});
        waybackReplayRateLimited = true;
        return 'rate_limited';
      }
      if (resp.status !== 200) {
        await resp.body?.cancel().catch(() => {});
        return 'invalid';
      }
      const headHtml = await readPartialText(resp, 65536);
      return isValidProductSnapshotTitle(extractTitle(headHtml)) ? 'valid' : 'invalid';
    } finally {
      cleanup();
    }
  } catch {
    return 'rate_limited';
  }
}

async function findWaybackFallback(productUrl, slug, lycheeSuggestion) {
  const candidates = [];
  const seen = new Set();

  const addCandidate = (url, cdxVerified) => {
    if (!url) return;
    const normalized = url.replace(/^http:\/\/web\.archive\.org\//i, 'https://web.archive.org/');
    if (!seen.has(normalized)) {
      seen.add(normalized);
      candidates.push({ url: normalized, cdxVerified });
    }
  };

  const canonicalUrl = `https://nothing.tech/products/${slug}`;
  const queryTargets = [canonicalUrl];
  if (productUrl !== canonicalUrl) {
    queryTargets.push(productUrl);
  }

  for (const target of queryTargets) {
    const snapshots = await queryWaybackCdx(target);
    for (const snap of snapshots) {
      addCandidate(`https://web.archive.org/web/${snap.timestamp}/${snap.original}`, true);
    }
  }

  if (lycheeSuggestion && /web\.archive\.org\/web\//i.test(lycheeSuggestion)) {
    addCandidate(lycheeSuggestion, false);
  }

  for (const candidate of candidates) {
    const status = await verifyWaybackSnapshot(candidate.url);
    if (status === 'valid' || (status === 'rate_limited' && candidate.cdxVerified)) {
      return candidate.url;
    }
  }
  return null;
}

async function inspectNothingProductUrl(rawUrl, slug) {
  try {
    const { resp, cleanup } = await fetchWithTimeout(rawUrl, { redirect: 'follow' });
    try {
      await resp.body?.cancel().catch(() => {});
      if (resp.status === 404 || resp.status === 410) {
        return { broken: true, reason: `HTTP ${resp.status}` };
      }
      if (resp.status >= 200 && resp.status < 300) {
        const finalParsed = new URL(resp.url);
        const finalPath = finalParsed.pathname.replace(/\/+$/, '').toLowerCase();
        const expectedSuffix = `/products/${slug.toLowerCase()}`;
        if (!finalPath.endsWith(expectedSuffix)) {
          return { broken: true, reason: `Redirected to ${finalParsed.pathname}` };
        }
        return { broken: false };
      }
      return { broken: false };
    } finally {
      cleanup();
    }
  } catch {
    return { broken: false };
  }
}

function loadShowcaseConfigSlugs(rootDir) {
  const fullPath = path.join(rootDir, SHOWCASE_CONFIG_PATH);
  if (!fs.existsSync(fullPath)) return new Set();

  try {
    const cfg = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
    const slugs = new Set();
    for (const s of cfg.featuredSlugs ?? []) slugs.add(s);
    for (const k of Object.keys(cfg.platformOverrides ?? {})) slugs.add(k);
    for (const k of Object.keys(cfg.categoryOverrides ?? {})) slugs.add(k);
    for (const k of Object.keys(cfg.iconOverrides ?? {})) slugs.add(k);
    return slugs;
  } catch {
    return new Set();
  }
}

function collectSuggestions(report, rootDir) {
  const map = new Map();
  const suggestionMap = report?.suggestion_map ?? {};
  for (const [rawFile, items] of Object.entries(suggestionMap)) {
    const rel = normalizeRelPath(rawFile, rootDir);
    for (const item of items ?? []) {
      if (item.original && item.suggestion) {
        map.set(`${rel}::${item.original}`, item.suggestion);
      }
    }
  }
  return map;
}

async function processDevicesFile(rootDir, lycheeErrors, suggestions, state, dryRun) {
  const fullPath = path.join(rootDir, DEVICES_PATH);
  if (!fs.existsSync(fullPath)) return;

  const original = fs.readFileSync(fullPath, 'utf8');
  const eol = detectEol(original);
  const lines = original.split(/\r?\n/);

  const errorByUrl = new Map();
  for (const err of lycheeErrors) {
    errorByUrl.set(err.url, err);
  }

  const handledUrls = new Set();
  const linkRe = /\[([^\]]+)\]\((https:\/\/(?:[a-z0-9-]+\.)?nothing\.tech\/products\/([^/?#\s)]+)[^)\s]*)\)/gi;
  const targets = [];

  for (let i = 0; i < lines.length; i++) {
    for (const match of lines[i].matchAll(linkRe)) {
      targets.push({ lineIndex: i, label: match[1], url: match[2], slug: match[3] });
    }
  }

  console.error(`[devices] Checking ${targets.length} Nothing product links...`);
  const checked = await runPool(targets, 4, async (item) => {
    const lycheeErr = errorByUrl.get(item.url);
    if (lycheeErr && isDeadLycheeError(lycheeErr)) {
      return { ...item, broken: true, reason: formatErrorStatus(lycheeErr) };
    }
    const res = await inspectNothingProductUrl(item.url, item.slug);
    return { ...item, broken: res.broken, reason: res.reason ?? '' };
  });

  let changed = false;
  for (const item of checked) {
    if (!item.broken) continue;

    handledUrls.add(item.url);
    console.error(`[devices] Looking up Wayback snapshot for ${item.label} (${item.reason})...`);
    const suggestion = suggestions.get(`${DEVICES_PATH}::${item.url}`);
    const waybackUrl = await findWaybackFallback(item.url, item.slug, suggestion);

    if (waybackUrl) {
      lines[item.lineIndex] = lines[item.lineIndex].replace(`(${item.url})`, `(${waybackUrl})`);
      changed = true;
      state.replaced.push({
        file: DEVICES_PATH,
        entry: item.label,
        oldUrl: item.url,
        newUrl: waybackUrl,
        reason: item.reason,
      });
    } else {
      state.needsReview.push({
        file: DEVICES_PATH,
        url: item.url,
        status: `${item.reason}; no valid Wayback snapshot found`,
      });
    }
  }

  for (const err of lycheeErrors) {
    if (!handledUrls.has(err.url)) {
      state.needsReview.push(toReviewItem(DEVICES_PATH, err));
    }
  }

  if (changed) {
    state.changedFiles.add(DEVICES_PATH);
    if (!dryRun) {
      fs.writeFileSync(fullPath, lines.join(eol), 'utf8');
    }
  }
}

async function processCatalogFile(
  rootDir,
  relPath,
  lycheeErrors,
  checkGithubRepo,
  checkPlayStoreUrl,
  showcaseSlugs,
  state,
  dryRun,
) {
  if (lycheeErrors.length === 0) return;

  const fullPath = path.join(rootDir, relPath);
  if (!fs.existsSync(fullPath)) return;

  const original = fs.readFileSync(fullPath, 'utf8');
  const eol = detectEol(original);
  const lines = original.split(/\r?\n/);

  const errorByUrl = new Map();
  for (const err of lycheeErrors) {
    errorByUrl.set(err.url, err);
  }

  const handledUrls = new Set();
  const nextLines = [];
  let changed = false;

  const rowPrimaryRe = /^\|\s*\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)\s*\|/;
  const repoTagRe = /\s*\(?\[Repo\]\((https:\/\/github\.com\/[^)\s]+)\)\)?/i;

  const targets = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const primaryMatch = line.match(rowPrimaryRe);
    if (!primaryMatch) continue;

    const entryName = primaryMatch[1].trim();
    const primaryUrl = primaryMatch[2].trim();
    const err = errorByUrl.get(primaryUrl);
    if (!err) continue;

    const repoTagMatch = line.match(repoTagRe);
    const repoUrl = repoTagMatch && isDeadLycheeError(err) ? repoTagMatch[1] : null;
    const repoGh = repoUrl ? parseGithubRepoUrl(repoUrl) : null;
    const primaryGh = parseGithubRepoUrl(primaryUrl);
    const checkPlay =
      isPlayStoreUrl(primaryUrl) && (err?.status?.code === 404 || err?.status?.code === 410);

    if (repoGh || primaryGh || checkPlay) {
      targets.push({
        lineIndex: i,
        entryName,
        primaryUrl,
        err,
        repoUrl,
        repoGh,
        primaryGh,
        checkPlay,
      });
    }
  }

  const checked = await runPool(targets, 4, async (target) => {
    if (target.checkPlay) {
      const playStatus = await checkPlayStoreUrl(target.primaryUrl);
      if (playStatus === 'ok') {
        return { ...target, action: 'play_store_ok', playStatus };
      }
      if (playStatus !== 'not_found') {
        return { ...target, action: 'none', playStatus };
      }
      if (target.repoGh) {
        const repoGhCheck = await checkGithubRepo(target.repoGh.owner, target.repoGh.repo);
        if (repoGhCheck.status === 'ok') {
          return { ...target, action: 'switch_to_repo', ghCheck: repoGhCheck };
        }
      }
      return { ...target, action: 'play_store', playStatus };
    }
    if (target.repoGh) {
      const repoGhCheck = await checkGithubRepo(target.repoGh.owner, target.repoGh.repo);
      if (repoGhCheck.status === 'ok') {
        return { ...target, action: 'switch_to_repo', ghCheck: repoGhCheck };
      }
    }
    if (target.primaryGh) {
      const primaryGhCheck = await checkGithubRepo(target.primaryGh.owner, target.primaryGh.repo);
      return { ...target, action: 'primary_github', ghCheck: primaryGhCheck };
    }
    return { ...target, action: 'none' };
  });

  const resultByLine = new Map();
  for (const item of checked) {
    resultByLine.set(item.lineIndex, item);
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const target = resultByLine.get(i);
    if (!target) {
      nextLines.push(line);
      continue;
    }

    const { entryName, primaryUrl, err, repoUrl, repoGh, primaryGh } = target;

    // Case 1: Dead live site with a working [Repo](https://github.com/...) link in the same row.
    if (target.action === 'switch_to_repo') {
      const targetUrl = repoGh.isRepoRoot ? target.ghCheck.htmlUrl : repoUrl;
      let updatedLine = line.replace(`(${primaryUrl})`, `(${targetUrl})`);
      updatedLine = updatedLine.replace(repoTagRe, '');
      updatedLine = updatedLine.replace(/\s+\|\s*$/, ' |');
      nextLines.push(updatedLine);
      changed = true;
      handledUrls.add(primaryUrl);
      state.replaced.push({
        file: relPath,
        entry: entryName,
        oldUrl: primaryUrl,
        newUrl: targetUrl,
        reason: `${formatErrorStatus(err)}; switched to working GitHub repo`,
      });
      continue;
    }

    // Case 2: Primary link is a GitHub repository.
    if (target.action === 'primary_github') {
      if (target.ghCheck.status === 'ok') {
        if (
          primaryGh.isRepoRoot &&
          target.ghCheck.htmlUrl.toLowerCase() !== primaryGh.canonicalRoot.toLowerCase()
        ) {
          const updatedLine = line.replace(`(${primaryUrl})`, `(${target.ghCheck.htmlUrl})`);
          nextLines.push(updatedLine);
          changed = true;
          handledUrls.add(primaryUrl);
          state.replaced.push({
            file: relPath,
            entry: entryName,
            oldUrl: primaryUrl,
            newUrl: target.ghCheck.htmlUrl,
            reason:
              'Repository moved or renamed (check Display Name, Developer, and alphabetical sort)',
          });
          continue;
        }
        nextLines.push(line);
        continue;
      }

      if (target.ghCheck.status === 'not_found') {
        changed = true;
        handledUrls.add(primaryUrl);
        state.removed.push({
          file: relPath,
          entry: entryName,
          url: primaryUrl,
          reason: 'GitHub API confirmed 404',
        });
        const slug = slugify(entryName);
        if (showcaseSlugs.has(slug)) {
          state.configWarnings.push({ file: relPath, entry: entryName, slug });
        }
        continue;
      }
    }

    // Case 3: Primary link is a Google Play listing.
    if (target.action === 'play_store_ok') {
      console.error(`[play-store] Listing is live in another region (${primaryUrl})`);
      handledUrls.add(primaryUrl);
      nextLines.push(line);
      continue;
    }

    if (target.action === 'play_store' && target.playStatus === 'not_found') {
      changed = true;
      handledUrls.add(primaryUrl);
      state.removed.push({
        file: relPath,
        entry: entryName,
        url: primaryUrl,
        reason: 'Google Play confirmed 404',
      });
      const slug = slugify(entryName);
      if (showcaseSlugs.has(slug)) {
        state.configWarnings.push({ file: relPath, entry: entryName, slug });
      }
      continue;
    }

    nextLines.push(line);
  }

  for (const err of lycheeErrors) {
    if (!handledUrls.has(err.url)) {
      state.needsReview.push(toReviewItem(relPath, err));
    }
  }

  if (changed) {
    state.changedFiles.add(relPath);
    if (!dryRun) {
      fs.writeFileSync(fullPath, nextLines.join(eol), 'utf8');
    }
  }
}

async function processGuidesFile(rootDir, lycheeErrors, checkGithubRepo, state, dryRun) {
  if (lycheeErrors.length === 0) return;

  const fullPath = path.join(rootDir, GUIDES_PATH);
  if (!fs.existsSync(fullPath)) return;

  const original = fs.readFileSync(fullPath, 'utf8');
  const eol = detectEol(original);
  const lines = original.split(/\r?\n/);

  const errorByUrl = new Map();
  for (const err of lycheeErrors) {
    errorByUrl.set(err.url, err);
  }

  const handledUrls = new Set();
  const nextLines = [];
  let changed = false;

  // Match standalone resource bullets so prose paragraphs are never broken.
  const bulletRe = /^-\s+\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)(?:\s+by\s+[^|\r\n]+)?\s*$/;

  const targets = [];
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(bulletRe);
    if (!match) continue;

    const label = match[1].trim();
    const url = match[2].trim();
    if (!errorByUrl.has(url)) continue;

    const gh = parseGithubRepoUrl(url);
    if (!gh) continue;

    targets.push({ lineIndex: i, label, url, gh });
  }

  const checked = await runPool(targets, 4, async (target) => {
    const ghCheck = await checkGithubRepo(target.gh.owner, target.gh.repo);
    return { ...target, ghCheck };
  });

  const resultByLine = new Map();
  for (const item of checked) {
    resultByLine.set(item.lineIndex, item);
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const target = resultByLine.get(i);
    if (!target) {
      nextLines.push(line);
      continue;
    }

    const { label, url, gh, ghCheck } = target;
    if (ghCheck.status === 'not_found') {
      changed = true;
      handledUrls.add(url);
      state.removed.push({
        file: GUIDES_PATH,
        entry: label,
        url,
        reason: 'GitHub API confirmed 404',
      });
      continue;
    }

    if (
      ghCheck.status === 'ok' &&
      gh.isRepoRoot &&
      ghCheck.htmlUrl.toLowerCase() !== gh.canonicalRoot.toLowerCase()
    ) {
      nextLines.push(line.replace(`(${url})`, `(${ghCheck.htmlUrl})`));
      changed = true;
      handledUrls.add(url);
      state.replaced.push({
        file: GUIDES_PATH,
        entry: label,
        oldUrl: url,
        newUrl: ghCheck.htmlUrl,
        reason: 'Repository moved or renamed (check link label and author)',
      });
      continue;
    }

    nextLines.push(line);
  }

  for (const err of lycheeErrors) {
    if (!handledUrls.has(err.url)) {
      state.needsReview.push(toReviewItem(GUIDES_PATH, err));
    }
  }

  if (changed) {
    state.changedFiles.add(GUIDES_PATH);
    if (!dryRun) {
      fs.writeFileSync(fullPath, nextLines.join(eol), 'utf8');
    }
  }
}

function buildCommitTitle(state) {
  const deviceCount = state.replaced.filter((item) => item.file === DEVICES_PATH).length;
  const otherReplaceCount = state.replaced.length - deviceCount;
  const removalCount = state.removed.length;
  const brokenCount = otherReplaceCount + removalCount;

  const productNoun = deviceCount === 1 ? 'link' : 'links';
  const brokenNoun = brokenCount === 1 ? 'link' : 'links';

  if (deviceCount > 0 && brokenCount > 0) {
    const verb = removalCount > 0 ? 'remove' : 'update';
    return `docs(links): Replace dead product page ${productNoun} and ${verb} broken ${brokenNoun}`;
  }
  if (deviceCount > 0) {
    return `docs(devices): Replace dead product page ${productNoun}`;
  }
  if (removalCount > 0) {
    return `docs(links): Remove broken ${brokenNoun}`;
  }
  return `docs(links): Update broken ${brokenNoun}`;
}

function buildSummaryMarkdown(report, state, dryRun) {
  const out = [];
  out.push(dryRun ? '## Link check summary (dry run)' : '## Link check summary');
  out.push('');

  if (report) {
    out.push('| Metric | Count |');
    out.push('| :--- | ---: |');
    out.push(`| Total links | ${report.total ?? 0} |`);
    out.push(`| Successful | ${report.successful ?? 0} |`);
    out.push(`| Timeouts | ${report.timeouts ?? 0} |`);
    out.push(`| Excluded | ${report.excludes ?? 0} |`);
    out.push(`| Lychee errors | ${report.errors ?? 0} |`);
    out.push('');
  }

  if (state.replaced.length > 0) {
    out.push('### Replaced links');
    out.push('');
    out.push('| File | Entry | Old URL | New URL | Reason |');
    out.push('| :--- | :--- | :--- | :--- | :--- |');
    for (const item of state.replaced) {
      out.push(
        `| \`${item.file}\` | ${item.entry} | ${item.oldUrl} | ${item.newUrl} | ${item.reason} |`,
      );
    }
    out.push('');
  }

  if (state.removed.length > 0) {
    out.push('### Removed entries');
    out.push('');
    out.push('| File | Entry | URL | Reason |');
    out.push('| :--- | :--- | :--- | :--- |');
    for (const item of state.removed) {
      out.push(`| \`${item.file}\` | ${item.entry} | ${item.url} | ${item.reason} |`);
    }
    out.push('');
  }

  if (state.configWarnings.length > 0) {
    out.push('### Showcase config warnings');
    out.push('');
    out.push(
      'One or more removed entries match slugs in `website/src/data/showcase-config.json`. Update that file manually if needed:',
    );
    out.push('');
    for (const warn of state.configWarnings) {
      out.push(`- \`${warn.slug}\` (${warn.entry} in \`${warn.file}\`)`);
    }
    out.push('');
  }

  if (state.needsReview.length > 0) {
    out.push('### Needs manual review');
    out.push('');
    out.push('| File | URL | Status |');
    out.push('| :--- | :--- | :--- |');
    for (const item of state.needsReview) {
      out.push(`| \`${item.file}\` | ${item.url} | ${item.status} |`);
    }
    out.push('');
  }

  if (
    state.replaced.length === 0 &&
    state.removed.length === 0 &&
    state.needsReview.length === 0
  ) {
    out.push('All checked links passed with no changes needed.');
    out.push('');
  }

  return out.join('\n');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
  const checkGithubRepo = createGithubChecker(token);
  const checkPlayStoreUrl = createPlayStoreChecker();
  const showcaseSlugs = loadShowcaseConfigSlugs(opts.rootDir);

  let report = null;
  if (opts.reportPath && fs.existsSync(opts.reportPath)) {
    const rawReport = fs.readFileSync(opts.reportPath, 'utf8').replace(/^\uFEFF/, '');
    report = JSON.parse(rawReport);
  }

  const errorsByFile = new Map();
  const addError = (rawFile, entry) => {
    const rel = normalizeRelPath(rawFile, opts.rootDir);
    if (!errorsByFile.has(rel)) errorsByFile.set(rel, []);
    errorsByFile.get(rel).push(entry);
  };

  for (const [rawFile, entries] of Object.entries(report?.error_map ?? {})) {
    for (const entry of entries ?? []) addError(rawFile, entry);
  }
  for (const [rawFile, entries] of Object.entries(report?.timeout_map ?? {})) {
    for (const entry of entries ?? []) addError(rawFile, entry);
  }

  const suggestions = collectSuggestions(report, opts.rootDir);
  const state = {
    changedFiles: new Set(),
    replaced: [],
    removed: [],
    configWarnings: [],
    needsReview: [],
  };

  await processDevicesFile(
    opts.rootDir,
    errorsByFile.get(DEVICES_PATH) ?? [],
    suggestions,
    state,
    opts.dryRun,
  );
  errorsByFile.delete(DEVICES_PATH);

  for (const catalogPath of CATALOG_PATHS) {
    await processCatalogFile(
      opts.rootDir,
      catalogPath,
      errorsByFile.get(catalogPath) ?? [],
      checkGithubRepo,
      checkPlayStoreUrl,
      showcaseSlugs,
      state,
      opts.dryRun,
    );
    errorsByFile.delete(catalogPath);
  }

  await processGuidesFile(
    opts.rootDir,
    errorsByFile.get(GUIDES_PATH) ?? [],
    checkGithubRepo,
    state,
    opts.dryRun,
  );
  errorsByFile.delete(GUIDES_PATH);

  for (const [relPath, entries] of errorsByFile.entries()) {
    for (const entry of entries) {
      state.needsReview.push(toReviewItem(relPath, entry));
    }
  }

  state.needsReview = await filterResolvedReviewErrors(state.needsReview, token, checkPlayStoreUrl);

  const summary = buildSummaryMarkdown(report, state, opts.dryRun);
  if (opts.summaryPath) {
    fs.mkdirSync(path.dirname(path.resolve(opts.summaryPath)), { recursive: true });
    fs.writeFileSync(opts.summaryPath, summary, 'utf8');
  }
  process.stdout.write(summary);

  if (opts.statusPath) {
    fs.mkdirSync(path.dirname(path.resolve(opts.statusPath)), { recursive: true });
    fs.writeFileSync(
      opts.statusPath,
      JSON.stringify(
        {
          changedFiles: [...state.changedFiles],
          replacedCount: state.replaced.length,
          removedCount: state.removed.length,
          reviewCount: state.needsReview.length,
          commitTitle: buildCommitTitle(state),
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
