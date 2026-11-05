import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getRocketBalance, summarizeRocketUsage } from "../rocketapi-balance";

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const headers = (h: Record<string, string>) => new Headers(h);

describe("RocketAPI credits left", () => {
  it("GETs /usage with the Token header", async () => {
    fetchMock.mockResolvedValueOnce(json({}, 200, { "x-ratelimit-requests-remaining": "4210", "x-ratelimit-requests-limit": "5000" }));
    const r = await getRocketBalance("rk");
    expect(fetchMock.mock.calls[0][0]).toBe("https://v1.rocketapi.io/usage");
    expect(fetchMock.mock.calls[0][1].headers.authorization).toBe("Token rk");
    expect(r).toEqual({ status: "ok", summary: "4,210 of 5,000 requests left", remaining: 4210 });
  });

  it("builds the summary from the documented rate-limit headers", () => {
    expect(summarizeRocketUsage(null, headers({ "x-ratelimit-requests-remaining": "10", "x-ratelimit-requests-limit": "100" }))).toEqual({
      summary: "10 of 100 requests left",
      remaining: 10,
    });
  });

  it("otherwise reads the usage body by meaning, whatever the exact field names", () => {
    expect(summarizeRocketUsage({ requests_remaining: 99, requests_limit: 1000 }, headers({})).summary).toBe("99 of 1,000 requests left");
    expect(summarizeRocketUsage({ data: { balance: 12.5, used: 40 } }, headers({})).summary).toContain("balance 12.5");
    expect(summarizeRocketUsage({ credits: { left: 7 } }, headers({})).remaining).toBe(7);
  });

  it("shows raw numbers, or says plainly it can't read the format, instead of guessing", () => {
    expect(summarizeRocketUsage({ foo: 3, bar: { baz: 4 } }, headers({}))).toEqual({ summary: "Key OK — usage: foo=3, bar.baz=4", remaining: null });
    expect(summarizeRocketUsage({ message: "ok" }, headers({}))).toEqual({ summary: "Key OK (usage format not recognised)", remaining: null });
    expect(summarizeRocketUsage(null, headers({}))).toEqual({ summary: "Key OK (usage format not recognised)", remaining: null });
  });

  it("a non-JSON /usage body still works when the headers answer the question", async () => {
    fetchMock.mockResolvedValueOnce(new Response("ok", { status: 200, headers: { "x-ratelimit-requests-remaining": "5" } }));
    expect(await getRocketBalance("rk")).toMatchObject({ status: "ok", remaining: 5 });
  });

  it("RocketAPI's real answer to a bad key (HTTP 200 + error envelope) is 'rejected', never 'Key OK'", async () => {
    fetchMock.mockResolvedValueOnce(json({ status: "error", message: "Invalid access token" }));
    expect(await getRocketBalance("bad")).toEqual({ status: "invalid" });
    fetchMock.mockResolvedValueOnce(json({ status: "error", message: "Something else" }));
    expect(await getRocketBalance("rk")).toEqual({ status: "error", message: "Something else" });
  });

  it("works out requests left as limit - used when that is all the usage body reports", () => {
    expect(summarizeRocketUsage({ requests_limit: 1000, requests_used: 1000 }, headers({}))).toMatchObject({ remaining: 0 });
    expect(summarizeRocketUsage({ limit: 500, used: 120 }, headers({}))).toMatchObject({ remaining: 380, summary: "380 of 500 requests left" });
    expect(summarizeRocketUsage({ limit: 10, used: 25 }, headers({})).remaining).toBeNull(); // nonsensical: don't guess
    expect(summarizeRocketUsage({ used: 5 }, headers({})).remaining).toBeNull(); // no limit: unknown, not zero
  });

  it("rejected key and other failures are reported without throwing", async () => {
    fetchMock.mockResolvedValueOnce(new Response("", { status: 401 }));
    expect(await getRocketBalance("bad")).toEqual({ status: "invalid" });
    fetchMock.mockResolvedValueOnce(new Response("", { status: 502 }));
    expect(await getRocketBalance("rk")).toEqual({ status: "error", message: "HTTP 502" });
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));
    expect(await getRocketBalance("rk")).toEqual({ status: "error", message: "Failed to reach RocketAPI." });
  });
});
