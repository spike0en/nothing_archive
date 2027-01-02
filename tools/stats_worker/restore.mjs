#!/usr/bin/env node
// Restores a JSON telemetry backup into D1 (--local/--remote/--merge) or writes standalone SQL (--sql-only).

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKER_DIR = path.dirname(fileURLToPath(import.meta.url));
const IS_WIN = process.platform === 'win32';
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function sqlQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function safeInt(value) {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function parseArgs(argv) {
  const opts = {
    input: '',
    mode: '',
    persistTo: '',
    merge: false,
    sqlOnly: '',
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--remote') opts.mode = 'remote';
    else if (arg === '--local') opts.mode = 'local';
    else if (arg === '--merge') opts.merge = true;
    else if (arg === '--persist-to' && argv[i + 1]) opts.persistTo = argv[++i];
    else if (arg === '--sql-only' && argv[i + 1]) opts.sqlOnly = argv[++i];
    else if (!arg.startsWith('--') && !opts.input) opts.input = arg;
  }
  return opts;
}

function buildRestoreSql(backup, merge) {
  if (!backup || backup.version !== 1 || !backup.tables) {
    throw new Error('Invalid backup format: expected version 1 with tables object.');
  }

  const lines = [];
  const totals = Array.isArray(backup.tables.daily_totals) ? backup.tables.daily_totals : [];
  const pages = Array.isArray(backup.tables.daily_pages) ? backup.tables.daily_pages : [];
  const sections = Array.isArray(backup.tables.daily_sections) ? backup.tables.daily_sections : [];
  const legacy = Array.isArray(backup.tables.legacy_meta) ? backup.tables.legacy_meta : [];

  for (const row of totals) {
    if (!DAY_RE.test(String(row.day || ''))) continue;
    const u = safeInt(row.unique_visitors);
    const p = safeInt(row.pageviews);
    if (merge) {
      lines.push(
        `INSERT INTO daily_totals (day, unique_visitors, pageviews) VALUES (${sqlQuote(row.day)}, ${u}, ${p}) ON CONFLICT(day) DO UPDATE SET unique_visitors = unique_visitors + excluded.unique_visitors, pageviews = pageviews + excluded.pageviews;`,
      );
    } else {
      lines.push(
        `INSERT OR REPLACE INTO daily_totals (day, unique_visitors, pageviews) VALUES (${sqlQuote(row.day)}, ${u}, ${p});`,
      );
    }
  }

  for (const row of pages) {
    if (!DAY_RE.test(String(row.day || '')) || !row.path) continue;
    const v = safeInt(row.views);
    if (merge) {
      lines.push(
        `INSERT INTO daily_pages (day, path, views) VALUES (${sqlQuote(row.day)}, ${sqlQuote(row.path)}, ${v}) ON CONFLICT(day, path) DO UPDATE SET views = views + excluded.views;`,
      );
    } else {
      lines.push(
        `INSERT OR REPLACE INTO daily_pages (day, path, views) VALUES (${sqlQuote(row.day)}, ${sqlQuote(row.path)}, ${v});`,
      );
    }
  }

  for (const row of sections) {
    if (!DAY_RE.test(String(row.day || '')) || !row.path || !row.section) continue;
    const v = safeInt(row.views);
    if (merge) {
      lines.push(
        `INSERT INTO daily_sections (day, path, section, views) VALUES (${sqlQuote(row.day)}, ${sqlQuote(row.path)}, ${sqlQuote(row.section)}, ${v}) ON CONFLICT(day, path, section) DO UPDATE SET views = views + excluded.views;`,
      );
    } else {
      lines.push(
        `INSERT OR REPLACE INTO daily_sections (day, path, section, views) VALUES (${sqlQuote(row.day)}, ${sqlQuote(row.path)}, ${sqlQuote(row.section)}, ${v});`,
      );
    }
  }

  for (const row of legacy) {
    if (!row.key) continue;
    lines.push(
      `INSERT OR REPLACE INTO legacy_meta (key, value) VALUES (${sqlQuote(row.key)}, ${sqlQuote(row.value ?? '')});`,
    );
  }

  return `${lines.join('\n')}\n`;
}

function executeSqlFile(sqlFile, mode, persistTo) {
  const wranglerArgs = [
    '--no-install',
    'wrangler',
    'd1',
    'execute',
    'STATS_DB',
    mode === 'remote' ? '--remote' : '--local',
    '--file',
    sqlFile,
  ];
  if (mode === 'local' && persistTo) {
    wranglerArgs.push('--persist-to', persistTo);
  } else if (mode === 'remote' && fs.existsSync(path.join(WORKER_DIR, 'wrangler.local.toml'))) {
    wranglerArgs.push('-c', 'wrangler.local.toml');
  }
  const command = IS_WIN ? process.env.ComSpec || 'cmd.exe' : 'npx';
  const fullArgs = IS_WIN ? ['/d', '/c', 'npx.cmd', ...wranglerArgs] : wranglerArgs;
  const result = spawnSync(command, fullArgs, {
    cwd: WORKER_DIR,
    encoding: 'utf8',
    shell: false,
    env: { ...process.env, WRANGLER_HIDE_BANNER: 'true' },
  });
  if (result.status !== 0) {
    throw new Error(`wrangler d1 execute failed:\n${result.stderr || result.stdout}`);
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.input) {
    console.error('Provide a backup JSON file path.');
    process.exit(1);
  }
  if (!opts.sqlOnly && opts.mode !== 'remote' && opts.mode !== 'local') {
    console.error('Specify --remote, --local, or --sql-only <output.sql>.');
    process.exit(1);
  }

  const backup = JSON.parse(fs.readFileSync(path.resolve(opts.input), 'utf8'));
  const sql = buildRestoreSql(backup, opts.merge);

  if (opts.sqlOnly) {
    const outPath = path.resolve(opts.sqlOnly);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, sql, 'utf8');
    console.log(`Portable SQL written to ${outPath}.`);
    return;
  }

  if (!sql.trim()) {
    console.log('Backup contains zero rows to restore.');
    return;
  }

  const tmpFile = path.join(os.tmpdir(), `na-stats-restore-${Date.now()}.sql`);
  try {
    fs.writeFileSync(tmpFile, sql, 'utf8');
    executeSqlFile(tmpFile, opts.mode, opts.persistTo);
    console.log(
      `Restored ${backup.tables.daily_totals?.length || 0} days, ${backup.tables.daily_pages?.length || 0} page rows, and ${backup.tables.daily_sections?.length || 0} section rows into ${opts.mode} STATS_DB.`,
    );
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
}

main();
