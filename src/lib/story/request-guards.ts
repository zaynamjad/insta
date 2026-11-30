import type { NextRequest } from "next/server";
import { SITE_URL } from "@/lib/site";

/**
 * The visitor's IP, which the per-visitor rate limit is keyed on. `cf-connecting-ip` comes first because Cloudflare
 * sets it itself; the first entry of `x-forwarded-for` is whatever the client chose to send (Cloudflare only appends
 * to it), so trusting that would let a script get a fresh limit on every request.
 */
export function getClientIp(req: { headers: { get(name: string): string | null } }): string {
  const connecting = req.headers.get("cf-connecting-ip");
  if (connecting) return connecting.trim();
  const forwardedFor = req.headers.get("x-forwarded-for");
  if (forwardedFor) return forwardedFor.split(",")[0].trim();
  return req.headers.get("x-real-ip") ?? "unknown";
}

/**
 * Rejects requests whose Origin header is explicitly set to a different
 * site. Same-origin browser requests either omit Origin or send our own
 * origin; only a cross-site page trying to call this API directly would
 * send a mismatched one. Requests with no Origin header (plain server-side
 * calls, older browsers) are allowed through — rate limiting and username
 * validation still apply.
 */
export function isCrossSiteRequest(req: NextRequest): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return false;
  if (origin === SITE_URL) return false;
  if (process.env.NODE_ENV !== "production" && /^https?:\/\/localhost(:\d+)?$/.test(origin)) {
    return false;
  }
  return true;
}
