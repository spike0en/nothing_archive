const fs = require('node:fs');
const path = require('node:path');

const FW_PATH = path.join(__dirname, '..', 'docs', 'firmware.md');
const DEVICES_PATH = path.join(__dirname, '..', 'src', 'data', 'devices-metadata.json');
const OUT_PATH = path.join(__dirname, '..', 'src', 'data', 'firmware-index.json');
const FILTER_OUT_PATH = path.join(__dirname, '..', 'src', 'data', 'firmware-filter-index.json');

function extractLinks(cell) {
  const links = [];
  const re = /\[([^\]]+)\]\(([^)]+)\)/g;
  let m;
  while ((m = re.exec(cell)) !== null) {
    links.push({ label: m[1].trim(), url: m[2].trim() });
  }
  return links;
}

function extractDeltas(cell) {
  const deltas = [];
  const segments = cell.split(/<br\s*\/?>|\r?\n/i);
  const re = /([A-Za-z0-9._-]+)\s*(?:->|→)\s*\[([^\]]+)\]\(([^)]+)\)/;
  for (const seg of segments) {
    const m = seg.match(re);
    if (m) {
      deltas.push({ from: m[1].trim(), to: m[2].trim(), url: m[3].trim() });
    }
  }
  return deltas;
}

function detectRegions(buildTag, versionText, extraText = '') {
  const upper = `${buildTag} ${versionText} ${extraText}`.toUpperCase();
  const regions = [];
  if (/\bEEA\b|-EEA\b/.test(upper)) regions.push('EEA');
  if (/\bGLO\b|-GLO\b/.test(upper)) regions.push('GLO');
  if (/\bIND\b|-IND\b/.test(upper)) regions.push('IND');
  if (regions.length === 0) regions.push('ALL');
  return regions;
}

function parseFirmware() {
  if (!fs.existsSync(FW_PATH)) {
    console.warn('[parse-firmware] firmware.md not found.');
    return;
  }

  const devicesMeta = fs.existsSync(DEVICES_PATH)
    ? JSON.parse(fs.readFileSync(DEVICES_PATH, 'utf8'))
    : [];
  const nameByFolder = new Map();
  const brandByFolder = new Map();
  for (const d of devicesMeta) {
    const folder = (d.folder || d.codename).toLowerCase();
    brandByFolder.set(folder, d.brand || 'Nothing');
    const baseName = d.name.replace(/\s*\([^)]+\)$/, '');
    if (nameByFolder.has(folder)) {
      const prev = nameByFolder.get(folder);
      if (!prev.includes(baseName)) nameByFolder.set(folder, `${prev} / ${baseName}`);
    } else {
      nameByFolder.set(folder, baseName);
    }
  }

  const content = fs.readFileSync(FW_PATH, 'utf8');
  const lines = content.split(/\r?\n/);

  const devices = [];
  let currentFolder = null;
  let currentTitle = null;
  let currentRows = [];

  const flushDevice = () => {
    if (!currentFolder) return;
    let resolvedName = currentTitle || nameByFolder.get(currentFolder) || currentFolder;
    if (brandByFolder.get(currentFolder) === 'CMF' && !resolvedName.startsWith('CMF ')) {
      resolvedName = `CMF ${resolvedName.replace(/\((\d+)\)/g, '$1')}`;
    }
    devices.push({
      folder: currentFolder,
      name: resolvedName,
      builds: currentRows,
    });
    currentFolder = null;
    currentTitle = null;
    currentRows = [];
  };

  for (const line of lines) {
    const detailsMatch = line.match(/<details\s+id="([^"]+)">/i);
    if (detailsMatch) {
      flushDevice();
      currentFolder = detailsMatch[1].toLowerCase();
      currentRows = [];
      continue;
    }

    if (currentFolder && line.includes('summary-title')) {
      const titleMatch = line.match(/class="summary-title">([^<]+)</);
      if (titleMatch) {
        currentTitle = titleMatch[1].replace(/&nbsp;/gi, ' ').replace(/\s+/g, ' ').trim();
      }
      continue;
    }

    if (currentFolder && line.trim() === '</details>') {
      flushDevice();
      continue;
    }

    if (currentFolder && line.trim().startsWith('|')) {
      const stripped = line.trim().replace(/^\|/, '').replace(/\|$/, '');
      const rawCols = stripped.split('|').map((c) => c.trim());
      if (rawCols.length < 4) continue;
      while (rawCols.length < 5) rawCols.push('');
      if (/Nothing OS Version/i.test(rawCols[0]) || rawCols.every((c) => /^:?-+:?$/.test(c))) {
        continue;
      }

      const osVersion = rawCols[0].replace(/&nbsp;/gi, ' ').replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
      const buildLinks = extractLinks(rawCols[1]);
      const buildText = rawCols[1].replace(/&nbsp;/gi, ' ').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/\*\*/g, '').trim();
      const changelogPath = buildLinks.find((l) => l.url.startsWith('/docs/changelogs/'))?.url || null;
      const deltaLinks = extractLinks(rawCols[2]);
      const deltas = extractDeltas(rawCols[2]);
      const fullLinks = extractLinks(rawCols[3]);
      const imageLinks = extractLinks(rawCols[4]);
      const hasFullOta = fullLinks.length > 0 && !/^N\/A$/i.test(rawCols[3].trim());

      const tagMatch = buildText.match(/([A-Za-z]+-[A-Za-z][\d.a-z]*-\d{6}-\d{4})/i);
      const buildTag = tagMatch ? tagMatch[1] : buildText;
      const majorMatch = osVersion.match(/^(\d+(?:\.\d+)?)/);
      const osMajor = majorMatch ? majorMatch[1] : osVersion;
      const releaseUrl = imageLinks.find((l) => l.url.includes('github.com'))?.url || null;
      const regionHint = [
        ...fullLinks.map((l) => l.label),
        ...deltaLinks.map((l) => l.label),
        ...imageLinks.map((l) => `${l.label} ${l.url}`),
      ].join(' ');

      currentRows.push({
        osVersion,
        osMajor,
        buildTag,
        changelogPath,
        regions: detectRegions(buildTag, osVersion, regionHint),
        hasFullOta,
        fullLinks,
        deltas,
        deltaCount: deltaLinks.length,
        releaseUrl,
      });
    }
  }
  flushDevice();

  const payload = {
    generatedAt: new Date().toISOString(),
    devices,
  };
  const filterPayload = {
    generatedAt: payload.generatedAt,
    devices: devices.map((dev) => ({
      folder: dev.folder,
      name: dev.name,
      builds: dev.builds.map((b) => ({
        osVersion: b.osVersion,
        osMajor: b.osMajor,
        buildTag: b.buildTag,
        regions: b.regions,
        hasFullOta: b.hasFullOta,
        fullLinkLabels: b.fullLinks.map((l) => l.label),
      })),
    })),
  };
  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(OUT_PATH, JSON.stringify(payload));
  fs.writeFileSync(FILTER_OUT_PATH, JSON.stringify(filterPayload));
  const totalBuilds = devices.reduce((sum, d) => sum + d.builds.length, 0);
  console.log(`[parse-firmware] Wrote ${devices.length} devices (${totalBuilds} builds) to firmware-index.json and firmware-filter-index.json.`);
}

parseFirmware();
