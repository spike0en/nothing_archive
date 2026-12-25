# Showcase submit Worker

This Cloudflare Worker accepts anonymous showcase submissions from `ShowcaseSubmitModal`, auto-fills store metadata via `GET /lookup`, verifies Cloudflare Turnstile, rejects duplicate URLs against live `apps.md` and `projects.md`, and triggers `.github/workflows/showcase-submission.yml` to open an alphabetically sorted PR.

## Endpoints

- `GET /lookup?url=<encoded>`: Strict allowlist (`play.google.com`, `apps.apple.com`, `github.com`, `gitlab.com`, `codeberg.org`) with 1-hour edge caching to auto-fill app name and developer.
- `POST /submit`: Validates submission fields, confirmation checkbox, spam patterns, Turnstile (`hostname`, `action`, `challenge_ts`), catalog duplicates, and pending PR queue cap before dispatching the workflow.

## Abuse controls

- Strict `Origin` allowlist enforced on both `/lookup` and `/submit`.
- Per-IP edge rate limits using `caches.default` (3 submissions per 15 minutes; 30 lookups per 15 minutes).
- Open PR queue cap of 15 `showcase/add-*` pull requests (checked in both the Worker and the GitHub Actions workflow).
- Turnstile verification with hostname, action (`showcase-submit`), and 5-minute freshness checks, plus honeypot drop and spam pattern checks.

## Setup

1. Create a Cloudflare Turnstile widget for `nothingarchive.tech` in the Cloudflare dashboard.
   Save the **Site key** and **Secret key**.
2. Create a fine-grained GitHub Personal Access Token scoped only to `spike0en/nothing_archive`:
   - **Contents**: Read and write (required by GitHub for `repository_dispatch` and reading catalog files).
   - **Metadata**: Read.
3. Deploy the Worker from this directory:

```powershell
npx wrangler login
npx wrangler deploy
npx wrangler secret put TURNSTILE_SECRET_KEY
npx wrangler secret put GITHUB_TOKEN
```

4. Enable pull request creation for workflows under **Settings -> Actions -> General -> Workflow permissions**:
   - Select **Allow GitHub Actions to create and approve pull requests**.
5. Add two GitHub repository variables under **Settings -> Secrets and variables -> Actions -> Variables**:
   - `SHOWCASE_SUBMIT_ENDPOINT`: `https://<your-worker>.workers.dev/submit`
   - `SHOWCASE_TURNSTILE_SITE_KEY`: `<your-turnstile-site-key>`
6. Optional: add a free Cloudflare WAF rate-limiting rule for `POST /submit` (for example, 5 requests per 10 minutes per IP).
7. Redeploy the website workflow so Docusaurus embeds the public variables.

When those variables are unset, `ShowcaseSubmitModal` keeps **Guidelines** and **Edit on GitHub** with zero external scripts loaded.
