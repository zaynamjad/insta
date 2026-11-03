# Hybrid backend: shared cache, Instaloader tier, HikerAPI credit controls

This describes what the backend does between a visitor's search and a paid
provider call, why it is built that way, and — importantly — what was
**measured** versus **assumed**. Nothing here claims a credit saving that has
not been measured; see [Verifying that usage decreased](#verifying-that-hikerapi-usage-decreased).

## Architecture

```
search / tab open
  → input validation + username normalization   (validation.ts)
  → visitor rate limit                          (route handlers, unchanged)
  → shared cache lookup (Redis)                 (shared-cache.ts, lookup-support.ts)
  → request deduplication (Redis lock)          (shared-cache.ts)
  → feature-specific provider router            (provider-router.ts)
       → the admin-ranked provider chain: 1st → 2nd → 3rd … (up to "providers tried per lookup")
            Instaloader · Scrape Creators · HikerAPI · TikHub · RocketAPI
  → normalization into the existing response schema
  → cache successful results only               (TTL per feature)
  → existing frontend-compatible JSON
```

Everything lives inside the existing Next.js/Vercel project. The one new
runtime is a small **Python Vercel Function** (`api/ig_fetch.py`); there is no
external worker.

## Ranked provider chain

All five data sources sit in **one ordered list**, chosen on `/admin/api-management`
under "Provider priority & failover": each provider gets a position (1st =
Primary, 2nd = Secondary, 3rd, 4th, 5th) and an Enabled switch, and a single
setting says how many providers one lookup may try (1 = no failover).

For every lookup the router walks the list and keeps providers that are
enabled, have credentials (or, for Instaloader, are switched on and correctly
configured) and actually support that operation, then tries the first
`providersTried` of them in order. It moves to the next only after a
*retryable* failure (timeout, 429, empty balance, 5xx, login wall, malformed
response). Invalid input and definitive answers (including "not found") stop
the chain, each provider is tried at most once per lookup, a provider whose
circuit is open is skipped, and each paid provider has its own per-request call
budget. So "1st fails → 2nd fails → 3rd answers" costs at most one failed
attempt per provider, never a loop.

- **Default order:** Instaloader (off unless `INSTALOADER_ENABLED=true`) → Scrape Creators → HikerAPI → TikHub → RocketAPI; up to 3 tried. TikHub and RocketAPI only join once a key is added.
- **Existing saved settings keep working:** the old `primary` + `fallbackEnabled` pair is converted (Primary first, the other original provider second, 2 tried or 1 if failover was off) until the admin saves the new form.
- **Stories** skip providers without a Stories endpoint (Scrape Creators; Instaloader), so for a Stories lookup the chain is effectively "the next ranked provider that has one".
- A save is rejected unless at least one enabled provider has an API key.

### TikHub (tikhub.io)

GET + `Authorization: Bearer <token>` against `https://api.tikhub.io`. Prices published in its docs: profile (`v1/fetch_user_info_by_username_v2`) $0.001; Stories, posts, highlights, highlight items and single post (`v2/…`) $0.002 each — so profile + Stories is $0.003. Stories, posts and highlights accept the username directly (a cached user id is used when we have one). Credits left: `GET /api/v1/tikhub/user/get_user_info` → `balance` and `free_credit` in USD, shown on the admin page per key. Posts and Reels come from one call (Instagram's feed marks Reels with `product_type: "clips"`).

### RocketAPI (rocketapi.io)

POST `https://v1.rocketapi.io/<method>` with `Authorization: Token <key>`; the answer is wrapped as `{status:"done", response:{status_code, body}}` where `status_code` is Instagram's. Endpoints: `instagram/user/get_web_profile_info`, `…/get_stories` (ids), `…/get_media_by_username`, `…/get_highlights` (id), `instagram/highlight/get_stories` (ids), `instagram/media/get_info_by_shortcode`. Stories and Highlights need a numeric user id, so without a cached one it first fetches the profile (one extra call). Credits left: `GET /usage` plus the `x-ratelimit-requests-remaining/-limit` headers; the `/usage` body's field names are not published, so it is read by meaning and otherwise shown as raw numbers. RocketAPI publishes no per-request price, so only call counts are metered, and it states failed requests are not charged.

### Several keys for one provider (e.g. two RocketAPI accounts)

Add as many keys as you like for a provider; they are tried in the order shown on its card. For RocketAPI, when a key fails the **next RocketAPI key is used immediately, in the same lookup** — the router only moves on to the next provider once every usable RocketAPI key has failed.

RocketAPI reports key problems as an ordinary HTTP 200 with `{"status":"error","message":"..."}` (an invalid token is exactly that) and doesn't document the messages, so rotation does **not** depend on recognising the wording: any failing answer that could be about the key — an error envelope or a non-OK HTTP status — moves to the next key. RocketAPI states it never charges failed requests, so the extra attempts cost nothing. Only a timeout / network failure or an Instagram-side refusal inside a normal answer stops at once (those say nothing about the key).

What is remembered, so later lookups don't re-try a dead key first:
- **Hard mark** (`KEY_COOLDOWN_S`, default 10 min): RocketAPI says the key is out of credits (HTTP 402 or wording about balance / credits / quota) or rejected (401/403, "invalid access token"). The key is skipped without spending a call.
- **Soft mark** (2 min): the key failed in a way we couldn't classify, **and a later key then succeeded on the same lookup** — proof the failure was that key's. It goes to the back of the line but is still tried as a last resort, so a flaky run can never switch RocketAPI off.
- **No mark**: rate limits (429 / "rate limit" wording), and any failure that hits every key (a general problem, not a key's).
- A marked key comes back by itself after its cooldown, or at once when **Test connection** shows credits left. The admin card shows "Out of credits / Rejected / Failing — skipped for ~N min" beside the key. Marks are stored in Redis as a short fingerprint of the key, never the key itself; replacing a key in the admin gives it a fresh state.
- When every key is hard-marked, a lookup fails instantly (zero calls) and the router falls back to the next provider.
- The per-request call budget gets one extra attempt per additional key, so working through dead keys can't use it up before a good key is reached.
- **Exhausted RocketAPI keys are removed from the list automatically.** When a key looks out of credits (RocketAPI said so, or it failed where the next key worked), `key-retirement.ts` asks RocketAPI's own `/usage` for that key and, **only if it reports 0 requests left**, deletes the key from the admin list (after the visitor's lookup has been answered). A removed key is gone — the app keeps no copy — so there is no removal on a hunch: if `/usage` errors, can't be read, or shows anything above 0, the key is kept (and still skipped for a while) and can be removed by hand. One removal runs at a time (Redis lock) so overlapping lookups can't bring a removed key back; a failed write (e.g. no `VERCEL_API_TOKEN`) leaves the key in the list but still skipped. The admin card lists what was removed (label and a masked fragment, never the key); top the account up and add its key again to use it. Only RocketAPI does this.
- `/usage` answers a bad key with HTTP 200 + `{"status":"error"}`; that is now reported as "rejected", not "Key OK". "Requests left" is also worked out as limit − used when that is all the usage body reports.
- The admin "Recent requests" log now includes RocketAPI's own message (keys redacted) — e.g. "RocketAPI could not complete the request: <message>" — so an unexpected answer can be identified.

## Instagram images the browser refuses (profile pictures)

Instagram's CDN marks some images — about one in eight profile pictures — `Cross-Origin-Resource-Policy: same-origin`. The URL is valid and fetches fine from a server, but browsers refuse to show it on any other site (Chrome reports `ERR_BLOCKED_BY_RESPONSE.NotSameOrigin`), which shows as a broken image. Stories and post media are served cross-origin and are unaffected.

`FallbackImage` (used for the profile picture in the search result, on `/profile/<user>/` and in the story viewer) tries the CDN URL directly, then retries through our own `/api/download?inline=1` proxy (Instagram hosts only), and finally shows the initials instead of a broken-image icon. Normal pictures never touch the proxy. The proxy gives avatar loads their own rate-limit bucket (so they can't use up a visitor's search quota) and a CDN-cacheable response with `Cross-Origin-Resource-Policy: cross-origin`.

## Files

Created:
- `api/ig_fetch.py` — Instaloader as a Vercel Python Function (profile + first page of posts).
- `requirements.txt` — `instaloader==4.15.5`.
- `vercel.json` — function limits for `api/ig_fetch.py`.
- `src/lib/story/hybrid-config.ts` — environment configuration with defaults and clear errors.
- `src/lib/story/shared-cache.ts` — Redis cache-aside, locks, request de-duplication.
- `src/lib/story/lookup-support.ts` — TTL rules, media-URL expiry, shared profile entry.
- `src/lib/story/instaloader-provider.ts` — client for the Python function.
- `src/lib/story/circuit-breaker.ts` — Redis-backed per-provider circuit breaker.
- `src/lib/story/call-budget.ts` — per-visitor-request cap on paid HTTP calls (`budgetForKeys` adds one attempt per extra key).
- `src/lib/story/key-health.ts` — remembers keys that are out of credits or rejected, so lookups skip them.
- `src/lib/story/usage.ts` — HikerAPI billable-unit metering, monthly thresholds, TikHub USD / RocketAPI call metering, cache hit/miss metrics.
- `src/lib/story/tikhub-provider.ts`, `rocketapi-provider.ts` — the two newer providers; `tikhub-balance.ts`, `rocketapi-balance.ts` — credits left.
- `src/lib/story/instagram-normalize.ts` — shared, tolerant normalizer for the Instagram JSON those two vendors pass through (mobile-app and web/GraphQL shapes); an unrecognised response is an error, never an empty result.
- Tests: `shared-cache`, `hybrid-router`, `lookup`, `hikerapi-provider`, `instaloader` (+ `fake-redis.ts` helper).

Modified:
- `provider-settings.ts` (ranked `order` + `maxProviders` + per-provider `enabled`, legacy-settings conversion), the admin page and its `settings` / `test` routes (priority table, credits left, TikHub and RocketAPI cards, usage),
- `provider-router.ts` (one ranked chain including Instaloader, `getStories`, circuit breaker, fallback reasons),
  `provider.ts` (optional `getStories`, `RequestHints`), `index.ts` (per-request clients and budget),
  `hikerapi-provider.ts` (budget, metering, `getStories` by id, failures no longer become empty lists),
  `scrapecreators-provider.ts` (passes through the numeric user id when present),
  `lookup.ts`, `posts-lookup.ts`, `highlights-lookup.ts`, `post-lookup.ts`, `highlight-lookup.ts` (shared cache),
  `provider-stats.ts` / `provider-settings.ts` (log record fields, labels), `types/profile.ts` (internal `userId`),
  the admin page (usage and status section).
- Removed: `cache.ts` (per-instance in-memory cache; superseded by `shared-cache.ts`).

## Routing rules

| Feature | Cache | Provider order |
|---|---|---|
| Profile metadata + picture | `profile:v1:<user>`, 6 h | The ranked chain (Instaloader first only if it is ranked first and switched on) |
| Active Stories | `stories:v1:<user>`, 2 min | The ranked chain **minus** Scrape Creators and Instaloader (no anonymous Stories): HikerAPI, TikHub, RocketAPI in rank order. Fetched by user id when known. |
| Posts, Photos, Videos, Reels | `posts:v1:<user>`, 30 min | The ranked chain. One list; the UI filters by `isReel`. |
| Highlights tray | `highlights:v1:<user>`, 6 h | The ranked chain minus Instaloader |
| One highlight / one post by URL | `…:v1:<id>`, 1 h | The ranked chain minus Instaloader |
| "Not found" | 30 s | — |
| Private profile, empty lists | 10 min | — |

Rules applied to every request:
- A cached answer is returned without any provider call.
- Instaloader is tried only for what it can serve, only when enabled and configured, and only while its circuit is closed.
- Invalid usernames are rejected before the cache or any provider is touched. A non-retryable provider error (invalid input, bad credentials) never triggers a fallback. A confirmed "no such profile" is a definitive answer and is not second-guessed with a paid call.
- Each provider is tried at most once per lookup, in the admin's rank order, up to "providers tried per lookup". No loops.
- Failures, timeouts, rate limits and malformed answers are never cached. A non-OK answer from HikerAPI's posts/highlights endpoints is an error, not an empty list.

## Cache and de-duplication

- Redis via the existing `@upstash/redis` client (`UPSTASH_REDIS_REST_*` or the Marketplace's `KV_REST_API_*`).
- On a miss one request takes a 20 s lock (`SET NX EX`), re-checks the cache, loads, stores, and releases the lock (only if it is still the owner). Concurrent identical requests wait up to 10 s for that result instead of calling upstream; if it never appears they load themselves.
- Same-instance requests also share one in-flight promise.
- Cached lifetimes are shortened to stay inside the signed-URL expiry (`oe=` query parameter) of the media inside them, minus 5 minutes; data whose media is about to expire is not cached.
- Without Redis the cache falls back to **per-process memory**. That is not shared across invocations, a warning is logged once in production, and the admin page shows "per-instance only". Nothing pretends otherwise.
- Only public profile data is cached; no credentials, cookies or visitor data.

## HikerAPI credit accounting

Billable units come from HikerAPI's own OpenAPI notes and are recorded per
endpoint in Redis (`api-usage:hikerapi:<YYYY-MM>`; query strings, so
usernames, are stripped):

| Endpoint | Units |
|---|---|
| `/v2/user/by/username` | 1 |
| `/v2/user/stories`, `/v1/user/stories` | **2** |
| `/v1/user/highlights`, `/v2/user/highlights` | **2** |
| `/v2/user/stories/by/username`, `…/highlights/by/username` | **3** (not used; the by-id forms are cheaper) |
| `/v1/user/medias/chunk`, `/v1/highlight/by/url`, `/v1/media/by/code` | not stated; counted as 1 and labelled "price assumed" |

HikerAPI bills any successful response (including 400/403/404) and not 5xx;
429 and no-response are treated as unbilled. `HIKERAPI_MONTHLY_UNIT_LIMIT`
enables 80 % / 100 % threshold alerts (a `console.warn` once per month per
threshold, and shown in the admin page). `HIKERAPI_MAX_CALLS_PER_REQUEST`
(default 4) caps HTTP calls one visitor request can make, key rotation
included.

Each attempt's record (admin "Recent requests", Redis) holds timestamp, feature
(operation), provider, success, fallback flag and reason, duration and a
short error class. Cache hits/misses per feature are counted separately.
Secrets, headers and payloads are never logged.

Expected effect on HikerAPI units (before → after, **calculated, not measured**):

| Action | Before | After |
|---|---|---|
| Search, cold | 3 (profile 1 + stories 2) | 2 if a profile source supplied the user id (Instaloader, or Scrape Creators when its response includes `id`); otherwise 3 |
| Search, profile warm (≤ 6 h) | 3 | 2; **0** if stories also cached (≤ 2 min) |
| Posts tab | 2 (user 1 + list 1) | 1 with id; **0** with Instaloader or when the profile reports 0 posts |
| Highlights tray | 3 | 2 with id |
| Repeat of any of the above on another instance | repeated | **0** (shared cache) |

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `UPSTASH_REDIS_REST_URL` / `_TOKEN` (or `KV_REST_API_URL` / `_TOKEN`) | — | Shared cache, locks, breaker, metrics. Already used by the app. |
| `INSTALOADER_ENABLED` | off | `true` turns the Instaloader tier on. |
| `INSTALOADER_SECRET` | — | Required when enabled. Shared secret between the app and the Python function (`x-instaloader-secret`). Set the same value for both. |
| `INSTALOADER_URL` | `https://$VERCEL_PROJECT_PRODUCTION_URL/api/ig_fetch/` | Only needed outside Vercel. Must be https (localhost may use http). |
| `INSTALOADER_TIMEOUT_MS` | 5000 | Per-request timeout, both in the client and inside the function. |
| `CACHE_TTL_PROFILE_S` / `_STORIES_S` / `_POSTS_S` / `_HIGHLIGHTS_S` / `_MEDIA_S` / `_NEGATIVE_S` / `_SHORT_S` | 21600 / 120 / 1800 / 21600 / 3600 / 30 / 600 | Cache lifetimes in seconds. |
| `HIKERAPI_MAX_CALLS_PER_REQUEST` | 4 | HikerAPI HTTP calls per visitor request. |
| `PROVIDER_MAX_CALLS_PER_REQUEST` | 4 | The same cap for TikHub and RocketAPI (each has its own budget). |
| `HIKERAPI_MONTHLY_UNIT_LIMIT` | 0 (off) | Estimated billable units per month, for alerts. |
| `KEY_COOLDOWN_S` | 600 | How long a key that is out of credits (or rejected) is skipped before being tried again. |
| `BREAKER_FAILURE_THRESHOLD` / `_FAILURE_WINDOW_S` / `_OPEN_S` | 3 / 60 / 300 | Circuit breaker. |

All provider keys (HikerAPI, Scrape Creators, TikHub, RocketAPI) are managed in
the admin panel (`/admin/api-management`); no provider key is read from an
environment variable. The provider order is also set there, not in env. Enabled but
misconfigured Instaloader is skipped (logged once, shown in the admin page);
it never breaks a request.

## Python runtime

`api/ig_fetch.py` is a plain `BaseHTTPRequestHandler` Vercel Function. Vercel
installs `requirements.txt` (`instaloader==4.15.5`) and ran it on its default
Python runtime when deployed (pin a version with `.python-version` or
`pyproject.toml` if you need one). `vercel.json` sets `maxDuration` to 15 s.
The file is named `ig_fetch.py` — not `instaloader.py` — because a module with
that name would shadow the package it imports. Because the app uses
`trailingSlash: true`, the function is called at `/api/ig_fetch/`.

Safety properties: it requires the shared secret; accepts only `profile` and
`posts`; validates the username; makes no retries (`max_connection_attempts=1`)
and never sleeps out a rate limit (a custom `RateController` raises instead);
uses no login/session/cookies and writes no files; returns only a category
(`rate_limited`, `login_required`, `not_found`, `timeout`, …), never stack
traces; and fetches only the first page (≤ 12 posts).

## Measured results and known limitations

Measured on 2026-10-27 from a real Vercel preview deployment (and once from
a residential IP as a control):

- The Python function builds, deploys and authenticates correctly; bad secret → 401, unsupported feature → 422.
- **Anonymous `Profile.from_username` failed from Vercel's network** for both public profiles tried (`nasa`, `instagram`): Instagram returned a body that was not JSON (a login wall), surfaced as `upstream_error`.
- The control request from a residential IP got **HTTP 429**.
- This agrees with `docs/story-retrieval-limitations.md`: anonymous Instagram access degrades within a few requests. **Instaloader is therefore disabled by default** and must not be assumed to work. If you enable it, the circuit breaker stops it after three consecutive failures for five minutes, so a blocked Instaloader costs a short delay, not repeated waits, and every failed request still gets its answer from the paid providers.
- **Stories and Highlights are not available anonymously** through Instaloader (login required) and are not attempted. Do not add a login/session to work around this.
- No live end-to-end search through the app was run: the public search endpoint requires a reCAPTCHA token and the provider keys live in the admin panel. The provider, router, cache, metering and lookup logic are covered by mocked tests only.
- `/v1/user/medias/chunk` is marked deprecated by HikerAPI and may 404 for accounts that have posts; that is now an error (and a fallback trigger) instead of a cached empty list. Moving to `/g2/user/medias` needs a live key to verify and was not done.
- Whether Scrape Creators' profile response includes the numeric `id` is unverified; without it the Stories step still works but costs the old 3 units.
- **TikHub and RocketAPI were built from their published endpoint docs and RocketAPI's official Python SDK, not from live responses.** Neither vendor documents the response bodies (TikHub types `data` as a string; RocketAPI's examples don't load), so the normalizer accepts the two Instagram shapes they pass through and fails loudly (retryable error → next provider) on anything else. Tests use mocked responses in those shapes. **Before relying on either, run one search per feature with a real key** and watch the admin request log; any "unexpected … response" error names what to adjust.
- Whether TikHub's `fetch_user_posts` / RocketAPI's `get_media_by_username` include Reels in the same list is assumed (Instagram's user feed does). If the Reels tab stays empty, add the vendors' dedicated reels endpoints.
- TikHub's `get_user_info` and RocketAPI's `/usage` carry no published price, so they are called on every admin page load for credits-left; if either vendor turns out to bill them, switch the page to the "Test connection" button only.
- Circuit-breaker recovery is time-based (no single half-open probe): after the open period a fresh run of failures is needed to re-open it.

## Deploying

1. Make sure Redis is provisioned (it already is for this project).
2. Deploy as usual (`vercel deploy` / git push). `requirements.txt` and `vercel.json` are picked up automatically; with none of the new variables set, behavior is the existing providers plus the shared cache.
3. To try Instaloader: set `INSTALOADER_SECRET` (e.g. `openssl rand -hex 24`) and `INSTALOADER_ENABLED=true` in Vercel → Settings → Environment Variables, redeploy, and watch the admin page. Turn it off again if the request log shows it failing — it costs nothing to leave off.
4. Optionally set `HIKERAPI_MONTHLY_UNIT_LIMIT` to match your plan.

## Verifying that HikerAPI usage decreased

1. Before deploying, note HikerAPI's balance (`/sys/balance` is free; the admin page shows it) and the admin month-to-date units.
2. After deploying, run a fixed script against the live site: 10 distinct, never-searched public usernames, one search each (Stories tab only). Expect about 20 units with the id available (30 without) on HikerAPI; compare with the balance delta.
3. Repeat the same 10 searches immediately: expect ~0 new units (stories cached 2 min) and, after 2 minutes, 20 (profiles still cached).
4. Open Posts and Highlights on a few profiles: expect 1 and 2 units each, not 2 and 3.
5. In the admin page confirm per-endpoint calls/units match the balance delta, that cache hit rates rise over days, and that no threshold alert fired unexpectedly.
6. Judge savings only from the HikerAPI balance/invoice over a comparable period — not from these expectations.
