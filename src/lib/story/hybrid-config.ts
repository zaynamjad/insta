/**
 * Environment-driven configuration for the provider backend: cache TTLs,
 * spend guards and the provider circuit breaker. The provider ORDER is not here — it is
 * chosen in the admin panel (see `provider-settings`). Every value has a safe default, so with no
 * new environment variables the app behaves like the pre-hybrid app (just
 * with longer-lived shared caching).
 *
 * Values are read on each call (not frozen at import) so a changed env var
 * on a new deployment — and tests — take effect without module reloads.
 */

export interface CacheTtls {
  /** Profile metadata (bio, counts, avatar, user id). */
  profileS: number;
  /** Short-lived answers: a private profile (its owner can flip it public any time) and empty listings. */
  shortS: number;
  /** Posts/Reels listing — the UI filters one combined list, so Reels share this TTL. */
  postsS: number;
  /** Active Stories; they expire after 24h and are the most time-sensitive data. */
  storiesS: number;
  highlightsS: number;
  /** Single post / single highlight (media metadata). */
  mediaS: number;
  /** "Not found" answers: kept briefly so typos don't hammer a provider. */
  negativeS: number;
}

export interface HybridConfig {
  ttl: CacheTtls;
  /** Hard cap on HTTP calls one visitor request may make to RocketAPI (key rotation included). */
  maxCallsPerRequest: number;
  hiker: {
    /** Hard cap on HikerAPI HTTP calls one visitor request may make (key rotation included). */
    maxCallsPerRequest: number;
    /** Estimated billable units per calendar month; 0 disables threshold alerts. */
    monthlyUnitLimit: number;
  };
  /** How long a key that ran out of credits (or was rejected) is skipped before being tried again. */
  keyCooldownS: number;
  breaker: {
    failureThreshold: number;
    failureWindowS: number;
    openForS: number;
  };
}

type Env = Record<string, string | undefined>;

function positiveInt(env: Env, name: string, fallback: number, min = 1): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && Number.isInteger(n) && n >= min ? n : fallback;
}

export function getHybridConfig(env: Env = process.env): HybridConfig {
  return {
    ttl: {
      profileS: positiveInt(env, "CACHE_TTL_PROFILE_S", 6 * 3600),
      shortS: positiveInt(env, "CACHE_TTL_SHORT_S", 10 * 60),
      postsS: positiveInt(env, "CACHE_TTL_POSTS_S", 30 * 60),
      storiesS: positiveInt(env, "CACHE_TTL_STORIES_S", 2 * 60),
      highlightsS: positiveInt(env, "CACHE_TTL_HIGHLIGHTS_S", 6 * 3600),
      mediaS: positiveInt(env, "CACHE_TTL_MEDIA_S", 3600),
      negativeS: positiveInt(env, "CACHE_TTL_NEGATIVE_S", 30),
    },
    maxCallsPerRequest: positiveInt(env, "PROVIDER_MAX_CALLS_PER_REQUEST", 4),
    hiker: {
      maxCallsPerRequest: positiveInt(env, "HIKERAPI_MAX_CALLS_PER_REQUEST", 4),
      monthlyUnitLimit: positiveInt(env, "HIKERAPI_MONTHLY_UNIT_LIMIT", 0, 0),
    },
    keyCooldownS: positiveInt(env, "KEY_COOLDOWN_S", 10 * 60),
    breaker: {
      failureThreshold: positiveInt(env, "BREAKER_FAILURE_THRESHOLD", 3),
      failureWindowS: positiveInt(env, "BREAKER_FAILURE_WINDOW_S", 60),
      openForS: positiveInt(env, "BREAKER_OPEN_S", 300),
    },
  };
}
