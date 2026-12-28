/**
 * Prebuild script fetching GitHub repository data (contributors, releases,
 * commits, stats) and caching static fallback JSON files in src/data/.
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const OUT_DIR = path.join(__dirname, '..', 'src', 'data');
const GITHUB_CACHE_FILES = [
  'contributors.json',
  'releases.json',
  'commits.json',
  'repo-stats.json',
];
const SHOWCASE_ITEMS_FILE = path.join(OUT_DIR, 'showcase-items.json');
const DEFAULT_PREFETCH_TTL_MS = 60 * 60 * 1000;

function parsePrefetchTtlMs() {
  const raw = process.env.PREFETCH_TTL_MS;
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_PREFETCH_TTL_MS;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_PREFETCH_TTL_MS;
}

function isCacheFresh(ttlMs) {
  if (!fs.existsSync(SHOWCASE_ITEMS_FILE)) {
    return false;
  }
  const now = Date.now();
  return GITHUB_CACHE_FILES.every((fileName) => {
    const filePath = path.join(OUT_DIR, fileName);
    try {
      const stats = fs.statSync(filePath);
      return now - stats.mtimeMs < ttlMs;
    } catch {
      return false;
    }
  });
}

// GitHub API auth: use token from environment if available (CI), otherwise unauthenticated
const AUTH_TOKEN = process.env.GITHUB_TOKEN || '';

function isBotAccount(login, name, type) {
  const cleanLogin = String(login || '').trim().toLowerCase();
  const cleanName = String(name || '').trim().toLowerCase();
  return (
    type === 'Bot' ||
    cleanLogin.endsWith('[bot]') ||
    cleanName.endsWith('[bot]') ||
    cleanLogin === 'copilot' ||
    cleanName === 'copilot'
  );
}

function parseCoAuthorEntries(fullMessage, primaryAuthor) {
  if (!fullMessage) return [];
  const coAuthorRegex = /Co-authored-by:\s*(.+?)\s*<([^>]+)>/gi;
  const entries = [];
  const seen = new Set();
  let match;
  while ((match = coAuthorRegex.exec(fullMessage)) !== null) {
    const name = match[1].trim();
    const email = match[2].trim();
    const noreplyMatch = email.match(/^(?:(\d+)\+)?([A-Za-z0-9-]+)@users\.noreply\.github\.com$/i);
    const userId = noreplyMatch && noreplyMatch[1] ? parseInt(noreplyMatch[1], 10) : null;
    const login = noreplyMatch ? noreplyMatch[2] : undefined;
    if (!name || isBotAccount(login, name)) continue;
    const dedupeKey = (login || name).toLowerCase();
    if (name === primaryAuthor || seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    entries.push({ name, login, userId });
  }
  return entries;
}

function collectGitCoAuthors() {
  const byKey = new Map();
  try {
    const log = execFileSync('git', ['--no-pager', 'log', '--format=%B'], {
      cwd: path.join(__dirname, '..', '..'),
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
    });
    const re = /Co-authored-by:\s*(.+?)\s*<(?:\s*(\d+)\+)?([A-Za-z0-9-]+)@users\.noreply\.github\.com\s*>/gi;
    let match;
    while ((match = re.exec(log)) !== null) {
      const name = match[1].trim();
      const userId = match[2] ? parseInt(match[2], 10) : null;
      const login = match[3].trim();
      if (!login || isBotAccount(login, name)) continue;
      const key = userId ? `id:${userId}` : `login:${login.toLowerCase()}`;
      const prev = byKey.get(key);
      if (prev) {
        prev.count += 1;
      } else {
        byKey.set(key, { login, name, userId, count: 1 });
      }
    }
  } catch (e) {
    console.warn(`[contributors] Skipped git co-author scan: ${e.message}`);
  }
  return Array.from(byKey.values());
}

/** Shared HTTPS GET with optional bearer auth and JSON parsing. */
async function fetchJSON(urlPath) {
  const headers = { 'User-Agent': 'Nothing-Archive-Build' };
  if (AUTH_TOKEN) {
    headers['Authorization'] = `Bearer ${AUTH_TOKEN}`;
  }
  const url = urlPath.startsWith('http') ? urlPath : `https://api.github.com${urlPath}`;
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  const data = await res.json();
  const link = res.headers.get('link') || '';
  return { data, headers: { link }, status: res.status };
}

