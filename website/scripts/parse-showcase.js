/**
 * Prebuild data script extracting showcase apps and projects from markdown docs,
 * scraping Play Store icons, resolving GitHub avatars, and writing showcase-items.json.
 */

const fs = require('fs');
const path = require('path');
const https = require('https');

const DOCS_DIR = path.join(__dirname, '..', 'docs');
const childProcess = require('node:child_process');
const OUT_FILE = path.join(__dirname, '..', 'src', 'data', 'showcase-items.json');
const ICONS_CACHE_FILE = path.join(__dirname, '..', 'src', 'data', 'showcase-icons-cache.json');
const PRICING_CACHE_FILE = path.join(__dirname, '..', 'src', 'data', 'showcase-pricing-cache.json');
const REPOS_CACHE_FILE = path.join(__dirname, '..', 'src', 'data', 'showcase-repos-cache.json');
const CONFIG_FILE = path.join(__dirname, '..', 'src', 'data', 'showcase-config.json');
const REPO_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const GH_AVATAR_RECHECK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const STALE_THRESHOLD_MS = 18 * 30 * 24 * 60 * 60 * 1000;
const FETCH_CONCURRENCY = 12;
const REPO_META_BATCH_SIZE = 25;

function loadReposCache() {
  if (!fs.existsSync(REPOS_CACHE_FILE)) return {};
  try {
    return JSON.parse(fs.readFileSync(REPOS_CACHE_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function saveReposCache(cache) {
  fs.mkdirSync(path.dirname(REPOS_CACHE_FILE), { recursive: true });
  fs.writeFileSync(REPOS_CACHE_FILE, JSON.stringify(cache, null, 2));
}

function extractGitHubRepoSlug(githubUrl) {
  if (!githubUrl) return null;
  const m = githubUrl.match(/github\.com\/([a-zA-Z0-9_-]+)\/([a-zA-Z0-9._-]+)/i);
  if (!m) return null;
  const repo = m[2].replace(/\.git$/i, '').replace(/\/.*$/, '');
  if (!m[1] || !repo) return null;
  return `${m[1]}/${repo}`;
}

function collectAddedDates() {
  const map = new Map();
  try {
    const out = childProcess.execSync(
      'git log --reverse --format=COMMIT:%cI --unified=0 -p -- docs/apps.md docs/projects.md',
      { cwd: path.join(__dirname, '..'), encoding: 'utf8', maxBuffer: 25 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    let currentDate = '';
    for (const line of out.split(/\r?\n/)) {
      if (line.startsWith('COMMIT:')) {
        currentDate = line.slice(7, 17);
        continue;
      }
      if (!currentDate || !line.startsWith('+|')) continue;
      const cellMatch = line.match(/^\+\|\s*\[([^\]]+)\]\(([^)]+)\)/);
      if (cellMatch) {
        const key = slugify(cellMatch[1]);
        if (key && !map.has(key)) {
          map.set(key, currentDate);
        }
      }
    }
  } catch {
    // Environments without git history omit addedAt sorting gracefully.
  }
  return map;
}

async function resolveCanonicalGithubAvatar(owner) {
  const sourceUrl = `https://github.com/${owner}.png?size=80`;
  try {
    const res = await fetch(sourceUrl, { method: 'HEAD', redirect: 'follow', signal: AbortSignal.timeout(4000) });
    if (res.status === 404) return { status: 'missing' };
    if (!res.ok) return { status: 'error' };
    if (res.url && res.url.includes('avatars.githubusercontent.com')) {
      return { status: 'ok', url: res.url };
    }
    return { status: 'ok', url: sourceUrl };
  } catch {
    return { status: 'error' };
  }
}

async function fetchGithubRepoMeta(repoSlug, token) {
  const headers = { 'User-Agent': 'Nothing-Archive-Build', Accept: 'application/vnd.github+json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`https://api.github.com/repos/${repoSlug}`, {
    headers,
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) return null;
  const data = await res.json();
  const pushedMs = data.pushed_at ? new Date(data.pushed_at).getTime() : 0;
  const rawSpdx = data.license?.spdx_id;
  return {
    stars: typeof data.stargazers_count === 'number' ? data.stargazers_count : 0,
    license: rawSpdx && rawSpdx !== 'NOASSERTION' ? rawSpdx : undefined,
    archived: Boolean(data.archived),
    stale: pushedMs > 0 ? Date.now() - pushedMs > STALE_THRESHOLD_MS : false,
    fetchedAt: Date.now(),
  };
}

// Curated editorial configuration for spotlight slugs, platform overrides, and category overrides
const showcaseConfig = fs.existsSync(CONFIG_FILE) ? JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) : {};
const FEATURED_SLUGS = new Set(showcaseConfig.featuredSlugs || []);
const PROJECT_PLATFORM_OVERRIDES = showcaseConfig.platformOverrides || {};
const CATEGORY_OVERRIDES = showcaseConfig.categoryOverrides || {};
const ICON_OVERRIDES = showcaseConfig.iconOverrides || {};

/** Loads cached app pricing metadata from disk. */
function loadPricingCache() {
  if (fs.existsSync(PRICING_CACHE_FILE)) {
    try {
      return JSON.parse(fs.readFileSync(PRICING_CACHE_FILE, 'utf8'));
    } catch {
      return {};
    }
  }
  return {};
}

/** Persists the updated pricing cache to disk. */
function savePricingCache(cache) {
  fs.mkdirSync(path.dirname(PRICING_CACHE_FILE), { recursive: true });
  fs.writeFileSync(PRICING_CACHE_FILE, JSON.stringify(cache, null, 2));
}

function parsePlayStorePriceFromHtml(data) {
  const priceMatch = data.match(/itemprop="price"\s+content="([^"]+)"/);
  const schemaPrice = data.match(/"@type":"Offer","price":"([^"]+)"/);
  const jsonPrice = data.match(/"price":"([\d.]+)"/);
  let val = priceMatch ? priceMatch[1] : (schemaPrice ? schemaPrice[1] : (jsonPrice ? jsonPrice[1] : null));

  if (!val || val === '0' || val.toLowerCase() === 'free') {
    const buyMatch = data.match(/aria-label="[^"]*Buy[^"]*([^\s"]+[\d.,]+|[\d.,]+\s*[^\s"]+)/);
    if (buyMatch) {
      val = buyMatch[1];
    }
  }

  if (val && val !== '0' && val.toLowerCase() !== 'free') {
    return { found: true, priceInfo: { isPaid: true, price: val } };
  }
  return { found: Boolean(val), priceInfo: { isPaid: false, price: 'Free' } };
}

/** Fetches pricing metadata from Google Play with regional fallbacks. */
function fetchPlayStorePrice(packageId, regions = ['', 'GB', 'IN', 'DE', 'US']) {
  return new Promise((resolve) => {
    let idx = 0;

    function tryNextRegion() {
      if (idx >= regions.length) {
        return resolve({ isPaid: false, price: 'Free' });
      }
      const gl = regions[idx++];
      const url = `https://play.google.com/store/apps/details?id=${packageId}&hl=en` + (gl ? `&gl=${gl}` : '');
      const req = https.get(
        url,
        {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
            'Accept-Language': 'en-GB,en-US,en;q=0.9',
          },
        },
        (res) => {
          if (res.statusCode === 404) {
            // Drain the 404 body so the socket returns to the pool immediately.
            res.resume();
            return tryNextRegion();
          }
          let data = '';
          res.on('data', (chunk) => (data += chunk));
          res.on('end', () => {
            resolve(parsePlayStorePriceFromHtml(data).priceInfo);
          });
        }
      );
      req.on('error', () => tryNextRegion());
      req.setTimeout(4000, () => {
        req.destroy();
        tryNextRegion();
      });
    }

    tryNextRegion();
  });
}

/** Loads cached icon URLs from disk. */
function loadIconsCache() {
  if (fs.existsSync(ICONS_CACHE_FILE)) {
    try {
      return JSON.parse(fs.readFileSync(ICONS_CACHE_FILE, 'utf8'));
    } catch {
      return {};
    }
  }
  return {};
}

/** Persists the updated icon URL cache to disk. */
function saveIconsCache(cache) {
  fs.mkdirSync(path.dirname(ICONS_CACHE_FILE), { recursive: true });
  fs.writeFileSync(ICONS_CACHE_FILE, JSON.stringify(cache, null, 2));
}

/** Normalizes a Play Store image URL to a crisp 128px icon without blur/crop params. */
function normalizePlayStoreIconUrl(rawUrl) {
  if (!rawUrl) return null;
  const base = rawUrl.split('=')[0];
  return `${base}=s128`;
}

function parsePlayStoreIconFromHtml(data) {
  const iconImg = data.match(/<img[^>]+alt=["']Icon image["'][^>]+src=["']([^"']+)["']/i)
    || data.match(/<img[^>]+src=["']([^"']+)["'][^>]+alt=["']Icon image["']/i);
  if (iconImg && iconImg[1]) {
    return normalizePlayStoreIconUrl(iconImg[1]);
  }
  const ogImg = data.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)
    || data.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
  if (ogImg && ogImg[1] && ogImg[1].includes('play-lh.googleusercontent.com')) {
    return normalizePlayStoreIconUrl(ogImg[1]);
  }
  const fallbackMatch = data.match(/https:\/\/play-lh\.googleusercontent\.com\/(?:pcsb\/)?[A-Za-z0-9_-]+/);
  return fallbackMatch ? normalizePlayStoreIconUrl(fallbackMatch[0]) : null;
}

// Share one Play Store GET between icon and price parsers.
async function fetchPlayStoreListing(packageId) {
  const url = `https://play.google.com/store/apps/details?id=${packageId}&hl=en`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Accept-Language': 'en-US,en;q=0.9',
        },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        if (res.status === 429 || res.status >= 500) continue;
        return { status: res.status, html: null };
      }
      return { status: res.status, html: await res.text() };
    } catch {
    }
  }
  return { status: 0, html: null };
}

/** Scrapes the primary extension icon image URL from a Chrome Web Store listing. */
function fetchChromeWebStoreIcon(url) {
  return new Promise((resolve) => {
    const req = https.get(
      url,
      {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Accept-Language': 'en-US,en;q=0.9',
        },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          const metaMatch = data.match(/<meta[^>]+(?:property|name|itemprop)=["'](?:og:image|image|twitter:image)["'][^>]+content=["']([^"']+)["']/i);
          if (metaMatch && metaMatch[1]) {
            return resolve(metaMatch[1]);
          }
          const imgMatch = data.match(/https:\/\/(?:lh3|lh4|lh5|lh6)\.googleusercontent\.com\/[a-zA-Z0-9_\-=]+/);
          if (imgMatch) {
            return resolve(imgMatch[0]);
          }
          resolve(null);
        });
      }
    );
    req.on('error', () => resolve(null));
    req.setTimeout(5000, () => {
      req.destroy();
      resolve(null);
    });
  });
}

/** Returns the Google favicon service URL only when it resolves with HTTP 200. */
async function fetchGoogleFavicon(url) {
  try {
    const hostname = new URL(url).hostname;
    const faviconUrl = `https://www.google.com/s2/favicons?domain=${hostname}&sz=128`;
    const res = await fetch(faviconUrl, { method: 'HEAD', signal: AbortSignal.timeout(3000) });
    return res.ok ? faviconUrl : null;
  } catch {
    return null;
  }
}

/**
 * Resolves the highest quality icon or logo available for a generic web URL.
 * Checks Apple Touch Icon, OpenGraph preview image, and favicons with Google favicon fallback.
 */
async function fetchWebIcon(url) {
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      },
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return await fetchGoogleFavicon(url);
    const html = await res.text();

    const appleMatch = html.match(/<link[^>]+rel=(["'])(?:apple-touch-icon|apple-touch-icon-precomposed)\1[^>]+href=(["'])((?:(?!\2).)+)\2/i)
      || html.match(/<link[^>]+href=(["'])((?:(?!\1).)+)\1[^>]+rel=(["'])(?:apple-touch-icon|apple-touch-icon-precomposed)\3/i);
    if (appleMatch) {
      const href = appleMatch[3] || appleMatch[2];
      if (href) return new URL(href, url).href;
    }

    const ogMatch = html.match(/<meta[^>]+(?:property|name)=(["'])(?:og:image|twitter:image)\1[^>]+content=(["'])((?:(?!\2).)+)\2/i)
      || html.match(/<meta[^>]+content=(["'])((?:(?!\1).)+)\1[^>]+(?:property|name)=(["'])(?:og:image|twitter:image)\3/i);
    if (ogMatch) {
      const ogUrl = (ogMatch[3] || ogMatch[2] || '').trim();
      if (ogUrl && !ogUrl.includes('screenshot') && !ogUrl.endsWith('.mp4')) {
        return new URL(ogUrl, url).href;
      }
    }

    const iconMatch = html.match(/<link[^>]+rel=(["'])(?:shortcut icon|icon)\1[^>]+href=(["'])((?:(?!\2).)+)\2/i)
      || html.match(/<link[^>]+href=(["'])((?:(?!\1).)+)\1[^>]+rel=(["'])(?:shortcut icon|icon)\3/i);
    if (iconMatch) {
      const href = iconMatch[3] || iconMatch[2];
      if (href) return new URL(href, url).href;
    }

    return await fetchGoogleFavicon(url);
  } catch {
    return await fetchGoogleFavicon(url);
  }
}

/** Extracts text and URL components from inline markdown link syntax [Text](Url). */
function parseMarkdownLink(text) {
  const match = text.match(/\[(.*?)\]\((.*?)\)/);
  if (match) {
    return { text: match[1].trim(), url: match[2].trim() };
  }
  return { text: text.trim(), url: null };
}

/** Strips raw markdown link syntax and repository annotations from description text. */
function sanitizeDescription(desc) {
  if (!desc) return '';
  let clean = desc.replace(/\[(.*?)\]\((.*?)\)/g, '$1');
  clean = clean.replace(/\(?\s*\[?Repo\]?\s*\)?/gi, '');
  clean = clean.replace(/\s+/g, ' ').replace(/\s*\(\s*\)/g, '').trim();
  return clean;
}

/** Converts a text string into a URL-friendly lowercase kebab-case slug identifier. */
function slugify(text) {
  return (text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** Splits composite developer attribution string into individual trimmed developer names. */
function parseDevelopers(devString) {
  if (!devString) return [];
  return devString
    .split(/\s*&\s*|\s*,\s*|\s+and\s+|\s*\/\s*/i)
    .map((d) => d.trim())
    .filter(Boolean);
}

/**
 * Resolves target operating systems based on text heuristics, package links, and explicit overrides.
 */
function resolvePlatformOS(combinedText, mainUrl, source, slug, links = {}) {
  if (PROJECT_PLATFORM_OVERRIDES[slug]) {
    return PROJECT_PLATFORM_OVERRIDES[slug];
  }

  const text = combinedText.toLowerCase();
  const osList = [];

  const isAndroid = mainUrl?.includes('play.google.com') ||
                    (source === 'apps' && !mainUrl?.includes('apps.apple.com')) ||
                    /\b(?:android|apk|play store|phone\s*\([0-9a-z\s+]+\)|cmf phone|magisk|ksu|kernelsu|xposed|lsposed|kwgt|termux|systemui|essential space|logkit|root module|root modules)\b/i.test(text) ||
                    text.includes('root modules');

  const isWindows = /\b(?:windows|rainmeter|vs\s*code|win11|win10)\b|\.exe\b/i.test(text);
  const isLinux = /\b(?:linux|kde|arch|ubuntu|kde plasma|ruri|gnome|gtk4|gtk|sddm|cosmic|fedora)\b/i.test(text);
  const isMacOS = /\b(?:macos|mac os|apple silicon|alfred workflow)\b/i.test(text);
  const isIOS = mainUrl?.includes('apps.apple.com') ||
                Boolean(links.appStore) ||
                /\b(?:iphone|ipad|apple watch|apple shortcuts|siri shortcut)\b/i.test(text);
  const isWeb = mainUrl?.includes('github.io') ||
                mainUrl?.includes('vercel.app') ||
                mainUrl?.includes('pages.dev') ||
                mainUrl?.includes('chromewebstore.google.com') ||
                mainUrl?.includes('nothing.wiki') ||
                mainUrl?.includes('nothingarchive.tech') ||
                /\b(?:web-based|web app|online tool|browser extension|chrome extension|new tab|web portal)\b/i.test(text);

  if (isAndroid) osList.push('android');
  if (isWindows) osList.push('windows');
  if (isLinux) osList.push('linux');
  if (isMacOS) osList.push('macos');
  if (isIOS) osList.push('ios');
  if (isWeb) osList.push('web');

  if (osList.length === 0) {
    if (source === 'apps') osList.push('android');
    else osList.push('web');
  }

  return osList;
}

/**
 * Parses markdown table entries from docs/apps.md or docs/projects.md.
 * Extracts structural hierarchy from H2 (broad category), H3 (subcategory), and H4 headings.
 */
function parseDocFile(fileName, source) {
  const filePath = path.join(DOCS_DIR, fileName);
  if (!fs.existsSync(filePath)) return [];

  const content = fs.readFileSync(filePath, 'utf8');
  const lines = content.split(/\r?\n/);
  const items = [];

  let currentH2 = '';
  let currentH3 = '';
  let currentH4 = '';
  let inTable = false;
  let headers = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();

    if (line.startsWith('## ')) {
      currentH2 = line.replace(/^##\s+/, '').trim();
      currentH3 = '';
      currentH4 = '';
      inTable = false;
      continue;
    }
    if (line.startsWith('### ')) {
      currentH3 = line.replace(/^###\s+/, '').trim();
      currentH4 = '';
      inTable = false;
      continue;
    }
    if (line.startsWith('#### ')) {
      currentH4 = line.replace(/^####\s+/, '').trim();
      inTable = false;
      continue;
    }

    if (line.startsWith('|') && line.endsWith('|')) {
      const cells = line.split('|').map(c => c.trim()).filter((_, idx, arr) => idx > 0 && idx < arr.length - 1);
      
      // Header separator row validation
      if (cells.every(c => /^:?-+:?$/.test(c))) {
        inTable = true;
        continue;
      }

      if (!inTable) {
        headers = cells.map(c => c.toLowerCase());
        continue;
      }

      // Process table row entries
      if (cells.length >= 2) {
        let titleCell = cells[0];
        let devCell = cells[1];
        let compatCell = '';
        let descCell = '';
        let customMainUrl = null;

        if (headers[0] === 'developer' && (headers[1] === 'sources' || headers[1] === 'source')) {
          const devParsed = parseMarkdownLink(cells[0]);
          devCell = devParsed.text;
          titleCell = `Nothing OS Ported Apps (${devParsed.text})`;
          descCell = `Unofficial Nothing OS app ports and resources maintained by ${devParsed.text}.`;
          
          const linkMatches = [...cells[1].matchAll(/\[(.*?)\]\((.*?)\)/g)];
          if (linkMatches.length > 0) {
            customMainUrl = linkMatches[0][2];
          }
        } else if (cells.length >= 4) {
          compatCell = cells[2];
          descCell = cells[3];
        } else if (cells.length === 3) {
          descCell = cells[2];
        } else if (cells.length === 2 && (headers.includes('developer') || headers.includes('app'))) {
          titleCell = cells[0];
          devCell = cells[1];
          descCell = `${currentH3 || currentH2} pack for Nothing OS`;
        }

        const projectLink = parseMarkdownLink(titleCell);
        const devLink = parseMarkdownLink(devCell);

        const title = (headers[0] === 'developer' && headers[1] === 'sources')
          ? titleCell
          : projectLink.text.replace(/^\[|\]$/g, '').trim();

        if (!title || title.toLowerCase() === 'project' || title.toLowerCase() === 'app') continue;

        const mainUrl = customMainUrl || projectLink.url;
        const description = sanitizeDescription(descCell) || `${currentH3 || currentH2} for the Nothing ecosystem.`;
        const combinedText = `${title} ${description} ${compatCell} ${currentH4} ${currentH3} ${currentH2} ${fileName}`;

        // Build hierarchical taxonomy identifiers
        const category = currentH2 || 'General';
        const categoryKey = slugify(category);

        const hasSubCategory = Boolean(currentH3);
        const subCategory = currentH3 || category;
        // Scoped key prevents collision between identical subcategories across distinct H2 parents
        const subCategoryKey = hasSubCategory ? `${categoryKey}--${slugify(currentH3)}` : categoryKey;

        const hasSubSubCategory = Boolean(currentH4);
        const subSubCategory = currentH4 || undefined;
        const subSubCategoryKey = hasSubSubCategory ? `${subCategoryKey}--${slugify(currentH4)}` : undefined;

        const categoryHierarchy = [currentH2, currentH3, currentH4].filter(Boolean);

        const slug = slugify(title);

        const links = {};
        let platform = 'other';
        if (mainUrl) {
          if (mainUrl.includes('play.google.com')) {
            links.playStore = mainUrl;
            platform = 'playStore';
          } else if (mainUrl.includes('apps.apple.com')) {
            links.appStore = mainUrl;
            platform = 'appStore';
          } else if (mainUrl.includes('github.com')) {
            links.github = mainUrl;
            platform = 'github';
          } else {
            links.website = mainUrl;
            platform = 'web';
          }
        }

        const appStoreMatch = descCell.match(/\[(?:iOS|App Store|Apple)\]\((https:\/\/apps\.apple\.com\/[^\s)]+)\)/i);
        if (appStoreMatch && appStoreMatch[1]) {
          links.appStore = appStoreMatch[1];
        }

        const repoMatch = descCell.match(/\[Repo\]\((.*?)\)/i);
        if (repoMatch && repoMatch[1]) {
          links.github = repoMatch[1];
        }

        const platformOS = resolvePlatformOS(combinedText, mainUrl, source, slug, links);
        links.docs = `/docs/${path.basename(fileName, '.md')}`;

        const isFeatured = FEATURED_SLUGS.has(slug);

        items.push({
          id: `${source}-${slug}`,
          slug,
          title,
          developer: devLink.text || 'Community Developer',
          developerUrl: devLink.url || undefined,
          description,
          source,
          category,
          categoryKey,
          subCategory,
          subCategoryKey,
          hasDistinctSubCategory: hasSubCategory,
          subSubCategory,
          subSubCategoryKey,
          categoryHierarchy,
          platformOS,
          platform,
          links,
          featured: isFeatured,
        });
      }
    } else {
      inTable = false;
    }
  }

  return items;
}

/** Builds a two-tier category hierarchy (H2 categories and nested H3 subcategories) with counts. */
function buildDynamicCategoryHierarchy(items) {
  function getCategoriesForList(list) {
    const categoryOrder = [];
    const categoryMap = new Map();

    for (const item of list) {
      const catKey = item.categoryKey;
      if (!categoryMap.has(catKey)) {
        categoryOrder.push(catKey);
        categoryMap.set(catKey, {
          id: catKey,
          label: item.category,
          count: 0,
          subCategoryOrder: [],
          subCategoryMap: new Map(),
        });
      }

      const catEntry = categoryMap.get(catKey);
      catEntry.count += 1;

      // Group subcategories only when an explicit H3 was present in document source
      if (item.hasDistinctSubCategory) {
        const subKey = item.subCategoryKey;
        if (!catEntry.subCategoryMap.has(subKey)) {
          catEntry.subCategoryOrder.push(subKey);
          catEntry.subCategoryMap.set(subKey, {
            id: subKey,
            label: item.subCategory,
            count: 0,
            categoryKey: catKey,
          });
        }
        const subEntry = catEntry.subCategoryMap.get(subKey);
        subEntry.count += 1;
      }
    }

    const categories = [];

    for (const catKey of categoryOrder) {
      const catData = categoryMap.get(catKey);
      const subCategories = catData.subCategoryOrder.map((subKey) => catData.subCategoryMap.get(subKey));

      categories.push({
        id: catData.id,
        label: catData.label,
        count: catData.count,
        subCategories,
      });
    }

    return categories;
  }

  const appsList = items.filter(i => i.source === 'apps');
  const projectsList = items.filter(i => i.source === 'projects');

  return {
    all: getCategoriesForList(items),
    apps: getCategoriesForList(appsList),
    projects: getCategoriesForList(projectsList),
  };
}

async function runWithConcurrency(items, limit, worker) {
  let nextIndex = 0;
  const workerCount = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      await worker(items[idx], idx);
    }
  }));
}

async function main() {
  const offlineMode = process.argv.includes('--offline') || process.env.SHOWCASE_OFFLINE === '1';
  console.log(`[parse-showcase] Dynamically extracting items from docs/apps.md and docs/projects.md${offlineMode ? ' (offline mode)' : ''}...`);

  const appItems = parseDocFile('apps.md', 'apps');
  const projectItems = parseDocFile('projects.md', 'projects');

  const iconsCache = loadIconsCache();
  let iconsFetchedCount = 0;
  const pricingCache = loadPricingCache();
  let pricingFetchedCount = 0;

  const allParsedItems = [...appItems, ...projectItems];

  // Resolve github.com/<owner>.png redirects at build time so showcase cards avoid 302 hops.
  if (!offlineMode) {
    const uncachedOwners = new Set();
    for (const item of allParsedItems) {
      const githubUrl = item.links.github;
      if (!item.links.playStore && !item.links.appStore && githubUrl && !ICON_OVERRIDES[item.slug]) {
        const m = githubUrl.match(/github\.com\/([a-zA-Z0-9_-]+)/);
        if (m && m[1]) {
          const ownerLower = m[1].toLowerCase();
          const ghKey = `gh_${ownerLower}`;
          const ghCheckedKey = `gh_checked_${ownerLower}`;
          const cachedVal = iconsCache[ghKey];
          const checkedAt = iconsCache[ghCheckedKey];
          const isUnresolvedGhUrl = typeof cachedVal === 'string' && cachedVal.includes('github.com/');
          const checkedRecently = typeof checkedAt === 'number' && Date.now() - checkedAt < GH_AVATAR_RECHECK_TTL_MS;
          if (!Object.hasOwn(iconsCache, ghKey) || (isUnresolvedGhUrl && !checkedRecently)) {
            uncachedOwners.add(m[1]);
          }
        }
      }
    }
    const ownersList = [...uncachedOwners];
    for (let i = 0; i < ownersList.length; i += 20) {
      await Promise.all(ownersList.slice(i, i + 20).map(async (owner) => {
        const ownerLower = owner.toLowerCase();
        const ghKey = `gh_${ownerLower}`;
        const ghCheckedKey = `gh_checked_${ownerLower}`;
        const resolved = await resolveCanonicalGithubAvatar(owner);
        if (resolved.status === 'ok') {
          iconsCache[ghKey] = resolved.url;
          // Track checked time so github.com URLs that do not redirect avoid re-HEADing every build.
          if (resolved.url.includes('github.com/')) {
            iconsCache[ghCheckedKey] = Date.now();
          } else {
            delete iconsCache[ghCheckedKey];
          }
          iconsFetchedCount++;
        } else if (resolved.status === 'missing' && !Object.hasOwn(iconsCache, ghKey)) {
          iconsCache[ghKey] = null;
          delete iconsCache[ghCheckedKey];
          iconsFetchedCount++;
        }
      }));
    }
  }

  const playStoreTasks = new Map();
  const cwsTasks = new Map();
  const webTasks = new Map();
  const itemFetchRefs = [];

  for (const item of allParsedItems) {
    const playStoreUrl = item.links.playStore;
    const appStoreUrl = item.links.appStore;
    const githubUrl = item.links.github;
    const webUrl = item.links.website;

    if (ICON_OVERRIDES[item.slug]) {
      item.iconUrl = ICON_OVERRIDES[item.slug];
    } else if (playStoreUrl) {
      const match = playStoreUrl.match(/id=([a-zA-Z0-9._]+)/);
      if (match && match[1]) {
        const pkgId = match[1];
        let needIcon = false;
        let needPrice = false;

        if (iconsCache[pkgId]) {
          // Normalize stale cached URLs too, not only freshly fetched icons.
          const normalized = normalizePlayStoreIconUrl(iconsCache[pkgId]);
          if (normalized && normalized !== iconsCache[pkgId]) {
            iconsCache[pkgId] = normalized;
            iconsFetchedCount++;
          }
          item.iconUrl = normalized || iconsCache[pkgId];
        } else if (!offlineMode) {
          needIcon = true;
        }

        if (pricingCache[pkgId]) {
          item.isPaid = pricingCache[pkgId].isPaid || false;
          if (pricingCache[pkgId].price) item.price = pricingCache[pkgId].price;
        } else if (!offlineMode) {
          needPrice = true;
        }

        if (needIcon || needPrice) {
          let task = playStoreTasks.get(pkgId);
          if (!task) {
            task = { pkgId, needIcon: false, needPrice: false, iconUrl: null, priceInfo: null };
            playStoreTasks.set(pkgId, task);
          }
          if (needIcon) task.needIcon = true;
          if (needPrice) task.needPrice = true;
          itemFetchRefs.push({ type: 'playStore', item, task, needIcon, needPrice });
        }
      }
    } else if (appStoreUrl) {
      const match = appStoreUrl.match(/id(\d+)/);
      if (match && match[1]) {
        const aid = match[1];
        if (pricingCache[aid]) {
          item.isPaid = pricingCache[aid].isPaid || false;
          if (pricingCache[aid].price) item.price = pricingCache[aid].price;
        }
      }
    } else if (webUrl && (webUrl.includes('chromewebstore.google.com') || webUrl.includes('chrome.google.com'))) {
      const extMatch = webUrl.match(/\/([a-z]{32})(?:\?|$|\/)/i);
      const extKey = extMatch ? `cws_${extMatch[1]}` : item.slug;
      if (iconsCache[extKey]) {
        item.iconUrl = iconsCache[extKey];
      } else if (!offlineMode) {
        let task = cwsTasks.get(extKey);
        if (!task) {
          task = { extKey, url: webUrl, iconUrl: null };
          cwsTasks.set(extKey, task);
        }
        itemFetchRefs.push({ type: 'cws', item, task });
      } else {
        item.iconUrl = 'https://www.google.com/s2/favicons?domain=chromewebstore.google.com&sz=128';
      }
    } else if (githubUrl) {
      const match = githubUrl.match(/github\.com\/([a-zA-Z0-9_-]+)/);
      if (match && match[1]) {
        const owner = match[1];
        const ghKey = `gh_${owner.toLowerCase()}`;
        if (Object.hasOwn(iconsCache, ghKey)) {
          if (iconsCache[ghKey]) {
            item.iconUrl = iconsCache[ghKey];
          }
        } else {
          item.iconUrl = `https://github.com/${owner}.png?size=80`;
        }
      }
      if (!item.iconUrl && webUrl) {
        const cacheKey = `web_${item.slug}`;
        if (Object.hasOwn(iconsCache, cacheKey)) {
          if (iconsCache[cacheKey]) {
            item.iconUrl = iconsCache[cacheKey];
          }
        } else if (!offlineMode) {
          let task = webTasks.get(cacheKey);
          if (!task) {
            task = { cacheKey, url: webUrl, iconUrl: null };
            webTasks.set(cacheKey, task);
          }
          itemFetchRefs.push({ type: 'web', item, task });
        }
      }
    } else if (webUrl) {
      const cacheKey = `web_${item.slug}`;
      if (Object.hasOwn(iconsCache, cacheKey)) {
        if (iconsCache[cacheKey]) {
          item.iconUrl = iconsCache[cacheKey];
        }
      } else if (!offlineMode) {
        let task = webTasks.get(cacheKey);
        if (!task) {
          task = { cacheKey, url: webUrl, iconUrl: null };
          webTasks.set(cacheKey, task);
        }
        itemFetchRefs.push({ type: 'web', item, task });
      }
    }
  }

  const fetchJobs = [
    ...Array.from(playStoreTasks.values(), (task) => async () => {
      const listing = await fetchPlayStoreListing(task.pkgId);
      if (task.needIcon && listing.html) {
        task.iconUrl = parsePlayStoreIconFromHtml(listing.html);
      }
      if (task.needPrice) {
        if (listing.html) {
          const parsed = parsePlayStorePriceFromHtml(listing.html);
          if (parsed.found) {
            task.priceInfo = parsed.priceInfo;
            return;
          }
        }
        task.priceInfo = await fetchPlayStorePrice(task.pkgId, ['GB', 'IN', 'DE', 'US']);
      }
    }),
    ...Array.from(cwsTasks.values(), (task) => async () => {
      task.iconUrl = await fetchChromeWebStoreIcon(task.url);
    }),
    ...Array.from(webTasks.values(), (task) => async () => {
      task.iconUrl = await fetchWebIcon(task.url);
    }),
  ];

  if (fetchJobs.length > 0) {
    await runWithConcurrency(fetchJobs, FETCH_CONCURRENCY, (job) => job());
  }

  // Apply cache writes in original item order to keep JSON output deterministic.
  for (const ref of itemFetchRefs) {
    if (ref.type === 'playStore') {
      const { item, task, needIcon, needPrice } = ref;
      if (needIcon && task.iconUrl) {
        if (!iconsCache[task.pkgId]) {
          iconsCache[task.pkgId] = task.iconUrl;
          iconsFetchedCount++;
        }
        item.iconUrl = iconsCache[task.pkgId];
      }
      if (needPrice && task.priceInfo) {
        if (!pricingCache[task.pkgId]) {
          pricingCache[task.pkgId] = {
            isPaid: task.priceInfo.isPaid,
            price: task.priceInfo.price,
            store: 'Google Play',
            title: item.title,
          };
          pricingFetchedCount++;
        }
        item.isPaid = pricingCache[task.pkgId].isPaid || false;
        if (pricingCache[task.pkgId].price) item.price = pricingCache[task.pkgId].price;
      }
    } else if (ref.type === 'cws') {
      const { item, task } = ref;
      if (task.iconUrl) {
        if (!iconsCache[task.extKey]) {
          iconsCache[task.extKey] = task.iconUrl;
          iconsFetchedCount++;
        }
        item.iconUrl = iconsCache[task.extKey];
      } else {
        item.iconUrl = 'https://www.google.com/s2/favicons?domain=chromewebstore.google.com&sz=128';
      }
    } else if (ref.type === 'web') {
      const { item, task } = ref;
      if (!Object.hasOwn(iconsCache, task.cacheKey)) {
        iconsCache[task.cacheKey] = task.iconUrl || null;
        iconsFetchedCount++;
      }
      if (iconsCache[task.cacheKey]) {
        item.iconUrl = iconsCache[task.cacheKey];
      }
    }
  }

  if (iconsFetchedCount > 0) {
    saveIconsCache(iconsCache);
    console.log(`[parse-showcase] Fetched ${iconsFetchedCount} new Play Store app icons.`);
  }

  if (pricingFetchedCount > 0) {
    savePricingCache(pricingCache);
    console.log(`[parse-showcase] Fetched ${pricingFetchedCount} new Play Store pricing records.`);
  }

  const uniqueItemsMap = new Map();
  const uniqueItems = [];
  const usedSlugs = new Set();

  function getProjectKey(item) {
    const url = item.links.playStore || item.links.github || item.links.appStore || item.links.website || '';
    if (url) {
      return `${item.source}::url::${url.toLowerCase().trim().replace(/\/+$/, '')}`;
    }
    return `${item.source}::name::${item.slug}::${slugify(item.developer || '')}`;
  }

  for (const item of [...appItems, ...projectItems]) {
    const key = getProjectKey(item);
    if (!uniqueItemsMap.has(key)) {
      let slug = item.slug;
      if (usedSlugs.has(slug)) {
        const devSlug = slugify(item.developer || '');
        slug = devSlug ? `${item.slug}-${devSlug}` : `${item.slug}-2`;
        let counter = 2;
        while (usedSlugs.has(slug)) {
          slug = `${item.slug}-${devSlug || 'item'}-${counter++}`;
        }
      }
      usedSlugs.add(slug);
      item.slug = slug;
      item.id = `${item.source}-${slug}`;

      const explicitOverrides = CATEGORY_OVERRIDES[item.slug] || [];
      item.categoryKeys = Array.from(new Set([item.categoryKey, ...explicitOverrides]));
      item.subCategoryKeys = [item.subCategoryKey];
      uniqueItemsMap.set(key, item);
      uniqueItems.push(item);
    } else {
      const existing = uniqueItemsMap.get(key);
      if (!existing.categoryKeys.includes(item.categoryKey)) {
        existing.categoryKeys.push(item.categoryKey);
      }
      if (item.subCategoryKey && !existing.subCategoryKeys.includes(item.subCategoryKey)) {
        existing.subCategoryKeys.push(item.subCategoryKey);
      }
    }
  }

  const addedDates = offlineMode ? new Map() : collectAddedDates();
  const reposCache = loadReposCache();
  const ghToken = process.env.GITHUB_TOKEN || '';
  let reposFetched = 0;

  if (ghToken && !offlineMode) {
    const repoSlugs = new Set();
    for (const item of uniqueItems) {
      const slug = extractGitHubRepoSlug(item.links.github);
      if (!slug) continue;
      const cached = reposCache[slug.toLowerCase()];
      if (!cached || Date.now() - (cached.fetchedAt || 0) > REPO_CACHE_TTL_MS) {
        repoSlugs.add(slug);
      }
    }
    const slugList = [...repoSlugs];
    for (let i = 0; i < slugList.length; i += REPO_META_BATCH_SIZE) {
      await Promise.all(slugList.slice(i, i + REPO_META_BATCH_SIZE).map(async (slug) => {
        try {
          const meta = await fetchGithubRepoMeta(slug, ghToken);
          if (meta) {
            reposCache[slug.toLowerCase()] = meta;
            reposFetched++;
          }
        } catch {
          // Leave existing cached metadata intact on transient failures.
        }
      }));
    }
    if (reposFetched > 0) {
      saveReposCache(reposCache);
      console.log(`[parse-showcase] Updated metadata for ${reposFetched} GitHub repositories.`);
    }
  }

  const allItems = [];
  for (const item of uniqueItems) {
    const { hasDistinctSubCategory: _unusedHasSub, categoryHierarchy: _unusedHierarchy, ...compactItem } = item;
    const addedAt = addedDates.get(item.slug);
    if (addedAt) {
      compactItem.addedAt = addedAt;
    }
    const repoSlug = extractGitHubRepoSlug(item.links.github);
    const repoMeta = repoSlug ? reposCache[repoSlug.toLowerCase()] : null;
    if (repoMeta) {
      compactItem.stars = repoMeta.stars;
      if (repoMeta.license) compactItem.license = repoMeta.license;
      if (repoMeta.archived) compactItem.archived = true;
      if (repoMeta.stale && !repoMeta.archived) compactItem.stale = true;
    }
    allItems.push(compactItem);
  }

  // Generate structured category hierarchy directly from parsed Markdown headings
  const categories = buildDynamicCategoryHierarchy(uniqueItems);

  const payload = {
    items: allItems,
    categories,
  };

  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, JSON.stringify(payload));

  console.log(`[parse-showcase] Success: Wrote ${allItems.length} items with hierarchical categories to showcase-items.json.`);
}

main();
