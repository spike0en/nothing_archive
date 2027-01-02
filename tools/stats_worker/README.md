# Website telemetry Worker

Privacy-safe Cloudflare Worker + D1 pageview tracker for `nothingarchive.tech` using IST (`Asia/Kolkata`, UTC+05:30) daily buckets, rotating salted SHA-256 hashes, zero cookies, and zero stored IP addresses.

## Endpoints

- `GET /v1/health`: Health check.
- `POST /v1/pulse`: Records a pageview and optional `#anchor` section after `Origin`, bot UA, rate-limit (30 req / 15 min), and cooldown checks.
- `GET /v1/summary`: 5-minute edge-cached IST totals, 90-day daily series, all-time monthly rollups, and 30-day top pages and sections.
- `GET /v1/badge.svg`: Read-only SVG badge cached for 30 minutes.
- `GET /v1/export`: Authenticated (`Bearer BACKUP_TOKEN`) zero-PII export of aggregate tables (`404` when unset).

## Setup and deploy

From `tools/stats_worker/`:

```powershell
npx wrangler login
npx wrangler d1 create nothing-archive-stats
# Copy wrangler.toml to wrangler.local.toml (gitignored) and set database_id to the printed UUID
npx wrangler d1 execute nothing-archive-stats --remote --file=schema.sql -c wrangler.local.toml
npx wrangler secret put BACKUP_TOKEN -c wrangler.local.toml
npx wrangler deploy -c wrangler.local.toml
```

Set `STATS_ENDPOINT` (`https://<worker>.workers.dev`) in GitHub repository variables and pass it in `.github/workflows/deploy.yml`.

## Test, backup, and migrate

```powershell
node tools/stats_worker/test-worker.mjs
node tools/stats_worker/backup.mjs --remote --out stats-backup.json
node tools/stats_worker/restore.mjs stats-backup.json --remote
node tools/stats_worker/restore.mjs stats-backup.json --sql-only restore.sql
```