/**
 * Writes data to a JSON file. On failure, preserves any existing file.
 * If no file exists at all, writes the provided fallback.
 */
function safeWrite(filePath, data, label) {
  try {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
    const count = Array.isArray(data) ? `${data.length} items` : 'object';
    console.log(`[${label}] Wrote ${count}.`);
  } catch (e) {
    console.warn(`[${label}] Write failed: ${e.message}`);
  }
}

function writeFallback(filePath, fallback, label) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, JSON.stringify(fallback, null, 2));
    console.warn(`[${label}] No cached file found, wrote empty fallback.`);
  } else {
    console.log(`[${label}] Keeping previously fetched data.`);
  }
}

/**
 * Compiles contributors into a static JSON fallback file.
 * Pulls profile names, avatars, and URLs for core team members, branding,
 * and top contributors. If a core member is missing from the top-100 list,
 * fetches their profile directly from the GitHub user endpoint.
 */
async function fetchContributors() {
  const filePath = path.join(OUT_DIR, 'contributors.json');
  const label = 'contributors';

  // Load existing name and URL mappings to reduce network calls and preserve custom links
  const existingNames = {};
  const existingHtmlUrls = {};
  try {
    if (fs.existsSync(filePath)) {
      const existing = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (Array.isArray(existing)) {
        for (const c of existing) {
          if (c.login && c.name) {
            existingNames[c.login] = c.name;
          }
          if (c.login && c.html_url) {
            existingHtmlUrls[c.login] = c.html_url;
          }
        }
      }
    }
  } catch (e) {
    console.warn(`[${label}] Failed to load existing names: ${e.message}`);
  }

  try {
    const { data } = await fetchJSON('/repos/spike0en/nothing_archive/contributors?per_page=100');

    const metadataPath = path.join(OUT_DIR, 'contributor-metadata.json');
    let coreLogins = [];
    let keyLogins = [];
    let brandingLogin = '';
    let customUrls = {};
    let customNames = {};
    let customAvatars = {};
    try {
      if (fs.existsSync(metadataPath)) {
        const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
        const leadLogins = metadata.lead ? [metadata.lead] : [];
        const foundationalLogins = metadata.foundational || [];
        keyLogins = metadata.key || [];
        coreLogins = metadata.core || [...leadLogins, ...foundationalLogins];
        brandingLogin = metadata.branding?.login || '';
        customUrls = metadata.customUrls || {};
        customNames = metadata.customNames || {};
        customAvatars = metadata.customAvatars || {};
      }
    } catch (e) {
      console.warn(`[${label}] Failed to read contributor-metadata.json: ${e.message}`);
    }

    const loginsToResolve = new Set();
    coreLogins.forEach(login => loginsToResolve.add(login));
    keyLogins.forEach(login => loginsToResolve.add(login));

    if (brandingLogin) {
      loginsToResolve.add(brandingLogin);
    }

    for (const c of data) {
      if (c && c.login && !isBotAccount(c.login, c.name, c.type)) {
        loginsToResolve.add(c.login);
      }
    }

    const contributors = [];
    for (const login of loginsToResolve) {
      const apiContrib = data.find(c => c.login === login);

      let name = customNames[login] || existingNames[login];
      let avatar_url = customAvatars[login] || (apiContrib ? apiContrib.avatar_url : '');
      let html_url = customUrls[login] || `https://github.com/spike0en/nothing_archive/commits?author=${login}`;
      let contributions = apiContrib ? apiContrib.contributions : 0;

      // Profile details are only queried when avatar_url is missing from the list
      if (!avatar_url) {
        try {
          const userProfile = await fetchJSON(`/users/${login}`);
          name = name || userProfile.data?.name || login;
          avatar_url = avatar_url || userProfile.data?.avatar_url || '';
        } catch (err) {
          console.warn(`[${label}] Failed to fetch profile details for ${login}: ${err.message}`);
          name = name || login;
        }
      } else if (!name) {
        name = login;
      }

      contributors.push({
        login,
        name,
        avatar_url,
        html_url,
        contributions,
      });
    }

    const knownLogins = new Set(contributors.map((c) => c.login.toLowerCase()));
    const knownIds = new Set(data.map((c) => c && c.id).filter(Boolean));
    for (const entry of collectGitCoAuthors()) {
      if (knownLogins.has(entry.login.toLowerCase())) continue;
      if (entry.userId && knownIds.has(entry.userId)) continue;

      let resolvedLogin = entry.login;
      let name = customNames[resolvedLogin] || existingNames[resolvedLogin] || entry.name;
      let avatar_url = customAvatars[resolvedLogin] || '';
      let isHumanUser = true;

      try {
        const userProfile = await fetchJSON(`/users/${entry.login}`);
        const profile = userProfile.data;
        if (!profile || profile.type !== 'User' || isBotAccount(profile.login, profile.name, profile.type)) {
          isHumanUser = false;
        } else if (profile.id && knownIds.has(profile.id)) {
          isHumanUser = false;
        } else {
          resolvedLogin = profile.login || resolvedLogin;
          name = customNames[resolvedLogin] || existingNames[resolvedLogin] || profile.name || entry.name || resolvedLogin;
          avatar_url = customAvatars[resolvedLogin] || profile.avatar_url || avatar_url;
          if (profile.id) knownIds.add(profile.id);
        }
      } catch (err) {
        console.warn(`[${label}] Failed to fetch co-author profile for ${entry.login}: ${err.message}`);
      }

      if (!isHumanUser || knownLogins.has(resolvedLogin.toLowerCase())) continue;
      knownLogins.add(resolvedLogin.toLowerCase());
      contributors.push({
        login: resolvedLogin,
        name: name || resolvedLogin,
        avatar_url: avatar_url || `https://github.com/${resolvedLogin}.png?size=96`,
        html_url: customUrls[resolvedLogin] || `https://github.com/${resolvedLogin}`,
        contributions: entry.count,
      });
    }

    safeWrite(filePath, contributors, label);
  } catch (e) {
    console.warn(`[${label}] Fetch failed: ${e.message}`);
    writeFallback(filePath, [], label);
  }
}

