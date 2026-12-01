import { HERASCRAPE_BASE } from "./herascrape-provider";

const FETCH_TIMEOUT_MS = 10_000;

export type HerascrapeBalanceResult =
  | { status: "ok"; summary: string; /** USD left, or null when the answer carried no recognisable amount. */ remaining: number | null }
  | { status: "invalid" } // the key itself was rejected (401/403)
  | { status: "error"; message: string };

/** One short line from Herascrape's own error body (`{status, error_code, detail}`), never containing the key. */
function describeError(body: unknown, key: string): string {
  const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const text = [b.error_code, b.detail].filter((v) => typeof v === "string" && v).join(": ");
  return text.split(key).join("***").replace(/\s+/g, " ").trim().slice(0, 120);
}

/** A number, or a numeric string such as "12.50"; anything else is null. */
function asNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return null;
}

/**
 * `GET /system/balance` — "Remaining USD balance for the account this key belongs to. Free — it never touches
 * Instagram." Used by the dashboard's key list and its "Test connection" button.
 *
 * The OpenAPI document only says the answer is `{status: "success", data: {...}}`, so the amount is looked up by
 * field name (balance / remaining / usd / amount / credit). If none is recognised the key is still reported as
 * accepted, together with the field names Herascrape sent, so the wording can be tightened from a real answer.
 */
export async function getHerascrapeBalance(key: string): Promise<HerascrapeBalanceResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(`${HERASCRAPE_BASE}/system/balance`, {
      signal: controller.signal,
      cache: "no-store",
      headers: { accept: "application/json", "x-api-key": key },
    });

    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      /* not JSON — handled below by status */
    }

    if (res.status === 401 || res.status === 403) return { status: "invalid" };
    if (!res.ok) {
      const why = describeError(body, key);
      return { status: "error", message: why ? `HTTP ${res.status} — ${why}` : `HTTP ${res.status}` };
    }

    const data = body && typeof body === "object" ? (body as { data?: unknown }).data : undefined;
    if (!data || typeof data !== "object") return { status: "error", message: "Unexpected response shape." };

    const fields = Object.entries(data as Record<string, unknown>);
    const amountField = fields.find(([name, value]) => /balance|remaining|usd|amount|credit/i.test(name) && asNumber(value) !== null);
    if (amountField) {
      const remaining = asNumber(amountField[1])!;
      return { status: "ok", summary: `$${remaining.toFixed(2)} left`, remaining };
    }
    const names = fields.map(([name]) => name).join(", ");
    return { status: "ok", summary: `key accepted${names ? ` (balance fields: ${names})` : ""}`, remaining: null };
  } catch (err) {
    const isTimeout = err instanceof Error && err.name === "AbortError";
    return { status: "error", message: isTimeout ? "Timed out." : "Failed to reach Herascrape." };
  } finally {
    clearTimeout(timer);
  }
}
