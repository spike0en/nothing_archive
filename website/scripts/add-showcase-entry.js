/**
 * Validates a community showcase submission, checks apps.md and projects.md
 * for duplicates and blank/placeholder data, and inserts the row sorted
 * alphabetically by display name.
 *
 * Usage:
 *   node website/scripts/add-showcase-entry.js --payload submission.json [--write]
 *   echo '{...}' | node website/scripts/add-showcase-entry.js --stdin [--write]
 *
 * Exit codes:
 *   0: inserted (or validated in dry-run)
 *   1: invalid/blank payload or target section not found
 *   2: duplicate URL or duplicate (name + developer) found
 */
const fs = require('node:fs');
const path = require('node:path');

const DOCS_DIR = path.join(__dirname, '..', 'docs');
const APPS_PATH = path.join(DOCS_DIR, 'apps.md');
const PROJECTS_PATH = path.join(DOCS_DIR, 'projects.md');

const ALLOWED_PLATFORMS = new Set(['Android', 'iOS', 'Windows', 'Linux', 'macOS', 'Web']);
const PLACEHOLDER_RE = /^(n\/?a|tbd|todo|none|null|test|testing|demo|sample|placeholder|app name|developer|desc|description|string)$/i;
const FORGE_HOSTS = new Set(['github.com', 'gitlab.com', 'codeberg.org']);
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

const FORBIDDEN_CATEGORIES = new Set(['ported apps']);
const SPAM_URL_RE = /(?:https?:\/\/|www\.)/i;
const REPEAT_CHAR_RE = /(.)\1{6,}/;

const PLATFORM_PATTERNS = {
  Windows: /\bwindows\b/i,
  Linux: /\blinux\b/i,
  macOS: /\bmac\s?os\b/i,
  Android: /\bandroid\b/i,
  iOS: /\b(?:ios|iphone|ipad)\b/i,
  Web: /\b(?:web-based|web app|online tool|browser extension|chrome extension|web portal)\b/i,
};

function isForgeUrl(raw) {
  try {
    const host = new URL(raw).hostname.toLowerCase().replace(/^www\./, '');
    return FORGE_HOSTS.has(host);
  } catch {
    return false;
  }
}

function isAppStoreUrl(raw) {
  try {
    const host = new URL(raw).hostname.toLowerCase().replace(/^www\./, '');
    return host === 'apps.apple.com';
  } catch {
    return false;
  }
}

function joinNaturalList(items) {
  if (items.length <= 1) return items[0] || '';
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`;
}

function hasSpamPattern(value) {
  const cleaned = sanitizeCell(value);
  return SPAM_URL_RE.test(cleaned) || REPEAT_CHAR_RE.test(cleaned);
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

function sanitizeUrl(value) {
  const trimmed = String(value || '').trim();
  let canonical = trimmed;
  try {
    canonical = new URL(trimmed).href;
  } catch {
    // Keep raw trimmed string when URL parsing fails.
  }
  return canonical.replace(/[\s()|<>{}[\]`]/g, (ch) => encodeURIComponent(ch));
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

function extractLinksFromRow(rowLine) {
  const links = [];
  const re = /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g;
  let m;
  while ((m = re.exec(rowLine)) !== null) {
    links.push({ label: m[1].trim(), url: m[2].trim(), normalized: normalizeUrl(m[2]) });
  }
  return links;
}

function extractRowName(rowLine) {
  const m = rowLine.match(/^\|\s*\[([^\]]+)\]/);
  return m ? m[1].trim() : rowLine.replace(/^\|/, '').trim();
}

function extractRowDeveloper(rowLine) {
  const cols = rowLine.replace(/^\|/, '').replace(/\|$/, '').split('|');
  return cols.length >= 2 ? cols[1].trim() : '';
}

function findDuplicateInCatalog(primaryUrl, repoUrl, iosUrl, name, developer) {
  const targets = [normalizeUrl(primaryUrl), normalizeUrl(repoUrl), normalizeUrl(iosUrl)].filter(Boolean);
  const targetName = normalizeName(name);
  const targetDev = normalizeName(developer);

  for (const [label, filePath] of [['apps.md', APPS_PATH], ['projects.md', PROJECTS_PATH]]) {
    if (!fs.existsSync(filePath)) continue;
    const content = fs.readFileSync(filePath, 'utf8');
    for (const line of content.split(/\r?\n/)) {
      if (!line.trim().startsWith('|')) continue;
      if (/^[\s|:-]+$/.test(line.trim())) continue;

      const links = extractLinksFromRow(line);
      for (const link of links) {
        if (link.normalized && targets.includes(link.normalized)) {
          return {
            code: 'DUPLICATE_URL',
            file: label,
            name: extractRowName(line) || link.label,
            url: link.url,
          };
        }
      }

      if (
        targetName.length >= 2 &&
        targetDev.length >= 2 &&
        normalizeName(extractRowName(line)) === targetName &&
        normalizeName(extractRowDeveloper(line)) === targetDev
      ) {
        return {
          code: 'DUPLICATE_ENTRY',
          file: label,
          name: extractRowName(line),
          developer: extractRowDeveloper(line),
        };
      }
    }
  }
  return null;
}