async function fetchReleases() {
  const filePath = path.join(OUT_DIR, 'releases.json');
  const label = 'releases';
  try {
    const { data: rawReleases, headers } = await fetchJSON('/repos/spike0en/nothing_archive/releases?per_page=100');

    let totalCount = rawReleases.length;

    // Parse Link header to calculate total count across all pages
    const linkHeader = headers['link'] || '';
    if (linkHeader) {
      const lastPageMatch = linkHeader.match(/<[^>]*[?&]page=(\d+)[^>]*>;\s*rel="last"/);
      if (lastPageMatch) {
        const lastPage = parseInt(lastPageMatch[1], 10);
        if (lastPage > 1) {
          try {
            const { data: lastPageReleases } = await fetchJSON(
              `/repos/spike0en/nothing_archive/releases?per_page=100&page=${lastPage}`
            );
            totalCount = (lastPage - 1) * 100 + lastPageReleases.length;
          } catch {
            console.warn(`[${label}] Last page fetch failed, using first-page count.`);
          }
        }
      }
    }

    const releases = rawReleases.map((item) => {
      const tagName = item.tag_name || '';
      const parts = tagName.split('_');
      let codename = 'Archive';
      let version = tagName;
      if (parts.length > 1) {
        codename = parts[0];
        version = parts.slice(1).join('_');
      }
      const downloads = item.assets
        ? item.assets.reduce((sum, asset) => sum + (asset.download_count || 0), 0)
        : 0;

      return {
        id: item.id,
        tagName,
        codename,
        version,
        name: item.name || tagName,
        publishedAt: item.published_at || new Date().toISOString(),
        htmlUrl: item.html_url || '',
        downloads,
      };
    });

    safeWrite(filePath, { releases, totalCount }, label);
  } catch (e) {
    console.warn(`[${label}] Fetch failed: ${e.message}`);
    writeFallback(filePath, { releases: [], totalCount: 0 }, label);
  }
}

