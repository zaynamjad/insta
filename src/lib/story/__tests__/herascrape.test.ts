import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getHerascrapeBalance } from "../herascrape-balance";

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("Herascrape balance (GET /system/balance, x-api-key)", () => {
  it("calls the documented endpoint with the x-api-key header", async () => {
    fetchMock.mockResolvedValueOnce(json({ status: "success", data: { balance_usd: 12.5 } }));
    await getHerascrapeBalance("hk");
    expect(fetchMock.mock.calls[0][0]).toBe("https://api.herascrape.com/system/balance");
    expect(fetchMock.mock.calls[0][1].headers["x-api-key"]).toBe("hk");
  });

  it("reads the USD amount by field name, as a number or a numeric string", async () => {
    fetchMock.mockResolvedValueOnce(json({ status: "success", data: { balance_usd: 12.5 } }));
    expect(await getHerascrapeBalance("hk")).toEqual({ status: "ok", summary: "$12.50 left", remaining: 12.5 });
    fetchMock.mockResolvedValueOnce(json({ status: "success", data: { balance: "3.2" } }));
    expect(await getHerascrapeBalance("hk")).toEqual({ status: "ok", summary: "$3.20 left", remaining: 3.2 });
  });

  it("reads Herascrape's real answer: {balance_usd: \"1.0000\", currency: \"USD\"}", async () => {
    fetchMock.mockResolvedValueOnce(json({ status: "success", data: { balance_usd: "1.0000", currency: "USD" } }));
    expect(await getHerascrapeBalance("hk")).toEqual({ status: "ok", summary: "$1.00 left", remaining: 1 });
  });

  it("an empty account reads as zero left (the dashboard shows it as out of funds)", async () => {
    fetchMock.mockResolvedValueOnce(json({ status: "success", data: { balance: 0 } }));
    expect(await getHerascrapeBalance("hk")).toMatchObject({ status: "ok", remaining: 0 });
  });

  it("an accepted key whose amount isn't recognised is reported as accepted, with the field names, never as a made-up amount", async () => {
    fetchMock.mockResolvedValueOnce(json({ status: "success", data: { account: "x", tier: "pro" } }));
    expect(await getHerascrapeBalance("hk")).toEqual({ status: "ok", summary: "key accepted (balance fields: account, tier)", remaining: null });
  });

  it("a rejected key is 'invalid' (401, the documented unauthorized answer)", async () => {
    fetchMock.mockResolvedValueOnce(json({ status: "client_error", error_code: "unauthorized", detail: "Missing X-Api-Key header" }, 401));
    expect(await getHerascrapeBalance("bad")).toEqual({ status: "invalid" });
    fetchMock.mockResolvedValueOnce(new Response("", { status: 403 }));
    expect(await getHerascrapeBalance("bad")).toEqual({ status: "invalid" });
  });

  it("other failures say what Herascrape said, without ever echoing the key", async () => {
    fetchMock.mockResolvedValueOnce(json({ status: "client_error", error_code: "rate_limited", detail: "slow down hk-secret" }, 429));
    const r = await getHerascrapeBalance("hk-secret");
    expect(r).toEqual({ status: "error", message: "HTTP 429 — rate_limited: slow down ***" });
    fetchMock.mockResolvedValueOnce(new Response("<html>", { status: 502 }));
    expect(await getHerascrapeBalance("hk")).toEqual({ status: "error", message: "HTTP 502" });
    fetchMock.mockResolvedValueOnce(json({ status: "success" }));
    expect(await getHerascrapeBalance("hk")).toEqual({ status: "error", message: "Unexpected response shape." });
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));
    expect(await getHerascrapeBalance("hk")).toEqual({ status: "error", message: "Failed to reach Herascrape." });
  });
});
