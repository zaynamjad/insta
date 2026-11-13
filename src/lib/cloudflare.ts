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

declare global {
  interface CloudflareEnv {
    /** The D1 database (see wrangler.jsonc and migrations/). */
    DB?: D1Like;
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