async function fetchCommits() {
  const filePath = path.join(OUT_DIR, 'commits.json');
  const metadataPath = path.join(OUT_DIR, 'contributor-metadata.json');
  const label = 'commits';
  try {
    let customAvatars = {};
    if (fs.existsSync(metadataPath)) {
      try {
        const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
        customAvatars = metadata.customAvatars || {};
      } catch (e) {
        console.warn(`[${label}] Failed to parse contributor metadata: ${e.message}`);
      }
    }

    const { data: rawCommits } = await fetchJSON('/repos/spike0en/nothing_archive/commits?per_page=100');

    const commits = rawCommits.map((item) => {
      const fullMessage = item.commit.message || '';
      const rawAuthor = item.commit.author?.name || item.author?.login || 'Contributor';
      const rawLogin = item.author?.login || undefined;
      const coAuthorEntries = parseCoAuthorEntries(fullMessage, rawAuthor);
      const isPrimaryBot = isBotAccount(rawLogin, rawAuthor, item.author?.type);

      let author = rawAuthor;
      let authorLogin = rawLogin;
      let authorAvatar =
        (authorLogin && customAvatars[authorLogin]) ||
        customAvatars[author] ||
        item.author?.avatar_url ||
        (authorLogin ? `https://github.com/${authorLogin}.png?size=40` : undefined);
      let coAuthors = coAuthorEntries.map((entry) => entry.name);

      if (isPrimaryBot && coAuthorEntries.length > 0) {
        const leadCoAuthor = coAuthorEntries[0];
        author = leadCoAuthor.name;
        authorLogin = leadCoAuthor.login;
        authorAvatar =
          (authorLogin && customAvatars[authorLogin]) ||
          customAvatars[author] ||
          (authorLogin ? `https://github.com/${authorLogin}.png?size=40` : undefined);
        coAuthors = coAuthorEntries.slice(1).map((entry) => entry.name);
      }

      return {
        sha: item.sha.substring(0, 7),
        author,
        authorLogin,
        authorAvatar,
        coAuthors,
        // Committer date preserves chronological ordering when author dates are altered or rebased.
        date: item.commit.committer?.date || item.commit.author?.date || new Date().toISOString(),
        message: fullMessage.split('\n')[0] || 'Code updates',
      };
    });

    safeWrite(filePath, commits, label);
  } catch (e) {
    console.warn(`[${label}] Fetch failed: ${e.message}`);
    writeFallback(filePath, [], label);
  }
}

async function fetchRepoStats() {
  const filePath = path.join(OUT_DIR, 'repo-stats.json');
  const label = 'repo-stats';
  try {
    const { data } = await fetchJSON('/repos/spike0en/nothing_archive');
    const stats = {
      stars: data.stargazers_count || 0,
      forks: data.forks_count || 0,
    };
    safeWrite(filePath, stats, label);
  } catch (e) {
    console.warn(`[${label}] Fetch failed: ${e.message}`);
    writeFallback(filePath, { stars: 0, forks: 0 }, label);
  }
}

