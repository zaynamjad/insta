import { getSearchLimiter } from "@/lib/cloudflare";
import { checkClientRateLimit, type RateLimitResult } from "./rate-limit";

/** The binding counts per 60 seconds (wrangler.jsonc), so that is how long a refused visitor is asked to wait. */
const LIMITER_PERIOD_S = 60;

/**
 * The per-visitor limit for everything that can spend provider credits: the search routes and the profile page.
 *
 * Two layers. The in-memory one (`checkClientRateLimit`, 12 a minute) is exact but only knows about one Worker
 * instance. Cloudflare's rate limiting binding (`SEARCH_LIMITER`, 20 a minute) is shared by the instances in a
 * Cloudflare location, so spreading requests over instances no longer helps a script. It is approximate, and neither
 * layer stops a flood spread over many IP addresses.
 *
 * Keyed on the visitor's IP because there is nothing else to key on: visitors don't sign in. The limit is kept loose
 * enough for people who share an address (mobile networks). If the binding itself fails, the visitor is let through
 * (the in-memory limit still applies) and the error is logged.
 */
export async function checkVisitorLimit(ip: string): Promise<RateLimitResult> {
  const local = checkClientRateLimit(ip);
  if (!local.allowed) return local;

  const limiter = getSearchLimiter();
  if (!limiter) return local;
  try {
    const { success } = await limiter.limit({ key: `search:${ip}` });
    return success ? local : { allowed: false, retryAfterSeconds: LIMITER_PERIOD_S };
  } catch (err) {
    console.error("[visitor-limit] rate limiting binding failed:", err instanceof Error ? err.message : err);
    return local;
  }
}
