/**
 * Prebuild script parsing the device catalog in devices.md and colors in
 * device-colors.json into src/data/devices-metadata.json.
 */

const fs = require('fs');
const path = require('path');

const DEVICES_MD_PATH = path.join(__dirname, '..', 'docs', 'devices.md');
const COLORS_JSON_PATH = path.join(__dirname, '..', 'src', 'data', 'device-colors.json');
const OUT_JSON_PATH = path.join(__dirname, '..', 'src', 'data', 'devices-metadata.json');
const OUT_ACCESSORIES_JSON_PATH = path.join(__dirname, '..', 'src', 'data', 'accessories-metadata.json');
const CHANGELOGS_DIR = path.join(__dirname, '..', 'docs', 'changelogs');

/** Extracts device names from a markdown column (parses links or slash-separated names). */
function parseNames(columnVal) {
  const links = [];
  const regex = /\[([^\]]+)\]\([^)]+\)/g;
  let match;
  while ((match = regex.exec(columnVal)) !== null) {
    links.push(match[1].trim());
  }
  if (links.length > 0) {
    return links;
  }
  return columnVal.split('/').map(s => s.trim());
}

/** Parses codenames and excludes the trailing internal Pokemon codename if multiple exist. */
function parseCodenames(columnVal) {
  const parts = columnVal.split('/').map(p => p.trim());
  if (parts.length > 1) {
    return parts.slice(0, -1).map(p => p.toLowerCase());
  }
  return parts.map(p => p.toLowerCase());
}

/** Categorizes a device name into series 'b', 'a', or 'number'. */
function getSeries(name) {
  const cleanName = name.toLowerCase();
  if (cleanName.includes('lite') || /\([0-9]+b\)/.test(cleanName)) {
    return 'b';
  }
  if (/\([0-9]+a\)/.test(cleanName)) {
    return 'a';
  }
  return 'number';
}

/**
 * Resolves the display name for a specific changelog folder from candidate names.
 * Matches suffix tags (pro, plus, lite) or defaults based on directory presence.
 */