function slugify(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'entry';
}

function buildMarkdownRow(payload, colCount = 3) {
  const safeName = sanitizeCell(payload.name);
  const safeUrl = sanitizeUrl(payload.url);
  const safeDev = sanitizeCell(payload.developer);
  if (colCount === 2) {
    return `| [${safeName}](${safeUrl}) | ${safeDev} |`;
  }
  const rawDesc = sanitizeCell(payload.description);
  const iosSuffix = isValidPublicHttpUrl(payload.iosUrl) && isAppStoreUrl(payload.iosUrl) && !isAppStoreUrl(payload.url)
    ? ` ([iOS](${sanitizeUrl(payload.iosUrl)}))`
    : '';
  const repoSuffix = isValidPublicHttpUrl(payload.repoUrl) && !isForgeUrl(payload.url)
    ? ` ([Repo](${sanitizeUrl(payload.repoUrl)}))`
    : '';
  const hasLinks = Boolean(iosSuffix || repoSuffix);

  if (payload.source === 'apps') {
    const body = hasLinks
      ? `${rawDesc.replace(/[.!?]+$/, '')}${rawDesc ? '.' : ''}${iosSuffix}${repoSuffix}`
      : rawDesc;
    return `| [${safeName}](${safeUrl}) | ${safeDev} | ${body} |`;
  }

  const platforms = payload.platforms.map((p) => sanitizeCell(p)).filter(Boolean);
  const missing = platforms.filter((p) => {
    const pattern = PLATFORM_PATTERNS[p];
    return pattern ? !pattern.test(rawDesc) : false;
  });
  const desktopMobile = missing.filter((p) => p !== 'Web');
  const needsWeb = missing.includes('Web');
  const cleanDesc = rawDesc.replace(/[.!?]+$/, '');

  let descBody = rawDesc;
  if (desktopMobile.length > 0 && needsWeb) {
    descBody = `${cleanDesc} for ${joinNaturalList(desktopMobile)}. Web-based.`;
  } else if (desktopMobile.length > 0) {
    descBody = `${cleanDesc} for ${joinNaturalList(desktopMobile)}.`;
  } else if (needsWeb) {
    descBody = `${cleanDesc}. Web-based.`;
  } else if (hasLinks) {
    descBody = `${cleanDesc}.`;
  }

  return `| [${safeName}](${safeUrl}) | ${safeDev} | ${descBody}${iosSuffix}${repoSuffix} |`;
}

function findTableRange(lines, category, subCategory) {
  const catTarget = String(category || '').trim().toLowerCase();
  const subTarget = String(subCategory || '').trim().toLowerCase();

  let catStart = -1;
  let catEnd = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith('## ')) {
      const heading = trimmed.slice(3).trim().toLowerCase();
      if (catStart === -1 && heading === catTarget) {
        catStart = i;
      } else if (catStart !== -1) {
        catEnd = i;
        break;
      }
    }
  }
  if (catStart === -1) {
    throw new Error(`Category heading "## ${category}" not found.`);
  }

  let sectionStart = catStart;
  let sectionEnd = catEnd;
  if (subTarget && subTarget !== 'none') {
    let foundSub = -1;
    for (let i = catStart + 1; i < catEnd; i++) {
      const trimmed = lines[i].trim();
      if (trimmed.startsWith('### ')) {
        const heading = trimmed.slice(4).trim().toLowerCase();
        if (foundSub === -1 && heading === subTarget) {
          foundSub = i;
        } else if (foundSub !== -1) {
          sectionEnd = i;
          break;
        }
      }
    }
    if (foundSub === -1) {
      throw new Error(`Subcategory heading "### ${subCategory}" not found under "## ${category}".`);
    }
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

  let sepIdx = -1;
  for (let i = sectionStart + 1; i < sectionEnd; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith('|') && /^[\s|:-]+$/.test(trimmed) && trimmed.includes('-')) {
      sepIdx = i;
      break;
    }
  }
  if (sepIdx === -1) {
    throw new Error(`No Markdown table found under "${category}"${subCategory ? ` / "${subCategory}"` : ''}.`);
  }

  const colCount = lines[sepIdx]
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .filter((c) => c.trim().length > 0).length;

  const dataStart = sepIdx + 1;
  let dataEnd = dataStart;
  while (dataEnd < sectionEnd && lines[dataEnd].trim().startsWith('|')) {
    dataEnd++;
  }
  return { dataStart, dataEnd, colCount };
}