async function main() {
  if (process.env.SKIP_PREFETCH === '1') {
    console.log('[prefetch] SKIP_PREFETCH=1 set: skipping prefetch.');
    return;
  }

  const args = new Set(process.argv.slice(2));
  const offlineMode = args.has('--offline');
  const ifStaleMode = args.has('--if-stale');
  const isCI = Boolean(process.env.CI) && process.env.CI !== '0' && process.env.CI !== 'false';
  const ttlMs = parsePrefetchTtlMs();
  const useFreshCache = !offlineMode && ifStaleMode && !isCI && isCacheFresh(ttlMs);
  const skipNetwork = offlineMode || useFreshCache;

  if (offlineMode) {
    console.log('[prefetch] Offline mode: skipping GitHub API calls and app icon downloads.');
  } else if (useFreshCache) {
    console.log(`[prefetch] Cache is fresh (TTL ${ttlMs}ms): skipping GitHub API calls and app icon downloads.`);
  } else {
    if (!AUTH_TOKEN) {
      console.warn('[prefetch] No GITHUB_TOKEN found: running unauthenticated (60 req/hour limit).');
    } else {
      console.log('[prefetch] Using GITHUB_TOKEN for authenticated requests.');
    }

    await Promise.allSettled([
      fetchContributors(),
      fetchReleases(),
      fetchCommits(),
      fetchRepoStats(),
    ]);
  }

  try {
    // Run pure local parsers in-process to avoid spawning three child Node runtimes.
    require(path.join(__dirname, 'parse-devices.js'));
    require(path.join(__dirname, 'parse-firmware.js'));
    require(path.join(__dirname, 'parse-changelogs.js'));
    const showcaseArgs = [path.join(__dirname, 'parse-showcase.js')];
    if (skipNetwork) {
      showcaseArgs.push('--offline');
    }
    execFileSync(process.execPath, showcaseArgs, { stdio: 'inherit' });
  } catch (e) {
    console.error(`[prefetch] local parsers failed: ${e.message}`);
    process.exit(1);
  }

  // Cache app update icons locally to avoid hotlinking and CORS/ORB blocking
  if (!skipNetwork) {
    try {
      const appUpdatesPath = path.join(__dirname, '..', 'src', 'data', 'app_updates.json');
      const iconsDir = path.join(__dirname, '..', 'static', 'img', 'apps');
      if (fs.existsSync(appUpdatesPath)) {
        fs.mkdirSync(iconsDir, { recursive: true });
        const apps = JSON.parse(fs.readFileSync(appUpdatesPath, 'utf8'));
        for (const [pkg, item] of Object.entries(apps)) {
          const destWebp = path.join(iconsDir, `${pkg}.webp`);
          const destPng = path.join(iconsDir, `${pkg}.png`);
          if (!fs.existsSync(destWebp) && !fs.existsSync(destPng) && item.iconUrl) {
            const res = await fetch(item.iconUrl, {
              headers: { 'User-Agent': 'Mozilla/5.0' },
              signal: AbortSignal.timeout(5000),
            });
            const contentType = (res.headers.get('content-type') || '').toLowerCase();
            const ext = contentType.includes('image/webp')
              ? '.webp'
              : contentType.includes('image/png')
                ? '.png'
                : '';
            if (res.ok && ext) {
              const buf = Buffer.from(await res.arrayBuffer());
              fs.writeFileSync(path.join(iconsDir, `${pkg}${ext}`), buf);
            }
          }
        }
      }
    } catch {
      // Non-fatal if offline; component falls back to iconUrl
    }
  }

  // Auto-sync root CONTRIBUTING.md to website/docs/contributing.md with Docusaurus frontmatter
  const rootContrib = path.join(__dirname, '..', '..', 'CONTRIBUTING.md');
  const docContrib = path.join(__dirname, '..', 'docs', 'contributing.md');
  if (fs.existsSync(rootContrib)) {
    const frontmatter = `---\nsidebar_position: 2\ntitle: Contributing\ndescription: Guidelines for contributing documentation, showcase entries, and code maintenance.\n---\n\n`;
    const nextContent = frontmatter + fs.readFileSync(rootContrib, 'utf8');
    const prevContent = fs.existsSync(docContrib) ? fs.readFileSync(docContrib, 'utf8') : null;
    if (prevContent !== nextContent) {
      fs.writeFileSync(docContrib, nextContent);
    }
  }

  console.log('[prefetch] Done.');
}

main();