function resolveDeviceName(folder, names, rowCodenames, changelogsDir) {
  if (names.length === 1) return names[0];

  const folderLower = folder.toLowerCase();
  if (folderLower.includes('pro')) {
    const match = names.find(n => n.toLowerCase().includes('pro'));
    if (match) return match;
  }
  if (folderLower.includes('plus')) {
    const match = names.find(n => n.toLowerCase().includes('plus'));
    if (match) return match;
  }
  if (folderLower.includes('lite')) {
    const match = names.find(n => n.toLowerCase().includes('lite'));
    if (match) return match;
  }

  // Check if other folders exist for other codenames in this row
  const otherCodenames = rowCodenames.filter(c => c !== folderLower);
  const otherFoldersExist = otherCodenames.some(c => fs.existsSync(path.join(changelogsDir, c)));
  
  if (!otherFoldersExist) {
    let joined = names.join(' / ');
    return joined.replace(/\/ Phone \(/g, '/ (');
  }

  const match = names.find(n => !n.toLowerCase().includes('pro') && !n.toLowerCase().includes('plus') && !n.toLowerCase().includes('lite'));
  return match || names[0];
}

/** Formats a codename using original markdown casing when available (e.g. PacmanPro). */
function capitalizeCodename(codename, originalCodenames) {
  const match = originalCodenames.find(c => c.toLowerCase() === codename.toLowerCase());
  return match ? match.trim() : codename.charAt(0).toUpperCase() + codename.slice(1);
}

/** Synchronously parses devices.md, merges colors, and writes devices-metadata.json. */
function parseDevices() {
  console.log('[parse-devices] Reading devices.md and device-colors.json...');
  
  if (!fs.existsSync(DEVICES_MD_PATH)) {
    console.error(`[parse-devices] Error: devices.md not found at ${DEVICES_MD_PATH}`);
    process.exit(1);
  }

  const content = fs.readFileSync(DEVICES_MD_PATH, 'utf-8');
  const lines = content.split('\n');

  let currentBrand = 'Nothing';
  let currentSection = '';
  const parsedRows = [];
  const accessoriesMetadata = {};
  let accessoryOrder = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('## Nothing')) {
      currentBrand = 'Nothing';
      currentSection = '';
    } else if (trimmed.startsWith('## CMF by Nothing')) {
      currentBrand = 'CMF';
      currentSection = '';
    } else if (trimmed.startsWith('### Phones')) {
      currentSection = 'phones';
    } else if (trimmed.startsWith('### Audio') || trimmed.startsWith('### Watches')) {
      currentSection = 'accessories';
    } else if (trimmed.startsWith('##') || trimmed.startsWith('###')) {
      currentSection = '';
    }

    if (currentSection === 'phones' && trimmed.startsWith('|') && trimmed.split('|').length >= 6) {
      const cols = trimmed.split('|').map(c => c.trim());
      if (cols[1].toLowerCase().includes('device') || cols[1].includes('---')) {
        continue;
      }

      const parts = cols[1].split(/<br\s*\/?>/i);
      const namePart = parts[0].trim();
      const codenamePartRaw = parts[1] ? parts[1].trim() : '';
      const codenamePartClean = codenamePartRaw.replace(/<\/?[^>]+(>|$)/g, "").trim();

      const names = parseNames(namePart);
      const codenames = parseCodenames(codenamePartClean);
      const releaseDate = cols[3].trim();
      const originalCodenamesList = codenamePartClean.split('/').map(c => c.trim());

      parsedRows.push({
        names,
        codenames,
        releaseDate,
        brand: currentBrand,
        originalCodenamesList
      });
    } else if (currentSection === 'accessories' && trimmed.startsWith('|') && trimmed.split('|').length >= 5) {
      const cols = trimmed.split('|').map(c => c.trim());
      if (cols[1].toLowerCase().includes('device') || cols[1].includes('---') || cols[2].toLowerCase() === 'model') {
        continue;
      }

      const modelIds = cols[2]
        .split('/')
        .map(m => m.replace(/<\/?[^>]+(>|$)/g, '').trim().toUpperCase())
        .filter(Boolean);
      const releaseDate = cols[3].trim();
      const parsedTimestamp = new Date(releaseDate).getTime();
      const timestamp = Number.isNaN(parsedTimestamp) ? 0 : parsedTimestamp;
      const order = accessoryOrder++;

      for (const modelId of modelIds) {
        accessoriesMetadata[modelId] = {
          releaseDate,
          timestamp,
          order
        };
      }
    }
  }

  // Retrieve device colors from the static config file to merge with the parsed catalog.
  let deviceColors = {};
  if (fs.existsSync(COLORS_JSON_PATH)) {
    try {
      deviceColors = JSON.parse(fs.readFileSync(COLORS_JSON_PATH, 'utf-8'));
    } catch (e) {
      console.warn(`[parse-devices] Warning: Failed to parse device-colors.json: ${e.message}`);
    }
  }

  function resolveChangelogFolder(codename, rowCodenames = []) {
    if (fs.existsSync(path.join(CHANGELOGS_DIR, codename))) {
      return codename;
    }
    const baseCodename = codename.replace(/(pro|plus|lite)$/i, '');
    if (fs.existsSync(path.join(CHANGELOGS_DIR, baseCodename))) {
      return baseCodename;
    }
    // Fall back to any sibling codename on the same devices.md row that owns a changelog folder.
    for (const sibling of rowCodenames) {
      if (sibling !== codename && fs.existsSync(path.join(CHANGELOGS_DIR, sibling))) {
        return sibling;
      }
    }
    return null;
  }

  function getVariantRank(name) {
    const lower = name.toLowerCase();
    if (lower.includes('pro plus') || lower.includes('pro+')) return 1;
    if (lower.includes('pro')) return 2;
    if (lower.includes('plus')) return 3;
    return 4;
  }

  const metadata = [];

  for (const row of parsedRows) {
    for (const codename of row.codenames) {
      const folder = resolveChangelogFolder(codename, row.codenames);
      if (!folder) {
        continue;
      }

      // Check other codenames in this row
      const otherCodenames = row.codenames.filter(c => c !== codename);

      let resolvedName = resolveDeviceName(folder, row.names, row.codenames, CHANGELOGS_DIR);
      if (row.names.length > 1 && row.names.length === row.codenames.length) {
        const idx = row.codenames.indexOf(codename);
        if (idx !== -1) {
          resolvedName = row.names[idx];
        }
      }

      let displayCodename = '';
      const otherFoldersExist = otherCodenames.some(c => {
        const mappedC = resolveChangelogFolder(c, row.codenames);
        return mappedC && fs.existsSync(path.join(CHANGELOGS_DIR, mappedC));
      });
      
      if (!otherFoldersExist && row.codenames.length > 1) {
        const base = row.codenames[0];
        const pro = row.codenames[1];
        if (pro === base + 'pro') {
          const baseCap = capitalizeCodename(base, row.originalCodenamesList);
          displayCodename = `${baseCap}(Pro)`;
        } else {
          displayCodename = row.codenames
            .map(c => capitalizeCodename(c, row.originalCodenamesList))
            .join(' / ');
        }
      } else {
        displayCodename = capitalizeCodename(codename, row.originalCodenamesList);
      }

      const displayName = `${resolvedName} (${displayCodename})`;

      const colors = deviceColors[codename] || [];
      const variants = colors.map(colorName => {
        const variantNameClean = colorName.toLowerCase().replace(/\s+/g, '');
        const suffix = variantNameClean === 'ce' ? 'CE' : variantNameClean;
        return {
          name: colorName,
          imageUrl: `/img/devices/${codename}_${suffix}.webp`
        };
      });

      // Convert catalog date strings to millisecond timestamps for sorting comparisons.
      const parsedTimestamp = new Date(row.releaseDate).getTime();
      const timestamp = Number.isNaN(parsedTimestamp) ? 0 : parsedTimestamp;

      metadata.push({
        name: displayName,
        codename: codename,
        folder: folder,
        codenames: [codename, ...otherCodenames],
        brand: row.brand,
        series: row.brand === 'CMF' ? 'cmf' : getSeries(resolvedName),
        releaseDate: row.releaseDate,
        timestamp,
        variants
      });
    }
  }

  // Warn about folders with no matching codename in metadata
  const generatedFolders = new Set(metadata.map(m => m.folder));
  const folders = fs.readdirSync(CHANGELOGS_DIR).filter(f => {
    return fs.statSync(path.join(CHANGELOGS_DIR, f)).isDirectory();
  });
  for (const folder of folders) {
    if (!generatedFolders.has(folder.toLowerCase())) {
      console.warn(`[parse-devices] Warning: Folder '${folder}' has no matching row in devices.md.`);
    }
  }

  metadata.sort((a, b) => {
    if (a.brand !== b.brand) {
      return a.brand === 'Nothing' ? -1 : 1;
    }

    if (a.timestamp !== b.timestamp) {
      return b.timestamp - a.timestamp;
    }
    const variantRankDiff = getVariantRank(a.name) - getVariantRank(b.name);
    if (variantRankDiff !== 0) {
      return variantRankDiff;
    }
    return a.name.localeCompare(b.name);
  });

  fs.mkdirSync(path.dirname(OUT_JSON_PATH), { recursive: true });
  fs.writeFileSync(OUT_JSON_PATH, JSON.stringify(metadata, null, 2));
  fs.writeFileSync(OUT_ACCESSORIES_JSON_PATH, JSON.stringify(accessoriesMetadata, null, 2));
  console.log(`[parse-devices] Success: Wrote ${metadata.length} device metadata entries to devices-metadata.json.`);
  console.log(`[parse-devices] Success: Wrote ${Object.keys(accessoriesMetadata).length} accessory metadata entries to accessories-metadata.json.`);
}

parseDevices();

