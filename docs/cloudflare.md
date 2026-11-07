# Deploying to Cloudflare Workers (OpenNext)

The app is a server-rendered Next.js 16 app (API routes, admin, `src/proxy.ts`). On Cloudflare it runs as a
**Worker** built with the [OpenNext Cloudflare adapter](https://opennext.js.org/cloudflare)
(`@opennextjs/cloudflare`). It still deploys on Vercel unchanged; the Cloudflare files are ignored there.

## What is in the repo

| File | Purpose |
|---|---|
| `wrangler.jsonc` | Worker config: name, `nodejs_compat`, assets, `IMAGES` binding (next/image), self-reference |
| `open-next.config.ts` | OpenNext config. No incremental cache — pages render per request and results are cached in Redis by the app |
| `public/_headers` | Long-lived caching for `/_next/static/*` |
| `package.json` scripts | `preview` (build + run in local workerd), `deploy` (build + deploy), `upload` |

## Requirements

- **Workers Paid plan** ($5/month). The Worker is about **5.6 MiB gzipped**; the Free plan allows 3 MiB, Paid 10 MiB.
  Most of it is the 123 language catalogs (`messages/*.json`, 8 MiB), which end up bundled twice (server render and
  route handlers). Getting under 3 MiB would mean serving the catalogs from static assets instead of bundling them.
- **Next.js >= 16.4.5** (adapter requirement; it also fixes the critical advisories present up to 16.4.0).
- The lock file must be valid for **npm 10.9.2** (what the Cloudflare build container uses). npm 11 leaves out the
  dependencies of platform-specific optional packages and `npm ci` then fails. After changing dependencies run
  `npx npm@10.9.2 install` (or `--package-lock-only`) before pushing, and check with
  `npx npm@10.9.2 ci --dry-run`.

## Workers Builds (GitHub) settings

- **Production branch:** `main` (it must contain these files and the lock file fix).
- **Build command:** `npx opennextjs-cloudflare build`
- **Deploy command:** `npx opennextjs-cloudflare deploy`
- **Worker name:** must equal `name` in `wrangler.jsonc` (`instaviewstories`). Change either one to match.

### Variables

Build variables (Settings → Build → *Variables and secrets*) — inlined into the browser bundle at build time:

| Name | Notes |
|---|---|
| `NEXT_PUBLIC_SITE_URL` | e.g. `https://instaviewstories.com` |
| `NEXT_PUBLIC_RECAPTCHA_SITE_KEY` | reCAPTCHA Enterprise site key |

Runtime variables and secrets (Worker → Settings → *Variables and secrets*):

| Name | Notes |
|---|---|
| `GLOBAL_CONFIG` | Vercel Global Config connection string (`https://edge-config.vercel.com/ecfg_…?token=…`). Vercel injects it automatically; on Cloudflare it has to be set by hand. Holds the provider keys and order |
| `VERCEL_API_TOKEN` | Lets the admin page and the key clean-up write to Global Config |
| `KV_REST_API_URL`, `KV_REST_API_TOKEN` | Upstash Redis (or `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN`) |
| `ADMIN_DASHBOARD_PASSWORD` | `/admin/api-management` login |
| `RECAPTCHA_PROJECT_ID`, `RECAPTCHA_API_KEY` | reCAPTCHA Enterprise verification |
| *(optional)* `SCRAPFLY_API_KEY` | public-web fallback |
| *(optional)* `CACHE_TTL_*`, `HIKERAPI_MAX_CALLS_PER_REQUEST`, `PROVIDER_MAX_CALLS_PER_REQUEST`, `KEY_COOLDOWN_S`, `BREAKER_*` | see `docs/hybrid-backend.md` |

`process.env` is filled from the Worker's variables because of `nodejs_compat` and a compatibility date after 2025-04-01.

## Domain

Add `instaviewstories.com` and `www.instaviewstories.com` as Custom Domains of the Worker (or routes). `src/proxy.ts`
redirects `www` to the apex. Turn on **SSL/TLS → Edge Certificates → Always Use HTTPS**: in a local test the
http→https redirect from `proxy.ts` kept its `http://` scheme, which would loop if plain-HTTP requests reached the Worker.

## Testing locally

`npm run preview` builds and runs the Worker in a local `workerd`. It reads `.dev.vars` (git-ignored) for variables.
Windows is only partly supported by the adapter (it recommends WSL); the build and preview did work on Windows.

Checked in a local workerd before the first deploy: pages (`/`, `/es/`, `/about-us/`, `/profile/<user>/` from the
Redis cache), every `proxy.ts` behaviour (language detection and `NEXT_LOCALE` cookie redirects, `/en/` → `/`,
www → apex, removed locales, trailing slash), `/api/*`, the image proxy (`/api/download?inline=1`, incl. its
Instagram-only host guard), `/_next/image`, `immutable` caching of static files, and admin login + page.

## Known limitations / risks

- **Node.js middleware is experimental** in the adapter (`src/proxy.ts` runs through it). It worked in every local check
  above, but watch the first days of logs.
- **Startup time:** Cloudflare rejects a Worker whose startup takes more than 1 s of CPU. The server bundle is
  ~29 MiB raw. Locally the first request took ~12 s (not comparable: local dev overhead), so whether Cloudflare accepts it
  is only known at deploy time. If the deploy fails with a startup-time error, the language catalogs are the thing to
  slim down.
- The `glob` advisory reported by `npm audit` comes from the adapter's build-time tool `@node-minify`; it is not in the
  deployed Worker.
