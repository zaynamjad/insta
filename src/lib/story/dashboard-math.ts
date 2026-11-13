/**
 * The arithmetic behind the admin dashboard's bars, kept apart from the page so it can be tested: how full a bar is,
 * what colour it gets, which key of a provider is the one answering requests, and each provider's share of the traffic.
 */

export type Tone = "ok" | "warn" | "bad";

/** value / total as 0..1, or null when either is missing or the total isn't positive (a bar can't be drawn). */
export function fractionOf(value: number | null | undefined, total: number | null | undefined): number | null {
  if (value == null || total == null || !Number.isFinite(value) || !Number.isFinite(total) || total <= 0) return null;
  return Math.min(1, Math.max(0, value / total));
}

/** Whole percent for display, never rounding a non-empty bar down to 0% or a non-full one up to 100%. */
export function percentOf(fraction: number): number {
  const p = Math.round(fraction * 100);
  if (fraction > 0 && p === 0) return 1;
  if (fraction < 1 && p === 100) return 99;
  return p;
}

/** How much credit is left: plenty (more than half), getting low (more than a fifth), nearly out. */
export function creditTone(fraction: number): Tone {
  return fraction > 0.5 ? "ok" : fraction > 0.2 ? "warn" : "bad";
}

/** How healthy a success rate is: 95%+ is fine, 80%+ deserves a look, below that is bad. */
export function rateTone(fraction: number): Tone {
  return fraction >= 0.95 ? "ok" : fraction >= 0.8 ? "warn" : "bad";
}

/**
 * Which key of a provider is doing the work. Keys are used in the order they are listed and the ones with a problem
 * are skipped, so the first healthy key is "active", the next healthy one is "next" (it takes over when the active
 * key can't answer) and any further healthy ones are "standby".
 */
export type KeyRole = "active" | "next" | "standby" | "skipped";

export function keyRoles(issues: readonly (unknown | null | undefined)[]): KeyRole[] {
  let healthy = 0;
  return issues.map((issue) => {
    if (issue) return "skipped";
    healthy += 1;
    return healthy === 1 ? "active" : healthy === 2 ? "next" : "standby";
  });
}

/** Each entry's share of the total (0..1). All shares are 0 when nothing was recorded. */
export function trafficShare<T extends { requests: number }>(entries: readonly T[]): (T & { share: number })[] {
  const total = entries.reduce((n, e) => n + Math.max(0, e.requests), 0);
  return entries.map((e) => ({ ...e, share: total > 0 ? Math.max(0, e.requests) / total : 0 }));
}