function readPayloadFromArgs(argv) {
  if (argv.includes('--stdin')) {
    return JSON.parse(fs.readFileSync(0, 'utf8'));
  }
  const idx = argv.indexOf('--payload');
  if (idx === -1 || !argv[idx + 1]) {
    throw new Error('Provide --payload <file.json> or --stdin.');
  }
  return JSON.parse(fs.readFileSync(argv[idx + 1], 'utf8'));
}

function fail(error, code = 1) {
  console.error(JSON.stringify({ ok: false, error }));
  process.exit(code);
}

function main() {
  const argv = process.argv.slice(2);
  const shouldWrite = argv.includes('--write');

  let payload;
  try {
    payload = readPayloadFromArgs(argv);
  } catch (err) {
    fail(err.message);
  }

  const source = payload.source === 'projects' ? 'projects' : payload.source === 'apps' ? 'apps' : '';
  if (!source) fail('source must be "apps" or "projects".');

  const name = sanitizeCell(payload.name);
  const developer = sanitizeCell(payload.developer);
  const description = sanitizeCell(payload.description);
  const url = String(payload.url || '').trim();
  const repoUrl = String(payload.repoUrl || '').trim();
  const iosUrl = String(payload.iosUrl || '').trim();
  const category = sanitizeCell(payload.category);
  const subCategory = sanitizeCell(payload.subCategory);
  const platforms = Array.isArray(payload.platforms)
    ? [...new Set(payload.platforms.map((p) => sanitizeCell(p)).filter((p) => ALLOWED_PLATFORMS.has(p)))]
    : [];

  if (!hasMeaningfulText(name, 2) || name.length > 80) fail('name must be 2 to 80 characters and not a placeholder.');
  if (!hasMeaningfulText(developer, 2) || developer.length > 80) fail('developer must be 2 to 80 characters and not a placeholder.');
  if (hasSpamPattern(name) || hasSpamPattern(developer)) fail('name and developer cannot contain URLs or repeated spam characters.');
  if (!isValidPublicHttpUrl(url)) fail('url must be a valid public http or https URL.');
  if (repoUrl && !isValidPublicHttpUrl(repoUrl)) fail('repoUrl must be a valid public http or https URL.');
  if (iosUrl && (!isValidPublicHttpUrl(iosUrl) || !isAppStoreUrl(iosUrl))) fail('iosUrl must be a valid apps.apple.com URL.');
  if (!category) fail('category is required.');
  if (FORBIDDEN_CATEGORIES.has(category.toLowerCase())) fail('this category does not accept automated submissions.');

  const targetPath = source === 'apps' ? APPS_PATH : PROJECTS_PATH;
  const targetRelPath = source === 'apps' ? 'website/docs/apps.md' : 'website/docs/projects.md';
  const raw = fs.readFileSync(targetPath, 'utf8');
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const lines = raw.split(/\r?\n/);

  let range;
  try {
    range = findTableRange(lines, category, subCategory);
  } catch (err) {
    fail(err.message);
  }

  if (range.colCount !== 2) {
    if (!hasMeaningfulText(description, 10) || description.length > 360) fail('description must contain at least 10 alphanumeric characters (max 360).');
    if (hasSpamPattern(description)) fail('description cannot contain raw URLs or repeated spam characters.');
    if (source === 'projects' && platforms.length === 0) fail('at least one valid platform is required for project entries.');
  }

  const duplicate = findDuplicateInCatalog(url, repoUrl, iosUrl, name, developer);
  if (duplicate) {
    console.error(JSON.stringify({ ok: false, code: duplicate.code, duplicate }));
    process.exit(2);
  }

  const newRow = buildMarkdownRow({ source, name, developer, description, url, repoUrl, iosUrl, platforms }, range.colCount);
  const existingRows = lines.slice(range.dataStart, range.dataEnd);

  let insertOffset = existingRows.length;
  for (let i = 0; i < existingRows.length; i++) {
    const existingName = extractRowName(existingRows[i]);
    if (name.localeCompare(existingName, 'en', { sensitivity: 'base' }) < 0) {
      insertOffset = i;
      break;
    }
  }

  const insertLineIndex = range.dataStart + insertOffset;
  lines.splice(insertLineIndex, 0, newRow);

  if (shouldWrite) {
    fs.writeFileSync(targetPath, lines.join(eol));
  }

  console.log(JSON.stringify({
    ok: true,
    written: shouldWrite,
    file: targetRelPath,
    slug: slugify(name),
    name,
    category,
    subCategory,
    line: insertLineIndex + 1,
    row: newRow,
  }));
}

main();
