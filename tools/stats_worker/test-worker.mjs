import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKER_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PORT = 8787;
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
const ALLOWED_ORIGIN = 'https://nothingarchive.tech';
const IST_OFFSET_MS = 330 * 60 * 1000;

function getExpectedIstToday() {
  return new Date(Date.now() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

const TEST_BACKUP_TOKEN = 'test-backup-secret-123';

function parseArgs(argv) {
  let baseUrl = '';
  let port = DEFAULT_PORT;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--url' && argv[i + 1]) {
      baseUrl = argv[i + 1].replace(/\/+$/, '');
      i++;
    } else if (argv[i] === '--port' && argv[i + 1]) {
      const parsed = Number.parseInt(argv[i + 1], 10);
      if (Number.isFinite(parsed) && parsed > 0) port = parsed;
      i++;
    }
  }
  return { baseUrl, port };
}

function spawnWranglerCommand(args) {
  if (process.platform === 'win32') {
    return {
      command: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/c', 'npx.cmd', 'wrangler', ...args],
    };
  }
  return { command: 'npx', args: ['wrangler', ...args] };
}

function runWranglerSync(args, cwd) {
  const { command, args: fullArgs } = spawnWranglerCommand(args);
  const result = spawnSync(command, fullArgs, {
    cwd,
    encoding: 'utf8',
    shell: false,
  });
  if (result.status !== 0) {
    throw new Error(
      `wrangler ${args.join(' ')} failed (exit ${result.status}):\n${result.stdout}\n${result.stderr}`,
    );
  }
  return result;
}

function killProcessTree(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32' && child.pid) {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }
  try {
    child.kill('SIGTERM');
  } catch {
    // Ignore if process already exited.
  }
}

async function waitForHealth(baseUrl, child, logs, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) {
      throw new Error(`wrangler dev exited early (${child.exitCode}):\n${logs.join('')}`);
    }
    try {
      const res = await fetch(`${baseUrl}/v1/health`);
      if (res.ok) return;
    } catch {
      // Worker not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 350));
  }
  throw new Error(`Timed out waiting for ${baseUrl}/v1/health:\n${logs.join('')}`);
}

