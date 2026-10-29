const TIKHUB_BASE = "https://api.tikhub.io";
const FETCH_TIMEOUT_MS = 10_000;

export type TikHubBalanceResult =
  | { status: "ok"; balanceUsd: number; freeCreditUsd: number }
  | { status: "invalid" } // the token itself was rejected (401)
  | { status: "error"; message: string };

/**
 * `GET /api/v1/tikhub/user/get_user_info` — the account's paid balance and
 * free credit in USD. It sits in TikHub's account category, which carries no
 * per-request price in their docs (every priced endpoint states one), so it
 * is used for the dashboard's credits-left display. A token created without
 * the user-info scope gets a 403, reported as such rather than as "invalid".
 */
export async function getTikHubBalance(key: string): Promise<TikHubBalanceResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(`${TIKHUB_BASE}/api/v1/tikhub/user/get_user_info`, {
      signal: controller.signal,
      cache: "no-store",
      headers: { accept: "application/json", authorization: `Bearer ${key}` },
    });

    if (res.status === 401) return { status: "invalid" };
    if (res.status === 403) {
      return { status: "error", message: "HTTP 403 — the token may lack the user-info scope or the account is disabled" };
    }
    if (!res.ok) return { status: "error", message: `HTTP ${res.status}` };

    const body = (await res.json()) as { user_data?: { balance?: unknown; free_credit?: unknown } };
    const balance = body.user_data?.balance;
    const free = body.user_data?.free_credit;
    if (typeof balance !== "number" || typeof free !== "number") {
      return { status: "error", message: "Unexpected response shape." };
    }
    return { status: "ok", balanceUsd: balance, freeCreditUsd: free };
  } catch (err) {
    const isTimeout = err instanceof Error && err.name === "AbortError";
    return { status: "error", message: isTimeout ? "Timed out." : "Failed to reach TikHub." };
  } finally {
    clearTimeout(timer);
  }
}
