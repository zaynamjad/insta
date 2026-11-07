# Provider backend: shared cache, ranked providers, credit and config-read controls

This describes what the backend does between a visitor's search and a paid
provider call, why it is built that way, and — importantly — what was
**measured** versus **assumed**. Nothing here claims a credit saving that has
not been measured; see [Verifying that usage decreased](#verifying-that-hikerapi-usage-decreased).

TikHub and the Instaloader tier (a Python function) were removed on
2026-11-06. See [Removed providers](#removed-providers) for what is left over
in production and how to clean it up.

## Architecture

```
search / tab open
  → input validation + username normalization   (validation.ts)
  → visitor rate limit                          (route handlers, unchanged)
  → shared cache lookup (Redis)                 (shared-cache.ts, lookup-support.ts)
  → request deduplication (Redis lock)          (shared-cache.ts)
  → only on a miss: provider setup              (index.ts → provider-config.ts, ≤ 1 config read from Redis)
  → feature-specific provider router            (provider-router.ts)
       → the admin-ranked provider chain: 1st → 2nd → 3rd (up to "providers tried per lookup")
            Scrape Creators · HikerAPI · RocketAPI
  → normalization into the existing response schema
  → cache successful results only               (TTL per feature)
  → existing frontend-compatible JSON
```

Everything lives inside the one Next.js app (deployed on Cloudflare Workers, see
[cloudflare.md](cloudflare.md)); there is no external worker and no Python runtime.

## Config reads (provider keys and settings)

Provider keys, the routing settings and the featured accounts live in **one
Redis hash (`app-config`)** in the Upstash database the app already uses for
its cache (`src/lib/config-store.ts`). Until 2026-11-07 they lived in Vercel
Global Config, whose reads were billed (50,000 a month on the Hobby plan); the
app used to read each item separately on every lookup, and again inside each
provider call — 5 reads per lookup before the Redis cache was even checked,
about 15–30 per visitor — which exhausted that quota. A Redis command is far
cheaper, but one round trip per item per lookup is still wasteful, so the
snapshot design below was kept.

`src/lib/story/provider-config.ts` is now the only reader and writer:

- **One read for everything:** `hmget app-config hikerApiKeys scrapeCreatorsKeys rocketApiKeys apiProviderSettings`.
- **In-memory snapshot** per server instance for `PROVIDER_CONFIG_CACHE_TTL_S` (default **60 s**, max 600, `0` disables). Every key/settings helper (`getAllApiKeys`, `getStoredKeys`, `getProviderSettings`, the providers' own key checks) reads the snapshot, so repeated calls within a request cost nothing.
- **Concurrent dedupe:** simultaneous callers on a cold or expired snapshot share one in-flight read.
- **Lazy provider setup:** lookups build the provider (and so touch the snapshot) only on a Redis cache miss, so a cached answer makes **no** config read.
- **Profile page:** `generateMetadata` and the page share one lookup per request (`React.cache`).
- **Outages:** a failed read keeps serving the last good snapshot and retries after 5 s; with no snapshot yet it degrades to "no keys" (as before). Errors are logged without values.

Admin changes and staleness:

- A save in `/admin/api-management` is applied **immediately on the instance that saved it** (`applyConfigWrite`, called by `writeConfigItem`), and a read that was already in flight is discarded so it can't overwrite the new value. Other instances pick the change up within one TTL; the admin notice says so ("other servers pick it up within 60 seconds").
- **Read-modify-write paths never use the snapshot.** Adding / replacing / removing a key, the settings validation, "Test connection", automatic RocketAPI key retirement and the admin page itself read fresh from Redis (bypassing the snapshot). These fresh reads **throw** on failure, so a failed read can never be written back as an empty list (previously a read error during "add" would have replaced every other key with just the new one).
- Removed or exhausted RocketAPI keys are also skipped at once on every instance through `key-health` (Redis), independent of the snapshot.

Expected reads (calculated, not measured): at most **1 per server instance per TTL while it is serving cache misses**, plus 1 per admin page load or admin save. Per visitor that is ~0 (most lookups are cache hits or share the instance's snapshot), down from 15–30. A single instance that is continuously busy for a whole month would use at most ~43,200 config reads at the 60 s default — so if usage stays high, raise `PROVIDER_CONFIG_CACHE_TTL_S` (e.g. 300 → ≤ 8,640 per instance-month); admin saves still apply immediately on the saving instance either way. Check the Upstash usage dashboard (commands per day) after deploying.

## Ranked provider chain

The three providers sit in **one ordered list**, chosen on `/admin/api-management`
under "Provider order": each provider gets a position (1st = Primary, 2nd, 3rd)
and an Enabled switch, and a single setting says how many providers one lookup
may try (1 = no failover).

For every lookup the router walks the list and keeps providers that are
enabled, have at least one API key and actually support that operation, then
tries the first `maxProviders` of them in order. It moves to the next only
after a *retryable* failure (timeout, 429, empty balance, 5xx, login wall,
malformed response). Invalid input and definitive answers (including "not
found") stop the chain, each provider is tried at most once per lookup, a
provider whose circuit is open is skipped, and each paid provider has its own
per-request call budget. So "1st fails → 2nd fails → 3rd answers" costs at
most one failed attempt per provider, never a loop.

- **Default order:** Scrape Creators → HikerAPI → RocketAPI; all 3 may be tried. A provider only joins once it has a key.
- **Existing saved settings keep working:** entries for the removed providers (`tikhub`, `instaloader`) are ignored when read, the remaining providers keep their relative order and switches, and a depth above 3 is capped at 3. The stored value is only rewritten when the admin next saves. The older `primary` + `fallbackEnabled` pair is still converted (Primary first, the other original provider second, 2 tried or 1 if failover was off).
- **Stories** (and the combined profile-with-stories call) skip Scrape Creators, which has no Stories endpoint, so for a Stories lookup the chain is "the next ranked provider that has one" (HikerAPI or RocketAPI).
- A save is rejected unless at least one enabled provider has an API key.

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
- **Exhausted RocketAPI keys are removed from the list automatically.** When a key looks out of credits (RocketAPI said so, or it failed where the next key worked), `key-retirement.ts` asks RocketAPI's own `/usage` for that key and, **only if it reports 0 requests left**, deletes the key from the admin list (after the visitor's lookup has been answered). The list is re-read fresh (uncached) before the write. A removed key is gone — the app keeps no copy — so there is no removal on a hunch: if `/usage` errors, can't be read, or shows anything above 0, the key is kept (and still skipped for a while) and can be removed by hand. One removal runs at a time (Redis lock) so overlapping lookups can't bring a removed key back; a failed read or write (e.g. Redis unavailable) leaves the key in the list but still skipped. The admin card lists what was removed (label and a masked fragment, never the key); top the account up and add its key again to use it. Only RocketAPI does this.
- `/usage` answers a bad key with HTTP 200 + `{"status":"error"}`; that is reported as "rejected", not "Key OK". "Requests left" is also worked out as limit − used when that is all the usage body reports.
- The admin "Recent requests" log includes RocketAPI's own message (keys redacted) — e.g. `RocketAPI could not complete the request: <message>` — so an unexpected answer can be identified.

## Instagram images the browser refuses (profile pictures)

Instagram's CDN marks some images — about one in eight profile pictures — `Cross-Origin-Resource-Policy: same-origin`. The URL is valid and fetches fine from a server, but browsers refuse to show it on any other site (Chrome reports `ERR_BLOCKED_BY_RESPONSE.NotSameOrigin`), which shows as a broken image. Stories and post media are served cross-origin and are unaffected.

`FallbackImage` (used for the profile picture in the search result, on `/profile/<user>/` and in the story viewer) tries the CDN URL directly, then retries through our own `/api/download?inline=1` proxy (Instagram hosts only), and finally shows the initials instead of a broken-image icon. Normal pictures never touch the proxy. The proxy gives avatar loads their own rate-limit bucket (so they can't use up a visitor's search quota) and a CDN-cacheable response with `Cross-Origin-Resource-Policy: cross-origin`.

## Files

- `src/lib/story/provider-config.ts` — the only config reader and writer: one `hmget`, in-memory snapshot, dedupe, fresh reads, write-through (`writeConfigItem`).
- `src/lib/story/key-store.ts` / `provider-settings.ts` — parse keys and settings from the snapshot; fresh variants for admin read-modify-write.
- `src/lib/config-store.ts` — the Redis hash (`app-config`) that holds the configuration; throws when Redis is missing or fails, so "couldn't read" is never mistaken for "no keys".
- `src/lib/story/index.ts` — `getProvider()` (built from one snapshot) and `lazyProvider()`.
- `src/lib/story/hybrid-config.ts` — environment configuration with defaults.
- `src/lib/story/shared-cache.ts` — Redis cache-aside, locks, request de-duplication.
- `src/lib/story/lookup-support.ts` — TTL rules, media-URL expiry, shared profile entry (accepts a lazy provider).
- `src/lib/story/circuit-breaker.ts` — Redis-backed per-provider circuit breaker.
- `src/lib/story/call-budget.ts` — per-visitor-request cap on paid HTTP calls (`budgetForKeys` adds one attempt per extra key).
- `src/lib/story/key-health.ts` — remembers keys that are out of credits or rejected, so lookups skip them.
- `src/lib/story/usage.ts` — HikerAPI billable-unit metering, monthly thresholds, RocketAPI call metering, cache hit/miss metrics.
- `src/lib/story/rocketapi-provider.ts`, `rocketapi-balance.ts`, `key-retirement.ts` — RocketAPI client, credits left, automatic removal of exhausted keys.
- `src/lib/story/instagram-normalize.ts` — tolerant normalizer for the Instagram JSON RocketAPI passes through (mobile-app and web/GraphQL shapes); an unrecognised response is an error, never an empty result.
- Tests (`src/lib/story/__tests__/`): `provider-config` (read counts, TTL, dedupe, outages, invalidation), `admin-routes` (auth, key management, settings), `lookup` (cache hits build no provider), `hybrid-router`, `ranked-chain`, `provider-router`, `provider-settings` (incl. legacy TikHub/Instaloader settings), `hybrid-config`, provider tests (+ `fake-redis.ts` helper).

## Routing rules

| Feature | Cache | Provider order |
|---|---|---|
| Profile metadata + picture | `profile:v1:<user>`, 6 h | The ranked chain |
| Active Stories | `stories:v1:<user>`, 2 min | The ranked chain **minus** Scrape Creators (no Stories endpoint): HikerAPI and RocketAPI in rank order. Fetched by user id when known. |
| Posts, Photos, Videos, Reels | `posts:v1:<user>`, 30 min | The ranked chain. One list; the UI filters by `isReel`. |
| Highlights tray | `highlights:v1:<user>`, 6 h | The ranked chain |
| One highlight / one post by URL | `…:v1:<id>`, 1 h | The ranked chain |
| "Not found" | 30 s | — |
| Private profile, empty lists | 10 min | — |

Rules applied to every request:
- A cached answer is returned without any provider call and without any config read.
- Invalid usernames are rejected before the cache or any provider is touched. A non-retryable provider error (invalid input, bad credentials) never triggers a fallback. A confirmed "no such profile" is a definitive answer and is not second-guessed with a paid call.
- Each provider is tried at most once per lookup, in the admin's rank order, up to "providers tried per lookup". No loops.
- Failures, timeouts, rate limits, "not supported" and malformed answers are never cached. A non-OK answer from HikerAPI's posts/highlights endpoints is an error, not an empty list.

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
| Search, cold | 3 (profile 1 + stories 2) | 2 if a profile source supplied the user id (Scrape Creators when its response includes `id`); otherwise 3 |
| Search, profile warm (≤ 6 h) | 3 | 2; **0** if stories also cached (≤ 2 min) |
| Posts tab | 2 (user 1 + list 1) | 1 with id; **0** when the profile reports 0 posts |
| Highlights tray | 3 | 2 with id |
| Repeat of any of the above on another instance | repeated | **0** (shared cache) |

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `UPSTASH_REDIS_REST_URL` / `_TOKEN` (or `KV_REST_API_URL` / `_TOKEN`) | — | Shared cache, locks, breaker, metrics. Already used by the app. |
| `PROVIDER_CONFIG_CACHE_TTL_S` | 60 | How long each instance reuses its provider-config snapshot (0–600; 0 = read on every provider setup). |
| `CACHE_TTL_PROFILE_S` / `_STORIES_S` / `_POSTS_S` / `_HIGHLIGHTS_S` / `_MEDIA_S` / `_NEGATIVE_S` / `_SHORT_S` | 21600 / 120 / 1800 / 21600 / 3600 / 30 / 600 | Cache lifetimes in seconds. |
| `HIKERAPI_MAX_CALLS_PER_REQUEST` | 4 | HikerAPI HTTP calls per visitor request. |
| `PROVIDER_MAX_CALLS_PER_REQUEST` | 4 | The same cap for RocketAPI (plus one per extra key). |
| `HIKERAPI_MONTHLY_UNIT_LIMIT` | 0 (off) | Estimated billable units per month, for alerts. |
| `KEY_COOLDOWN_S` | 600 | How long a key that is out of credits (or rejected) is skipped before being tried again. |
| `BREAKER_FAILURE_THRESHOLD` / `_FAILURE_WINDOW_S` / `_OPEN_S` | 3 / 60 / 300 | Circuit breaker. |

All provider keys (HikerAPI, Scrape Creators, RocketAPI) are managed in the
admin panel (`/admin/api-management`); no provider key is read from an
environment variable. The provider order is also set there, not in env.

## Removed providers

TikHub and Instaloader were removed from the code. Nothing was deleted from
production automatically; these leftovers are now unused and can be cleaned
up when convenient (each is harmless if left):

- **TikHub keys** (`tikHubKeys`) were in the old Global Config store; the migration script (see [cloudflare.md](cloudflare.md)) does not copy them. Revoke the tokens at TikHub if they were only used here.
- **`apiProviderSettings`** may still list `tikhub` / `instaloader` in `order` and `enabled`. They are ignored when read and disappear the next time "Save order" is pressed in the admin.
- The old **`INSTALOADER_*` environment variables** are no longer read; remove them wherever they were set.
- **Redis keys** (history only): `api-usage:tikhub:<YYYY-MM>`, `api-providers:stats:tikhub`, `api-providers:stats:instaloader`, circuit-breaker and key-health keys prefixed with those ids. Old "Recent requests" log entries for them still display with their raw id until they age out of the 100-entry log.
- The Python function (`api/ig_fetch.py`, `requirements.txt`) was deleted, so a deployment no longer builds a Python runtime.

## Measured results and known limitations

- No live end-to-end search through the app was run for this change: the public search endpoint requires a reCAPTCHA token and the provider keys live in the admin panel. The provider, router, cache, metering, config-read and lookup logic are covered by mocked tests only.
- The config read reduction is calculated from the code paths (and asserted by the `provider-config` tests' read counts), not measured. Confirm it in the Upstash usage dashboard (commands per day) after deploying.
- With no API provider configured, the public-web fallback answers profiles only; its (always empty) Stories are cached for the normal 2-minute Stories TTL.
- `/v1/user/medias/chunk` is marked deprecated by HikerAPI and may 404 for accounts that have posts; that is an error (and a fallback trigger) instead of a cached empty list. Moving to `/g2/user/medias` needs a live key to verify and was not done.
- Whether Scrape Creators' profile response includes the numeric `id` is unverified; without it the Stories step still works but costs the old 3 units.
- **RocketAPI was built from its published endpoint docs and official Python SDK, not from live responses.** The normalizer accepts the two Instagram shapes it passes through and fails loudly (retryable error → next provider) on anything else. Tests use mocked responses in those shapes. **Before relying on it, run one search per feature with a real key** and watch the admin request log; any "unexpected … response" error names what to adjust.
- Whether RocketAPI's `get_media_by_username` includes Reels in the same list is assumed (Instagram's user feed does). If the Reels tab stays empty, add the dedicated reels endpoint.
- RocketAPI's `/usage` carries no published price, so it is called on every admin page load for credits-left; if it turns out to be billed, switch the page to the "Test connection" button only.
- Circuit-breaker recovery is time-based (no single half-open probe): after the open period a fresh run of failures is needed to re-open it.

## Deploying

1. Make sure Redis is provisioned (it already is for this project).
2. Deploy as described in [cloudflare.md](cloudflare.md). With no new variables set, the defaults above apply.
3. Optionally set `HIKERAPI_MONTHLY_UNIT_LIMIT` to match your plan, and `PROVIDER_CONFIG_CACHE_TTL_S` if Redis commands need to go lower still.

## Verifying that HikerAPI usage decreased

1. Before deploying, note HikerAPI's balance (`/sys/balance` is free; the admin page shows it) and the admin month-to-date units.
2. After deploying, run a fixed script against the live site: 10 distinct, never-searched public usernames, one search each (Stories tab only). Expect about 20 units with the id available (30 without) on HikerAPI; compare with the balance delta.
3. Repeat the same 10 searches immediately: expect ~0 new units (stories cached 2 min) and, after 2 minutes, 20 (profiles still cached).
4. Open Posts and Highlights on a few profiles: expect 1 and 2 units each, not 2 and 3.
5. In the admin page confirm per-endpoint calls/units match the balance delta, that cache hit rates rise over days, and that no threshold alert fired unexpectedly.
6. Judge savings only from the HikerAPI balance/invoice over a comparable period — not from these expectations.