async function runTests(baseUrl) {
  const results = [];

  async function test(name, fn) {
    await fn();
    results.push(name);
    console.log(`PASS: ${name}`);
  }

  await test('1. GET /v1/health returns 200 with public CORS', async () => {
    const res = await fetch(`${baseUrl}/v1/health`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.service, 'nothing-archive-stats');
  });

  await test('2. POST /v1/pulse with missing or disallowed Origin returns 403', async () => {
    const missingOriginRes = await fetch(`${baseUrl}/v1/pulse`, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain;charset=UTF-8',
        'User-Agent': BROWSER_UA,
      },
      body: JSON.stringify({ path: '/docs/firmware' }),
    });
    assert.equal(missingOriginRes.status, 403);
    assert.notEqual(missingOriginRes.headers.get('access-control-allow-origin'), '*');

    const badOriginRes = await fetch(`${baseUrl}/v1/pulse`, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain;charset=UTF-8',
        Origin: 'https://evil.example',
        'User-Agent': BROWSER_UA,
      },
      body: JSON.stringify({ path: '/docs/firmware' }),
    });
    assert.equal(badOriginRes.status, 403);
    assert.notEqual(badOriginRes.headers.get('access-control-allow-origin'), '*');
  });

  await test('3. POST /v1/pulse with bot User-Agent returns 403', async () => {
    const res = await fetch(`${baseUrl}/v1/pulse`, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain;charset=UTF-8',
        Origin: ALLOWED_ORIGIN,
        'User-Agent': 'curl/8.0',
      },
      body: JSON.stringify({ path: '/docs/firmware' }),
    });
    assert.equal(res.status, 403);
  });

  await test('4. POST /v1/pulse with invalid path returns 400 and oversized body returns 413', async () => {
    const badPathRes = await fetch(`${baseUrl}/v1/pulse`, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain;charset=UTF-8',
        Origin: ALLOWED_ORIGIN,
        'User-Agent': BROWSER_UA,
        'X-Test-Client-IP': '198.51.100.1',
      },
      body: JSON.stringify({ path: '../etc/passwd' }),
    });
    assert.equal(badPathRes.status, 400);

    const oversizedRes = await fetch(`${baseUrl}/v1/pulse`, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain;charset=UTF-8',
        Origin: ALLOWED_ORIGIN,
        'User-Agent': BROWSER_UA,
        'X-Test-Client-IP': '198.51.100.1',
      },
      body: JSON.stringify({ path: '/' + 'a'.repeat(1100) }),
    });
    assert.equal(oversizedRes.status, 413);
  });

  await test('5. Valid POST /v1/pulse returns 204', async () => {
    const res = await fetch(`${baseUrl}/v1/pulse`, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain;charset=UTF-8',
        Origin: ALLOWED_ORIGIN,
        'User-Agent': BROWSER_UA,
        'X-Test-Client-IP': '198.51.100.10',
      },
      body: JSON.stringify({ path: '/docs/firmware', section: 'pong' }),
    });
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('access-control-allow-origin'), ALLOWED_ORIGIN);
  });

  await test('6. Repeated identical pulse does not double-count visitor or pageview', async () => {
    const repeatRes = await fetch(`${baseUrl}/v1/pulse`, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain;charset=UTF-8',
        Origin: ALLOWED_ORIGIN,
        'User-Agent': BROWSER_UA,
        'X-Test-Client-IP': '198.51.100.10',
      },
      body: JSON.stringify({ path: '/docs/firmware', section: 'pong' }),
    });
    assert.equal(repeatRes.status, 204);

    const summaryRes = await fetch(`${baseUrl}/v1/summary?fresh=1`);
    assert.equal(summaryRes.status, 200);
    const summary = await summaryRes.json();
    assert.equal(summary.totalUniqueVisitors, 1);
    assert.equal(summary.totalPageviews, 1);
  });

  await test('7. Second simulated IP increments unique visitors and records page and section', async () => {
    const res = await fetch(`${baseUrl}/v1/pulse`, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain;charset=UTF-8',
        Origin: ALLOWED_ORIGIN,
        'User-Agent': BROWSER_UA,
        'X-Test-Client-IP': '203.0.113.42',
      },
      body: JSON.stringify({ path: '/docs/guides', section: '#unlocking-bootloader' }),
    });
    assert.equal(res.status, 204);
  });

  await test('8. GET /v1/summary matches IST schema and expected counts', async () => {
    const res = await fetch(`${baseUrl}/v1/summary?fresh=1`, {
      headers: { Origin: ALLOWED_ORIGIN },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), ALLOWED_ORIGIN);
    const data = await res.json();
    const expectedIstDay = getExpectedIstToday();

    assert.equal(data.timezone, 'Asia/Kolkata');
    assert.equal(data.trackingSince, expectedIstDay);
    assert.equal(data.totalUniqueVisitors, 2);
    assert.equal(data.totalPageviews, 2);
    assert.equal(data.last24hUniqueVisitors, 2);
    assert.equal(data.last30dUniqueVisitors, 2);
    assert.ok(Array.isArray(data.dailySeries) && data.dailySeries.length === 1);
    assert.equal(data.dailySeries[0].day, expectedIstDay);
    assert.equal(data.dailySeries[0].uniqueVisitors, 2);
    assert.equal(data.dailySeries[0].pageviews, 2);
    assert.ok(Array.isArray(data.monthlySeries) && data.monthlySeries.length === 1);
    assert.equal(data.monthlySeries[0].month, expectedIstDay.slice(0, 7));
    assert.equal(data.monthlySeries[0].uniqueVisitors, 2);
    assert.equal(data.monthlySeries[0].pageviews, 2);
    assert.equal(data.monthlySeries[0].days, 1);
    assert.deepEqual(data.topPages, [
      { path: '/docs/firmware', views: 1 },
      { path: '/docs/guides', views: 1 },
    ]);
    assert.deepEqual(data.topSections, [
      { path: '/docs/firmware', section: 'pong', views: 1 },
      { path: '/docs/guides', section: 'unlocking-bootloader', views: 1 },
    ]);
    assert.ok(!Number.isNaN(Date.parse(data.generatedAt)));
  });

  await test('9. GET /v1/badge.svg returns valid SVG and does not increment counts', async () => {
    const badgeRes = await fetch(`${baseUrl}/v1/badge.svg?fresh=1`);
    assert.equal(badgeRes.status, 200);
    assert.ok((badgeRes.headers.get('content-type') || '').includes('image/svg+xml'));
    assert.equal(badgeRes.headers.get('cache-control'), 'public, max-age=1800');
    const svg = await badgeRes.text();
    assert.ok(svg.startsWith('<svg '));
    assert.ok(svg.includes('Archive Visitors'));
    assert.ok(svg.includes('>2<'));

    const afterRes = await fetch(`${baseUrl}/v1/summary?fresh=1`);
    const after = await afterRes.json();
    assert.equal(after.totalUniqueVisitors, 2);
    assert.equal(after.totalPageviews, 2);
  });

  await test('10. Exceeding 30 requests in 15 min triggers 429 with Retry-After', async () => {
    const floodIp = '198.51.100.99';
    for (let i = 1; i <= 30; i++) {
      const res = await fetch(`${baseUrl}/v1/pulse`, {
        method: 'POST',
        headers: {
          'Content-Type': 'text/plain;charset=UTF-8',
          Origin: ALLOWED_ORIGIN,
          'User-Agent': BROWSER_UA,
          'X-Test-Client-IP': floodIp,
        },
        body: JSON.stringify({ path: `/docs/firmware` }),
      });
      assert.equal(res.status, 204, `Expected 204 on request ${i}, got ${res.status}`);
    }

    const blockedRes = await fetch(`${baseUrl}/v1/pulse`, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain;charset=UTF-8',
        Origin: ALLOWED_ORIGIN,
        'User-Agent': BROWSER_UA,
        'X-Test-Client-IP': floodIp,
      },
      body: JSON.stringify({ path: '/docs/firmware' }),
    });
    assert.equal(blockedRes.status, 429);
    const retryAfter = Number(blockedRes.headers.get('retry-after'));
    assert.ok(Number.isFinite(retryAfter) && retryAfter > 0 && retryAfter <= 900);
  });

  await test('11. Path normalization, same-visitor dedup, invalid section drop, and OPTIONS preflight work', async () => {
    const preflightRes = await fetch(`${baseUrl}/v1/pulse`, {
      method: 'OPTIONS',
      headers: { Origin: ALLOWED_ORIGIN },
    });
    assert.equal(preflightRes.status, 204);
    assert.equal(preflightRes.headers.get('access-control-allow-origin'), ALLOWED_ORIGIN);

    const pulseRes = await fetch(`${baseUrl}/v1/pulse`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: ALLOWED_ORIGIN,
        'User-Agent': BROWSER_UA,
        'X-Test-Client-IP': '198.51.100.10',
      },
      body: JSON.stringify({ path: '/docs//devices/?tab=1#ignored', section: 'bad section!!' }),
    });
    assert.equal(pulseRes.status, 204);

    const summaryRes = await fetch(`${baseUrl}/v1/summary?fresh=1`);
    const summary = await summaryRes.json();
    // Visitor 198.51.100.10 was already counted today, so unique count stays 3 while pageviews become 4.
    assert.equal(summary.totalUniqueVisitors, 3);
    assert.equal(summary.totalPageviews, 4);
    assert.ok(summary.topPages.some((entry) => entry.path === '/docs/devices' && entry.views === 1));
    assert.ok(!summary.topSections.some((entry) => entry.path === '/docs/devices'));
  });

  console.log(`\nAll ${results.length} tests passed.`);
}

