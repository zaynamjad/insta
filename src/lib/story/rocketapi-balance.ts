const ROCKETAPI_BASE = "https://v1.rocketapi.io";
const FETCH_TIMEOUT_MS = 10_000;

export type RocketBalanceResult =
  | {
      status: "ok";
      /** Human-readable "what's left", built from whatever the account reports. */
      summary: string;
      /** Requests/credits left when the account reports a figure for it, else null. */
      remaining: number | null;
      /** The key's total allowance when the account reports one (what a progress bar is measured against), else null. */
      limit?: number | null;
    }
  | { status: "invalid" } // the key itself was rejected (401/403)
  | { status: "error"; message: string };

const num = (v: unknown): number | null => {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};

/** Every numeric property of the usage JSON (one level of nesting), keyed by its lower-cased path. */
function numericFields(body: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  const walk = (node: unknown, prefix: string, depth: number) => {
    if (!node || typeof node !== "object" || Array.isArray(node)) return;
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      const key = `${prefix}${k}`.toLowerCase();
      const n = num(v);
      if (n !== null) out[key] = n;
      else if (depth < 2) walk(v, `${key}.`, depth + 1);
    }
  };
  walk(body, "", 0);
  return out;
}

/** The key's total allowance: the rate-limit header when sent, else whatever the usage body calls limit / quota / total. */
export function rocketLimitOf(body: unknown, headers: Pick<Headers, "get">): number | null {
  const headerLimit = num(headers.get("x-ratelimit-requests-limit"));
  if (headerLimit !== null) return headerLimit;
  return Object.entries(numericFields(body)).find(([k]) => /limit|quota|total/.test(k))?.[1] ?? null;
}

/** `YYYY-MM-DD` (UTC) from a unix timestamp in seconds or milliseconds, or null when it isn't one. */
function formatExpiry(value: number | null): string | null {
  if (value === null || value <= 0) return null;
  const date = new Date(value < 1e12 ? value * 1000 : value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
}

/**
 * Builds the credits-left summary from `GET /usage` plus the response
 * headers RocketAPI documents (`x-ratelimit-requests-remaining` / `-limit`,
 * refreshed every minute). The `/usage` body's field names aren't published
 * in their docs, so it is read by meaning (anything called remaining / left /
 * balance / credit / limit / used) and, failing that, shown as raw numbers —
 * never guessed at.
 */
export function summarizeRocketUsage(body: unknown, headers: Pick<Headers, "get">): { summary: string; remaining: number | null } {
  const headerRemaining = num(headers.get("x-ratelimit-requests-remaining"));
  const headerLimit = num(headers.get("x-ratelimit-requests-limit"));
  const fields = numericFields(body);
  const find = (re: RegExp) => Object.entries(fields).find(([k]) => re.test(k))?.[1] ?? null;

  const limit = headerLimit ?? find(/limit|quota|total/);
  // RocketAPI's real /usage answer is {"requests": <made so far>, "limit": <allowance>, "expires_at": <unix seconds>}:
  // `requests` counts what was USED (a fresh key reports 0), so alongside a limit it is the "used" figure.
  const used = find(/used|spent|usage/) ?? (limit !== null ? (fields["requests"] ?? null) : null);
  // Many APIs report only the limit and what has been used; "left" is then the difference.
  const remaining =
    headerRemaining ??
    find(/remain|left|available/) ??
    (limit !== null && used !== null && used <= limit ? limit - used : null);
  const balance = find(/balance|credit/);

  const parts: string[] = [];
  if (remaining !== null) parts.push(`${remaining.toLocaleString()}${limit !== null ? ` of ${limit.toLocaleString()}` : ""} requests left`);
  if (balance !== null && balance !== remaining) parts.push(`balance ${balance.toLocaleString()}`);
  if (used !== null && remaining === null) parts.push(`${used.toLocaleString()} used`);

  if (parts.length === 0) {
    const raw = Object.entries(fields).slice(0, 5).map(([k, v]) => `${k}=${v}`).join(", ");
    return { summary: raw ? `Key OK — usage: ${raw}` : "Key OK (usage format not recognised)", remaining: null };
  }
  // Trial keys expire; show when, so a key that is about to lapse is noticed before it starts failing.
  const expires = formatExpiry(find(/^(expires?_?at|expiry|expires)$/));
  if (expires) parts.push(`expires ${expires}`);
  return { summary: parts.join(" · "), remaining };
}

/**
 * `GET /usage` — RocketAPI's account usage endpoint. Used for the dashboard's
 * credits-left display and the "Test connection" button.
 */
export async function getRocketBalance(key: string): Promise<RocketBalanceResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(`${ROCKETAPI_BASE}/usage`, {
      signal: controller.signal,
      cache: "no-store",
      headers: { accept: "application/json", authorization: `Token ${key}` },
    });

    if (res.status === 401 || res.status === 403) return { status: "invalid" };
    if (!res.ok) return { status: "error", message: `HTTP ${res.status}` };

    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      // Headers alone can still answer the question.
    }
    // RocketAPI reports a bad key as HTTP 200 + {"status":"error","message":"Invalid access token"}, which must
    // not be read as a working key just because the usage format wasn't recognised.
    const envelope = body as { status?: unknown; message?: unknown } | null;
    if (envelope && envelope.status === "error") {
      const message = typeof envelope.message === "string" ? envelope.message : "";
      return /access token|api.?key|unauthori[sz]ed|forbidden|authenticat/i.test(message)
        ? { status: "invalid" }
        : { status: "error", message: message.slice(0, 120) || "RocketAPI reported an error." };
    }
    const { summary, remaining } = summarizeRocketUsage(body, res.headers);
    return { status: "ok", summary, remaining, limit: rocketLimitOf(body, res.headers) };
  } catch (err) {
    const isTimeout = err instanceof Error && err.name === "AbortError";
    return { status: "error", message: isTimeout ? "Timed out." : "Failed to reach RocketAPI." };
  } finally {
    clearTimeout(timer);
  }
}
