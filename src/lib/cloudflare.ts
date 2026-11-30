import { getCloudflareContext } from "@opennextjs/cloudflare";

/**
 * The few parts of Cloudflare's D1 API this app uses, declared here so the project doesn't need the whole
 * `@cloudflare/workers-types` package just for them. The real `D1Database` binding satisfies this.
 */
export interface D1Statement {
  bind(...values: unknown[]): D1Statement;
  all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
}

export interface D1Like {
  prepare(sql: string): D1Statement;
}

/** Cloudflare's Workers rate limiting binding: counts calls per key and says whether this one is still allowed. */
export interface RateLimitBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

declare global {
  interface CloudflareEnv {
    /** The D1 database (see wrangler.jsonc and migrations/). */
    DB?: D1Like;
    /** Per-visitor limit for the lookups that spend provider credits (see wrangler.jsonc `ratelimits`). */
    SEARCH_LIMITER?: RateLimitBinding;
  }
}

/** The `SEARCH_LIMITER` binding, or null outside the deployed Worker or when it isn't configured. */
export function getSearchLimiter(): RateLimitBinding | null {
  try {
    return getCloudflareContext().env.SEARCH_LIMITER ?? null;
  } catch {
    return null;
  }
}

/**
 * The D1 database bound as `DB`, or null when there is none: outside the deployed Worker (plain `next dev`, tests) or
 * when the binding isn't configured. Callers treat null as "no database" and fall back, they never throw.
 */
export function getDb(): D1Like | null {
  try {
    return getCloudflareContext().env.DB ?? null;
  } catch {
    return null;
  }
}
