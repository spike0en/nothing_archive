const fs = require('node:fs');
const path = require('node:path');

const CHANGELOGS_DIR = path.join(__dirname, '..', 'docs', 'changelogs');
const DEVICES_PATH = path.join(__dirname, '..', 'src', 'data', 'devices-metadata.json');
const FW_INDEX_PATH = path.join(__dirname, '..', 'src', 'data', 'firmware-index.json');
const OUT_PATH = path.join(__dirname, '..', 'src', 'data', 'changelogs-diff-index.json');

const ANDROID_MAP = {
  S: 'Android 12',
  T: 'Android 13',
  U: 'Android 14',
  V: 'Android 15',
  B: 'Android 16',
  C: 'Android 17',
  D: 'Android 18',
};

const ANDROID_RANK = {
  S: 0,
  T: 1,
  U: 2,
  V: 3,
  B: 4,
  C: 5,
  D: 6,
};

function parseBuildTag(tag) {
  const m = tag.match(/[-_]([A-Za-z])([\d.a-z]+)-(\d{2})(\d{2})(\d{2})-(\d{2})(\d{2})$/);
  if (!m) {
    return {
      androidLetter: '',
      androidVersion: '',
      version: '',
      date: '',
      time: '',
      sortKey: `00-000000-0000-${tag}`,
    };
  }
  const letter = m[1].toUpperCase();
  const version = m[2];
  const yy = m[3];
  const mm = m[4];
  const dd = m[5];
  const hh = m[6];
  const min = m[7];
  const rank = ANDROID_RANK[letter] ?? (letter.charCodeAt(0) >= 66 ? letter.charCodeAt(0) - 66 + 4 : 0);
  return {
    androidLetter: letter,
    androidVersion: ANDROID_MAP[letter] || `Android (${letter})`,
    version,
    date: `20${yy}-${mm}-${dd}`,
    time: `${hh}:${min}`,
    sortKey: `${String(rank).padStart(2, '0')}-${yy}${mm}${dd}-${hh}${min}`,
  };
}

function extractLines(markdown) {
  const rawLines = markdown.replace(/\r\n/g, '\n').split('\n');
  let inNotes = false;
  const result = [];

  for (const raw of rawLines) {
    const line = raw.replace(/\s+$/, '').trim();
    if (!line) continue;
    if (/^#\s+/.test(line)) continue;
    if (/^##\s+notes\b/i.test(line)) {
      inNotes = true;
      continue;
    }
    if (/^##\s+update changelogs\b/i.test(line)) {
      inNotes = false;
      continue;
    }
    if (inNotes) continue;
    if (/^what'?s new in this update$/i.test(line)) continue;
    if (/^<!--/.test(line)) continue;
    if (/^#{2,6}\s+/.test(line)) {
      result.push(`## ${line.replace(/^#{2,6}\s+/, '').trim()}`);
      continue;
    }
    const cleaned = line
      .replace(/^[-*]\s+/, '')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .trim();
    if (cleaned) result.push(cleaned);
  }

  return result;
}

function parseChangelogs() {
  if (!fs.existsSync(CHANGELOGS_DIR)) {
    console.warn('[parse-changelogs] docs/changelogs directory not found.');
    return;
  }

  const devicesMeta = fs.existsSync(DEVICES_PATH)
    ? JSON.parse(fs.readFileSync(DEVICES_PATH, 'utf8'))
    : [];
  const fwIndex = fs.existsSync(FW_INDEX_PATH)
    ? JSON.parse(fs.readFileSync(FW_INDEX_PATH, 'utf8'))
    : { devices: [] };

  const folderOrder = new Map();
  const folderName = new Map();
  fwIndex.devices.forEach((d, idx) => {
    folderOrder.set(d.folder.toLowerCase(), idx);
    folderName.set(d.folder.toLowerCase(), d.name);
  });

  for (const d of devicesMeta) {
    const folder = (d.folder || d.codename).toLowerCase();
    if (!folderName.has(folder)) {
      const baseName = d.name.replace(/\s*\([^)]+\)$/, '');
      const formatted = d.brand === 'CMF' && !baseName.startsWith('CMF ')
        ? `CMF ${baseName.replace(/\((\d+)\)/g, '$1')}`
        : baseName;
      folderName.set(folder, formatted);
    }
  }

  const folders = fs
    .readdirSync(CHANGELOGS_DIR)
    .filter((name) => fs.statSync(path.join(CHANGELOGS_DIR, name)).isDirectory());

  const devices = [];
  for (const folder of folders) {
    const dir = path.join(CHANGELOGS_DIR, folder);
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.md') && f !== '_category_.json');
    if (files.length === 0) continue;

    const builds = files.map((file) => {
      const tag = file.replace(/\.md$/, '');
      const content = fs.readFileSync(path.join(dir, file), 'utf8');
      const meta = parseBuildTag(tag);
      return {
        tag,
        androidLetter: meta.androidLetter,
        androidVersion: meta.androidVersion,
        version: meta.version,
        date: meta.date,
        time: meta.time,
        sortKey: meta.sortKey,
        path: `/docs/changelogs/${folder}/${tag}`,
        lines: extractLines(content),
      };
    });

    builds.sort((a, b) => b.sortKey.localeCompare(a.sortKey));

    devices.push({
      folder: folder.toLowerCase(),
      name: folderName.get(folder.toLowerCase()) || folder,
      builds: builds.map(({ sortKey: _omit, ...rest }) => rest),
    });
  }

  devices.sort((a, b) => {
    const oa = folderOrder.has(a.folder) ? folderOrder.get(a.folder) : 999;
    const ob = folderOrder.has(b.folder) ? folderOrder.get(b.folder) : 999;
    if (oa !== ob) return oa - ob;
    return a.name.localeCompare(b.name);
  });

  const totalBuilds = devices.reduce((sum, d) => sum + d.builds.length, 0);
  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(OUT_PATH, JSON.stringify({ generatedAt: new Date().toISOString(), devices }));
  console.log(`[parse-changelogs] Wrote ${devices.length} devices (${totalBuilds} changelogs) to changelogs-diff-index.json.`);
}

parseChangelogs();
