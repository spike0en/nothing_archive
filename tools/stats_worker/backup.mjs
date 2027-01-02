#!/usr/bin/env node
// Exports aggregate D1 telemetry tables (zero PII) via /v1/export or Wrangler D1.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKER_DIR = path.dirname(fileURLToPath(import.meta.url));
const IS_WIN = process.platform === 'win32';

function runWranglerD1(args) {
  const command = IS_WIN ? process.env.ComSpec || 'cmd.exe' : 'npx';
  const fullArgs = IS_WIN
    ? ['/d', '/c', 'npx.cmd', '--no-install', 'wrangler', ...args]
    : ['--no-install', 'wrangler', ...args];
  return spawnSync(command, fullArgs, {
    cwd: WORKER_DIR,
    encoding: 'utf8',
    shell: false,
    env: { ...process.env, WRANGLER_HIDE_BANNER: 'true' },
  });
}

function parseArgs(argv) {
  const opts = {
    url: process.env.STATS_ENDPOINT || '',
    token: process.env.STATS_BACKUP_TOKEN || '',
    out: '',
    mode: '',
    persistTo: '',
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--url' && argv[i + 1]) opts.url = argv[++i];
    else if (arg === '--token' && argv[i + 1]) opts.token = argv[++i];
    else if (arg === '--out' && argv[i + 1]) opts.out = argv[++i];
    else if (arg === '--persist-to' && argv[i + 1]) opts.persistTo = argv[++i];
    else if (arg === '--remote') opts.mode = 'remote';
    else if (arg === '--local') opts.mode = 'local';
  }
  return opts;
}

function queryD1Batch(statements, mode, persistTo) {
  const combinedSql = `${statements.join('; ')};`;
  const args = [
    'd1',
    'execute',
    'STATS_DB',
    mode === 'remote' ? '--remote' : '--local',
    '--json',
    '--command',
    combinedSql,
  ];
  if (mode === 'local' && persistTo) {
    args.push('--persist-to', persistTo);
  } else if (mode === 'remote' && fs.existsSync(path.join(WORKER_DIR, 'wrangler.local.toml'))) {
    args.push('-c', 'wrangler.local.toml');
  }
  const result = runWranglerD1(args);
  if (result.status !== 0) {
    throw new Error(`wrangler d1 execute failed:\n${result.stderr || result.stdout}`);
  }
  const rawOut = result.stdout.trim();
  const jsonStart = rawOut.startsWith('[') ? 0 : rawOut.search(/\r?\n\s*\[/);
  if (jsonStart === -1) {
    throw new Error(`Unexpected wrangler d1 output:\n${rawOut}`);
  }
  const parsed = JSON.parse(rawOut.slice(jsonStart).trim());
  return Array.isArray(parsed) ? parsed : [parsed];
}

async function exportFromEndpoint(baseUrl, token) {
  const cleanUrl = baseUrl.replace(/\/+$/, '');
  const res = await fetch(`${cleanUrl}/v1/export`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Export endpoint returned HTTP ${res.status}: ${body}`);
  }
  return res.json();
}

function exportFromD1(mode, persistTo) {
  const [totalsRes, pagesRes, sectionsRes, legacyRes] = queryD1Batch(
    [
      'SELECT day, unique_visitors, pageviews FROM daily_totals ORDER BY day ASC',
      'SELECT day, path, views FROM daily_pages ORDER BY day ASC, path ASC',
      'SELECT day, path, section, views FROM daily_sections ORDER BY day ASC, path ASC, section ASC',
      'SELECT key, value FROM legacy_meta ORDER BY key ASC',
    ],
    mode,
    persistTo,
  );

  const daily_totals = (totalsRes?.results || []).map((r) => ({
    day: String(r.day),
    unique_visitors: Number(r.unique_visitors) || 0,
    pageviews: Number(r.pageviews) || 0,
  }));

  const daily_pages = (pagesRes?.results || []).map((r) => ({
    day: String(r.day),
    path: String(r.path),
    views: Number(r.views) || 0,
  }));

  const daily_sections = (sectionsRes?.results || []).map((r) => ({
    day: String(r.day),
    path: String(r.path),
    section: String(r.section),
    views: Number(r.views) || 0,
  }));

  const legacy_meta = (legacyRes?.results || []).map((r) => ({
    key: String(r.key),
    value: String(r.value),
  }));

  return {
    version: 1,
    timezone: 'Asia/Kolkata',
    exportedAt: new Date().toISOString(),
    tables: {
      daily_totals,
      daily_pages,
      daily_sections,
      legacy_meta,
    },
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let data;

  if (opts.mode === 'remote' || opts.mode === 'local') {
    data = exportFromD1(opts.mode, opts.persistTo);
  } else if (opts.url && opts.token) {
    data = await exportFromEndpoint(opts.url, opts.token);
  } else {
    console.error(
      'Specify either (--url <endpoint> --token <BACKUP_TOKEN>) or (--remote | --local).',
    );
    process.exit(1);
  }

  const stamp = new Date().toISOString().slice(0, 10);
  const outPath = path.resolve(opts.out || `stats-backup-${stamp}.json`);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');

  const t = data.tables || {};
  console.log(
    `Backup written to ${outPath} (${(t.daily_totals || []).length} days, ${(t.daily_pages || []).length} page rows, ${(t.daily_sections || []).length} section rows).`,
  );
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