async function main() {
  const { baseUrl: externalUrl, port } = parseArgs(process.argv.slice(2));
  if (externalUrl) {
    await runTests(externalUrl);
    return;
  }

  const persistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nothing-archive-stats-test-'));
  const restorePersistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nothing-archive-stats-restore-'));
  const backupFile = path.join(os.tmpdir(), `na-stats-test-backup-${Date.now()}.json`);
  const verifyBackupFile = path.join(os.tmpdir(), `na-stats-test-verify-${Date.now()}.json`);
  const wranglerDir = path.join(WORKER_DIR, '.wrangler');
  const hadWranglerDir = fs.existsSync(wranglerDir);
  let child = null;

  const cleanup = () => {
    killProcessTree(child);
    for (const target of [persistDir, restorePersistDir, backupFile, verifyBackupFile]) {
      try {
        fs.rmSync(target, { recursive: true, force: true });
      } catch {
        // Ignore temp cleanup races on Windows file handles.
      }
    }
    if (!hadWranglerDir) {
      try {
        fs.rmSync(wranglerDir, { recursive: true, force: true });
      } catch {
        // Ignore wrangler temp cleanup races on Windows file handles.
      }
    }
  };

  process.on('SIGINT', () => {
    cleanup();
    process.exit(130);
  });
  process.on('SIGTERM', () => {
    cleanup();
    process.exit(143);
  });

  try {
    runWranglerSync(
      ['d1', 'execute', 'STATS_DB', '--local', '--persist-to', persistDir, '--file', 'schema.sql'],
      WORKER_DIR,
    );

    const logs = [];
    const devCmd = spawnWranglerCommand([
      'dev',
      '--local',
      '--ip',
      '127.0.0.1',
      '--port',
      String(port),
      '--persist-to',
      persistDir,
      '--test-scheduled',
      '--var',
      'ALLOW_TEST_IP_HEADER:true',
      '--var',
      'DISABLE_SUMMARY_CACHE:true',
      '--var',
      `BACKUP_TOKEN:${TEST_BACKUP_TOKEN}`,
    ]);
    child = spawn(devCmd.command, devCmd.args, {
      cwd: WORKER_DIR,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    });
    child.stdout.on('data', (chunk) => logs.push(chunk.toString()));
    child.stderr.on('data', (chunk) => logs.push(chunk.toString()));

    const localUrl = `http://127.0.0.1:${port}`;
    await waitForHealth(localUrl, child, logs);
    await runTests(localUrl);

    const cronRes = await fetch(`${localUrl}/__scheduled`);
    assert.equal(cronRes.status, 200);
    console.log('PASS: 12. Scheduled cron handler executes cleanly');

    const unauthExport = await fetch(`${localUrl}/v1/export`);
    assert.equal(unauthExport.status, 401);
    const badAuthExport = await fetch(`${localUrl}/v1/export`, {
      headers: { Authorization: 'Bearer wrong-token' },
    });
    assert.equal(badAuthExport.status, 401);
    const okExport = await fetch(`${localUrl}/v1/export`, {
      headers: { Authorization: `Bearer ${TEST_BACKUP_TOKEN}` },
    });
    assert.equal(okExport.status, 200);
    const exported = await okExport.json();
    assert.equal(exported.version, 1);
    assert.equal(exported.timezone, 'Asia/Kolkata');
    assert.ok(exported.tables && !('daily_visitor_hashes' in exported.tables) && !('daily_salts' in exported.tables));
    assert.equal(exported.tables.daily_totals.length, 1);
    assert.equal(exported.tables.daily_totals[0].unique_visitors, 3);
    assert.equal(exported.tables.daily_totals[0].pageviews, 4);
    console.log('PASS: 13. GET /v1/export enforces Bearer auth and excludes PII tables');

    const backupRun = spawnSync(
      process.execPath,
      [path.join(WORKER_DIR, 'backup.mjs'), '--url', localUrl, '--token', TEST_BACKUP_TOKEN, '--out', backupFile],
      { encoding: 'utf8' },
    );
    assert.equal(backupRun.status, 0, backupRun.stderr || backupRun.stdout);

    runWranglerSync(
      ['d1', 'execute', 'STATS_DB', '--local', '--persist-to', restorePersistDir, '--file', 'schema.sql'],
      WORKER_DIR,
    );
    const restoreRun = spawnSync(
      process.execPath,
      [path.join(WORKER_DIR, 'restore.mjs'), backupFile, '--local', '--persist-to', restorePersistDir],
      { encoding: 'utf8' },
    );
    assert.equal(restoreRun.status, 0, restoreRun.stderr || restoreRun.stdout);

    const verifyRun = spawnSync(
      process.execPath,
      [path.join(WORKER_DIR, 'backup.mjs'), '--local', '--persist-to', restorePersistDir, '--out', verifyBackupFile],
      { encoding: 'utf8' },
    );
    assert.equal(verifyRun.status, 0, verifyRun.stderr || verifyRun.stdout);

    const originalData = JSON.parse(fs.readFileSync(backupFile, 'utf8'));
    const restoredData = JSON.parse(fs.readFileSync(verifyBackupFile, 'utf8'));
    assert.deepEqual(restoredData.tables, originalData.tables);
    console.log('PASS: 14. Backup and restore migrate all aggregate data cleanly into a brand-new D1');

    const beforeBurst = await (await fetch(`${localUrl}/v1/summary?fresh=1`)).json();
    const burstRequests = [];
    for (let u = 1; u <= 10; u++) {
      const simIp = `203.0.113.${100 + u}`;
      burstRequests.push(
        fetch(`${localUrl}/v1/pulse`, {
          method: 'POST',
          headers: {
            'Content-Type': 'text/plain;charset=UTF-8',
            Origin: ALLOWED_ORIGIN,
            'User-Agent': BROWSER_UA,
            'X-Test-Client-IP': simIp,
          },
          body: JSON.stringify({ path: '/docs/firmware' }),
        }),
        fetch(`${localUrl}/v1/pulse`, {
          method: 'POST',
          headers: {
            'Content-Type': 'text/plain;charset=UTF-8',
            Origin: ALLOWED_ORIGIN,
            'User-Agent': BROWSER_UA,
            'X-Test-Client-IP': simIp,
          },
          body: JSON.stringify({ path: '/docs/guides' }),
        }),
      );
    }
    const burstResponses = await Promise.all(burstRequests);
    for (const res of burstResponses) {
      assert.equal(res.status, 204);
    }
    const afterBurst = await (await fetch(`${localUrl}/v1/summary?fresh=1`)).json();
    assert.equal(afterBurst.totalUniqueVisitors, beforeBurst.totalUniqueVisitors + 10);
    assert.equal(afterBurst.totalPageviews, beforeBurst.totalPageviews + 20);
    console.log('PASS: 15. 20 concurrent pulses from 10 IPs serialize atomically without double-counting');

    const piggybackRes = await fetch(`${localUrl}/v1/pulse?summary=1`, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain;charset=UTF-8',
        Origin: ALLOWED_ORIGIN,
        'User-Agent': BROWSER_UA,
        'X-Test-Client-IP': '203.0.113.250',
      },
      body: JSON.stringify({ path: '/docs/official' }),
    });
    assert.equal(piggybackRes.status, 200);
    const piggybackSummary = await piggybackRes.json();
    assert.equal(piggybackSummary.totalUniqueVisitors, afterBurst.totalUniqueVisitors + 1);
    assert.equal(piggybackSummary.totalPageviews, afterBurst.totalPageviews + 1);
    console.log('PASS: 16. POST /v1/pulse?summary=1 records visit and returns summary in one call');

    const anchorOnlyRes = await fetch(`${localUrl}/v1/pulse`, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain;charset=UTF-8',
        Origin: ALLOWED_ORIGIN,
        'User-Agent': BROWSER_UA,
        'X-Test-Client-IP': '203.0.113.250',
      },
      body: JSON.stringify({ path: '/docs/official', section: 'wallpapers' }),
    });
    assert.equal(anchorOnlyRes.status, 204);
    const afterAnchor = await (await fetch(`${localUrl}/v1/summary?fresh=1`)).json();
    assert.equal(afterAnchor.totalUniqueVisitors, piggybackSummary.totalUniqueVisitors);
    assert.equal(afterAnchor.totalPageviews, piggybackSummary.totalPageviews);
    assert.ok(afterAnchor.topSections.some((entry) => entry.path === '/docs/official' && entry.section === 'wallpapers' && entry.views === 1));
    console.log('PASS: 17. Same-page anchor clicks record sections without inflating pageviews');

    const cubotUa = 'Mozilla/5.0 (Linux; Android 14; CUBOT KINGKONG 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
    const cubotRes = await fetch(`${localUrl}/v1/pulse`, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain;charset=UTF-8',
        Origin: ALLOWED_ORIGIN,
        'User-Agent': cubotUa,
        'X-Test-Client-IP': '203.0.113.251',
      },
      body: JSON.stringify({ path: '/docs/official' }),
    });
    assert.equal(cubotRes.status, 204);
    const customBotRes = await fetch(`${localUrl}/v1/pulse`, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain;charset=UTF-8',
        Origin: ALLOWED_ORIGIN,
        'User-Agent': 'Mozilla/5.0 (compatible; Custom Bot/1.0)',
        'X-Test-Client-IP': '203.0.113.252',
      },
      body: JSON.stringify({ path: '/docs/official' }),
    });
    assert.equal(customBotRes.status, 403);
    console.log('PASS: 18. Word-bounded bot UA filter allows CUBOT devices and blocks bots');
  } finally {
    cleanup();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
