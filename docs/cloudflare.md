# Deploying to Cloudflare Workers (OpenNext)

The app is a server-rendered Next.js 16 app (API routes, admin, `src/proxy.ts`). On Cloudflare it runs as a
**Worker** built with the [OpenNext Cloudflare adapter](https://opennext.js.org/cloudflare)
(`@opennextjs/cloudflare`). Vercel is no longer used anywhere in the code: there is no `vercel.json` and no
`@vercel/*` package, and the admin configuration is stored in Redis.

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
| `KV_REST_API_URL`, `KV_REST_API_TOKEN` | Upstash Redis, **read-write** token (or `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN`). Besides the cache it holds the admin configuration (provider keys and order) in the `app-config` hash — without Redis the admin page cannot save anything |
| `ADMIN_DASHBOARD_PASSWORD` | `/admin/api-management` login |
| `RECAPTCHA_PROJECT_ID`, `RECAPTCHA_API_KEY` | reCAPTCHA Enterprise verification |
| *(optional)* `SCRAPFLY_API_KEY` | public-web fallback |
| *(optional)* `CACHE_TTL_*`, `HIKERAPI_MAX_CALLS_PER_REQUEST`, `PROVIDER_MAX_CALLS_PER_REQUEST`, `KEY_COOLDOWN_S`, `BREAKER_*` | see `docs/hybrid-backend.md` |

`process.env` is filled from the Worker's variables because of `nodejs_compat` and a compatibility date after 2025-04-01.

Keep these as type **Secret**, not plain text, and set only the names in the table above (not a whole `.env`: the
old `ADMIN_USERNAME`, `KV_URL`, `REDIS_URL`, `KV_REST_API_READ_ONLY_TOKEN` and `FEATURED_PROFILES_CACHE_TTL_HOURS` are
unused, and the first two Redis URLs contain the database password). Secrets survive `wrangler deploy`; plain-text
variables added only in the dashboard are removed by the next deploy, because `wrangler.jsonc` has no `vars`. To set or
restore the secrets from a shell without printing them, pipe a JSON object into
`npx wrangler secret bulk --name instaviewstories`.

## Moving the configuration out of Vercel Global Config

The provider keys and the provider order used to be stored in Vercel Global Config and are now read from the Redis
hash `app-config`. (The featured accounts moved to Cloudflare D1, see the next section.) Nothing is copied automatically, and **until it is, the new site has no provider
keys** (searches fall back to the limited public-web mode). Do this once, before pointing the domain at Cloudflare:

1. Get the old connection string: Vercel dashboard → the project → Settings → Environment Variables → `GLOBAL_CONFIG`
   (`https://edge-config.vercel.com/ecfg_…?token=…`), and the Upstash REST URL and read-write token.
2. Dry run (shows what would be copied, never prints a key), then copy — in PowerShell:

   ```powershell
   $env:OLD_GLOBAL_CONFIG = "https://edge-config.vercel.com/ecfg_...?token=..."
   $env:KV_REST_API_URL   = "https://....upstash.io"
   $env:KV_REST_API_TOKEN = "<read-write token>"
   node scripts/migrate-global-config-to-redis.mjs            # dry run
   node scripts/migrate-global-config-to-redis.mjs --apply    # copy (items already in Redis are left alone)
   ```
3. Open `/admin/api-management` on the new site and check the keys and the order, then press *Test connection*.
4. Delete `scripts/migrate-global-config-to-redis.mjs`. Alternatively skip the script and add the keys again in the
   admin page.

**Do not merge this to `main` while the Vercel project is still connected to GitHub.** Vercel would deploy it, and the
Vercel site would then read an empty Redis configuration. Run the migration first (or disconnect the repository from
the Vercel project).

## Featured accounts and their logos (Cloudflare D1)

The home page carousel ("Try it on some of the most-followed accounts on Instagram") reads its accounts from a D1
database, `instaviewstories` (binding `DB` in `wrangler.jsonc`), and the logo images are stored in it too, as BLOBs in
their own table. R2 would be the usual place for images, but it has to be enabled in the Cloudflare dashboard first;
these logos are a few KB each, so D1 does the job (94 KB for all twenty).

| Table | Holds |
| --- | --- |
| `featured_profiles` | one row per account: display name, category, a rounded follower count shown until real data exists, the carousel `position` and an `active` switch; plus the real name, follower count and verified flag |
| `featured_logos` | one image per account (`data` BLOB, `content_type`, `bytes`) — kept apart so listing the carousel never reads image bytes |

The logo of `natgeo` is served by the Worker at `/api/featured-logo/natgeo/` (cached by browsers for a day). If D1 can't
be read, the carousel falls back to the built-in list in `src/lib/story/featured-profiles.ts` (names and rounded counts,
initials in place of logos).

**Setting it up from scratch** (already done for this account):

```powershell
npx wrangler d1 create instaviewstories                         # then put the printed database_id in wrangler.jsonc
npx wrangler d1 migrations apply instaviewstories --remote      # creates the tables and the 20 accounts
$env:HERASCRAPE_API_KEY = "<a Herascrape API key>"
node scripts/populate-featured-profiles.mjs                     # real names, follower counts and logos into D1
npm run deploy
```

**Refreshing** the numbers or pictures: run `node scripts/populate-featured-profiles.mjs` again (`--dry-run` shows what
it would store, `--only natgeo,nike` limits it to some accounts). It costs about $0.0004 per account. A page view never
does this by itself.

**Changing the list** (add, remove, reorder): edit the rows in D1, e.g.

```powershell
npx wrangler d1 execute instaviewstories --remote --command "UPDATE featured_profiles SET active = 0 WHERE username = 'cnn'"
npx wrangler d1 execute instaviewstories --remote --command "INSERT INTO featured_profiles (username, display_name, category, country, fallback_followers, position) VALUES ('fcbarcelona', 'FC Barcelona', 'Football club', 'Spain', '110M', 21)"
node scripts/populate-featured-profiles.mjs --only fcbarcelona   # fetches its real data and logo
```

## Leaving Vercel completely — checklist

1. Provider keys and order are in Redis (migration above), and the featured accounts and their logos are in D1
   (next section).
2. `instaviewstories.com` is on Cloudflare DNS (add the site in Cloudflare, switch the nameservers at the registrar,
   keep the email-forwarding MX/SPF records) and attached to the Worker (below).
3. Disconnect the repository in Vercel (Project → Settings → Git) and delete the Vercel project, its Global Config and
   Blob stores, and the leftover `GLOBAL_CONFIG` / `BLOB_READ_WRITE_TOKEN` variables.
4. Revoke any Vercel tokens that were ever pasted anywhere (Vercel → Account Settings → Tokens).

## Domain

`instaviewstories.com` and `www.instaviewstories.com` are attached to the Worker as Custom Domains by the `routes` in
`wrangler.jsonc` (the zone must be on the same Cloudflare account; at the registrar the nameservers point to Cloudflare,
and the email-forwarding MX/SPF records are kept in Cloudflare DNS). `src/proxy.ts` redirects `www` to the apex. The
`workers.dev` URL is switched off on purpose: search is only accepted from the real domain (origin check and reCAPTCHA),
and the admin page lives at `https://instaviewstories.com/admin/api-management/`. Turn on **SSL/TLS → Edge Certificates → Always Use HTTPS**: in a local test the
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
