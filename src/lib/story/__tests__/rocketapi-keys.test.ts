import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeRedis } from "./fake-redis";

let redis: FakeRedis | null;
const store = vi.hoisted(() => ({ keys: ["rk1", "rk2", "rk3"] as string[] }));
vi.mock("@/lib/redis", () => ({ getRedisClient: () => redis }));
vi.mock("../key-store", () => ({ getAllApiKeys: vi.fn(async () => store.keys) }));
vi.mock("../rate-limit", () => ({ checkOutboundRateLimit: () => ({ allowed: true, retryAfterSeconds: 0 }) }));
vi.mock("../key-retirement", () => ({ retireExhaustedKey: vi.fn(async () => "not_confirmed") }));
vi.mock("../provider-stats", () => ({ recordAttempt: vi.fn(async () => {}) }));

import { RocketApiStoryProvider } from "../rocketapi-provider";
import { CallBudget, budgetForKeys } from "../call-budget";
import { clearKeyMark, getKeyIssue, resetKeyHealthForTests } from "../key-health";
import { RoutedStoryProvider, type RouteClients } from "../provider-router";
import { DEFAULT_PROVIDER_SETTINGS, ROUTE_PROVIDER_IDS, type RouteProviderId } from "../provider-settings";
import { resetBreakersForTests } from "../circuit-breaker";
import { retireExhaustedKey } from "../key-retirement";
import type { StoryProvider } from "../provider";

/** RocketAPI wraps Instagram's answer: { status: "done", response: { status_code, content_type, body } }. */
const done = (body: unknown) =>
  new Response(JSON.stringify({ status: "done", response: { status_code: 200, content_type: "application/json", body } }), { status: 200 });
const http = (code: number, text = "") => new Response(text, { status: code });
const envelope = (payload: unknown) => new Response(JSON.stringify(payload), { status: 200 });

const stories = () => done({ reels_media: [{ items: [{ pk: "1", taken_at: 1_700_000_000, display_url: "https://x/s.jpg" }] }] });

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  redis = new FakeRedis();
  store.keys = ["rk1", "rk2", "rk3"];
  resetKeyHealthForTests();
  resetBreakersForTests();
  vi.mocked(retireExhaustedKey).mockClear();
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const tokenOf = (i: number) => (fetchMock.mock.calls[i][1] as { headers: Record<string, string> }).headers.authorization;
const lookup = (rk = new RocketApiStoryProvider()) => rk.getStories("alice", { userId: "1" });

describe("an exhausted RocketAPI key hands over to the next RocketAPI key first", () => {
  it("HTTP 402 on key 1 → key 2 answers in the same lookup; no other provider is involved", async () => {
    fetchMock.mockResolvedValueOnce(http(402)).mockResolvedValueOnce(stories());
    expect(await lookup()).toHaveLength(1);
    expect([tokenOf(0), tokenOf(1)]).toEqual(["Token rk1", "Token rk2"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("works through several dead keys to reach the one that still has credits", async () => {
    fetchMock.mockResolvedValueOnce(http(402)).mockResolvedValueOnce(http(401)).mockResolvedValueOnce(stories());
    expect(await lookup()).toHaveLength(1);
    expect(tokenOf(2)).toBe("Token rk3");
  });

  it("the NEXT lookup goes straight to key 2 — the dead key costs no further calls", async () => {
    fetchMock.mockResolvedValueOnce(http(402)).mockResolvedValueOnce(stories()).mockResolvedValueOnce(stories());
    await lookup();
    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce(stories());
    await lookup();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(tokenOf(0)).toBe("Token rk2");
  });

  it("recognises 'out of credits' however RocketAPI words it, even inside a 200 whose envelope isn't 'done'", async () => {
    fetchMock.mockResolvedValueOnce(envelope({ status: "error", message: "Insufficient balance, please top up" })).mockResolvedValueOnce(stories());
    expect(await lookup()).toHaveLength(1);
    expect(tokenOf(1)).toBe("Token rk2");
    expect((await getKeyIssue("rocketapi", "rk1"))?.issue).toBe("out_of_credits");
  });

  it("recognises it from the text of another 4xx answer (e.g. 403 'quota exceeded')", async () => {
    fetchMock.mockResolvedValueOnce(http(403, '{"error":"Monthly quota exceeded"}')).mockResolvedValueOnce(stories());
    await lookup();
    expect((await getKeyIssue("rocketapi", "rk1"))?.issue).toBe("out_of_credits");
  });

  it("a rejected key (401/403 without credit wording) is skipped too, but labelled differently", async () => {
    fetchMock.mockResolvedValueOnce(http(401)).mockResolvedValueOnce(stories());
    await lookup();
    expect((await getKeyIssue("rocketapi", "rk1"))?.issue).toBe("rejected");
  });
});

describe("what does NOT take a key out of rotation", () => {
  it("a plain rate limit (429) tries the next key but leaves key 1 in rotation", async () => {
    fetchMock.mockResolvedValueOnce(http(429)).mockResolvedValueOnce(stories());
    await lookup();
    expect(await getKeyIssue("rocketapi", "rk1")).toBeNull();
    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce(stories());
    await lookup();
    expect(tokenOf(0)).toBe("Token rk1"); // back to the first key
  });

  it("a 5xx outage hitting every key tries each once (RocketAPI does not charge failures) and marks nothing", async () => {
    fetchMock.mockImplementation(async () => http(503, "gateway: rate limit exceeded"));
    await expect(lookup()).rejects.toMatchObject({ retryable: true });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (const k of ["rk1", "rk2", "rk3"]) expect(await getKeyIssue("rocketapi", k)).toBeNull();
  });

  it("a 5xx that is really one key's out-of-credits answer is survived: the next key serves it", async () => {
    fetchMock.mockResolvedValueOnce(http(500, '{"status":"error","message":"Internal Server Error"}')).mockResolvedValueOnce(stories());
    expect(await lookup()).toHaveLength(1);
    expect(tokenOf(1)).toBe("Token rk2");
  });

  it("an error that fails on EVERY key is a general problem: all keys are tried, none is marked", async () => {
    fetchMock.mockImplementation(async () => envelope({ status: "error", message: "Something odd happened" }));
    await expect(lookup()).rejects.toMatchObject({ retryable: true, message: expect.stringContaining("Something odd happened") });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (const k of ["rk1", "rk2", "rk3"]) expect(await getKeyIssue("rocketapi", k)).toBeNull();
  });

  it("an Instagram-side refusal inside a 'done' envelope is not the key's fault", async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ status: "done", response: { status_code: 403, body: null } }), { status: 200 }));
    await expect(lookup()).rejects.toMatchObject({ retryable: true });
    expect(await getKeyIssue("rocketapi", "rk1")).toBeNull();
  });
});

describe("when every RocketAPI key is out of credits", () => {
  it("each key is tried once, then the provider reports a retryable failure so the router can fall back", async () => {
    fetchMock.mockImplementation(async () => http(402));
    await expect(lookup()).rejects.toMatchObject({ retryable: true, message: expect.stringContaining("balance") });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("afterwards, lookups fail instantly with ZERO calls instead of re-trying dead keys", async () => {
    fetchMock.mockImplementation(async () => http(402));
    await expect(lookup()).rejects.toBeTruthy();
    fetchMock.mockClear();
    await expect(lookup()).rejects.toMatchObject({ retryable: true, message: expect.stringContaining("Every RocketAPI key") });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("the router then answers from the next provider in the order — exactly once", async () => {
    fetchMock.mockImplementation(async () => http(402));
    const fallback: StoryProvider = {
      getProfile: vi.fn(),
      getStories: vi.fn(async () => []),
    };
    const clients = { scrapecreators: {}, rocketapi: new RocketApiStoryProvider(), hikerapi: fallback } as unknown as RouteClients;
    const router = new RoutedStoryProvider(
      {
        settings: { ...DEFAULT_PROVIDER_SETTINGS, order: ["rocketapi", "hikerapi", "scrapecreators"], maxProviders: 2, enabled: { ...DEFAULT_PROVIDER_SETTINGS.enabled } },
        configured: Object.fromEntries(ROUTE_PROVIDER_IDS.map((id) => [id, id === "rocketapi" || id === "hikerapi"])) as Record<RouteProviderId, boolean>,
      },
      clients,
      async () => {},
    );
    await router.getStories("alice", { userId: "1" });
    expect(fetchMock).toHaveBeenCalledTimes(3); // all three RocketAPI keys first
    expect(fallback.getStories).toHaveBeenCalledTimes(1);
  });

  it("…but while any RocketAPI key still has credits the fallback is never touched", async () => {
    fetchMock.mockResolvedValueOnce(http(402)).mockResolvedValueOnce(stories());
    const fallback: StoryProvider = { getProfile: vi.fn(), getStories: vi.fn(async () => []) };
    const clients = { scrapecreators: {}, rocketapi: new RocketApiStoryProvider(), hikerapi: fallback } as unknown as RouteClients;
    const router = new RoutedStoryProvider(
      {
        settings: { ...DEFAULT_PROVIDER_SETTINGS, order: ["rocketapi", "hikerapi", "scrapecreators"], maxProviders: 2, enabled: { ...DEFAULT_PROVIDER_SETTINGS.enabled } },
        configured: Object.fromEntries(ROUTE_PROVIDER_IDS.map((id) => [id, id === "rocketapi" || id === "hikerapi"])) as Record<RouteProviderId, boolean>,
      },
      clients,
      async () => {},
    );
    expect(await router.getStories("alice", { userId: "1" })).toHaveLength(1);
    expect(fallback.getStories).not.toHaveBeenCalled();
  });
});

describe("the cooldown and recovery", () => {
  it("a dead key is tried again once the cooldown passes (a topped-up account comes back by itself)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    fetchMock.mockResolvedValueOnce(http(402)).mockResolvedValueOnce(stories());
    await lookup();
    expect(await getKeyIssue("rocketapi", "rk1")).not.toBeNull();

    vi.setSystemTime(Date.now() + 11 * 60_000); // default cooldown is 10 minutes
    expect(await getKeyIssue("rocketapi", "rk1")).toBeNull();
    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce(stories());
    await lookup();
    expect(tokenOf(0)).toBe("Token rk1");
  });

  it("clearing the mark (what 'Test connection' does when credits are back) restores it immediately", async () => {
    fetchMock.mockResolvedValueOnce(http(402)).mockResolvedValueOnce(stories());
    await lookup();
    await clearKeyMark("rocketapi", "rk1");
    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce(stories());
    await lookup();
    expect(tokenOf(0)).toBe("Token rk1");
  });

  it("a replaced key is a new key: it isn't affected by the old key's mark", async () => {
    fetchMock.mockResolvedValueOnce(http(402)).mockResolvedValueOnce(stories());
    await lookup();
    store.keys = ["rk1-new", "rk2", "rk3"];
    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce(stories());
    await lookup();
    expect(tokenOf(0)).toBe("Token rk1-new");
  });

  it("works without Redis too (per-process memory)", async () => {
    redis = null;
    fetchMock.mockResolvedValueOnce(http(402)).mockResolvedValueOnce(stories());
    await lookup();
    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce(stories());
    await lookup();
    expect(tokenOf(0)).toBe("Token rk2");
  });

  it("keys are never stored in the clear", async () => {
    fetchMock.mockResolvedValueOnce(http(402)).mockResolvedValueOnce(stories());
    await lookup();
    expect(redis!.keys().filter((k) => k.startsWith("key-health:"))).toHaveLength(1);
    expect(redis!.keys().join(" ")).not.toContain("rk1");
  });
});

describe("the per-request call budget leaves room to work through the keys", () => {
  it("budgetForKeys adds one attempt per extra key", () => {
    expect(budgetForKeys(4, 1)).toBe(4);
    expect(budgetForKeys(4, 3)).toBe(6);
    expect(budgetForKeys(4, 0)).toBe(4);
  });

  it("with three keys and the first two dead, the lookup still reaches key 3 on a tight budget", async () => {
    fetchMock.mockResolvedValueOnce(http(402)).mockResolvedValueOnce(http(402)).mockResolvedValueOnce(stories());
    // A bare budget of 1 would stop after the first dead key; budgetForKeys(1, 3) = 3 allows the whole walk.
    expect(await lookup(new RocketApiStoryProvider(new CallBudget(budgetForKeys(1, 3), "RocketAPI")))).toHaveLength(1);
  });

  it("without that allowance the budget would have cut the walk short (why it exists)", async () => {
    fetchMock.mockImplementation(async () => http(402));
    await expect(lookup(new RocketApiStoryProvider(new CallBudget(1, "RocketAPI")))).rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("RocketAPI reports key problems as HTTP 200 + {status:'error'} - whatever the wording", () => {
  const err = (message: string) => envelope({ status: "error", message });

  it("an invalid / rejected token (a real RocketAPI answer) moves to the next key and marks the first as rejected", async () => {
    fetchMock.mockResolvedValueOnce(err("Invalid access token")).mockResolvedValueOnce(stories());
    expect(await lookup()).toHaveLength(1);
    expect(tokenOf(1)).toBe("Token rk2");
    expect((await getKeyIssue("rocketapi", "rk1"))?.issue).toBe("rejected");
  });

  it("an out-of-credits answer in ANY unrecognised wording still reaches the next key (the logged failure)", async () => {
    fetchMock.mockResolvedValueOnce(err("Request could not be processed")).mockResolvedValueOnce(stories());
    expect(await lookup()).toHaveLength(1);
    expect(tokenOf(1)).toBe("Token rk2");
  });

  it("...and because key 2 then worked, key 1 is proven bad: later lookups skip it without a wasted call", async () => {
    fetchMock.mockResolvedValueOnce(err("Request could not be processed")).mockResolvedValueOnce(stories());
    await lookup();
    expect((await getKeyIssue("rocketapi", "rk1"))?.issue).toBe("failing");
    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce(stories());
    await lookup();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(tokenOf(0)).toBe("Token rk2");
  });

  it("remembers what RocketAPI said about a key, so the admin page can show why it is skipped", async () => {
    fetchMock.mockResolvedValueOnce(err("Invalid access token")).mockResolvedValueOnce(stories());
    await lookup();
    expect(await getKeyIssue("rocketapi", "rk1")).toMatchObject({ issue: "rejected", detail: "Invalid access token" });

    await clearKeyMark("rocketapi", "rk1");
    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce(err("Request could not be processed")).mockResolvedValueOnce(stories());
    await lookup();
    expect(await getKeyIssue("rocketapi", "rk1")).toMatchObject({ issue: "failing", detail: "Request could not be processed" });
  });

  it("a mark without any wording still works, and the stored text never contains the key itself", async () => {
    fetchMock.mockResolvedValueOnce(http(401)).mockResolvedValueOnce(stories());
    await lookup();
    expect(await getKeyIssue("rocketapi", "rk1")).toMatchObject({ issue: "rejected", detail: "HTTP 401" });

    await clearKeyMark("rocketapi", "rk1");
    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce(err("Token rk1 is not allowed to use this method")).mockResolvedValueOnce(stories());
    await lookup();
    const issue = await getKeyIssue("rocketapi", "rk1");
    expect(issue?.detail).toBe("Token *** is not allowed to use this method");
    for (const stored of redis!.keys().filter((k) => k.startsWith("key-health:"))) {
      expect(JSON.stringify(await redis!.get(stored))).not.toContain("rk1");
    }
  });

  it("that soft mark is short-lived (2 minutes), then the key is tried again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    fetchMock.mockResolvedValueOnce(err("Request could not be processed")).mockResolvedValueOnce(stories());
    await lookup();
    vi.setSystemTime(Date.now() + 3 * 60_000);
    expect(await getKeyIssue("rocketapi", "rk1")).toBeNull();
  });

  it("a soft-marked key goes to the back of the line but is still tried, so a flaky run cannot switch RocketAPI off", async () => {
    store.keys = ["rk1", "rk2"];
    fetchMock.mockResolvedValueOnce(err("odd")).mockResolvedValueOnce(stories()); // rk1 soft-marked
    await lookup();
    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce(http(402)).mockResolvedValueOnce(stories());
    await lookup(); // rk2 first (clean); 402 hard-marks it; the soft-marked rk1 is the last resort and answers
    expect(tokenOf(0)).toBe("Token rk2");
    expect(tokenOf(1)).toBe("Token rk1");
    expect((await getKeyIssue("rocketapi", "rk2"))?.issue).toBe("out_of_credits");
  });

  it("a rate-limit message in an error envelope moves on without marking the key", async () => {
    fetchMock.mockResolvedValueOnce(err("Rate limit exceeded")).mockResolvedValueOnce(stories());
    await lookup();
    expect(await getKeyIssue("rocketapi", "rk1")).toBeNull();
  });

  it("the error reaches the admin request log with RocketAPI's own message, and never a key", async () => {
    store.keys = ["rk-secret-1", "rk-secret-2"];
    fetchMock.mockImplementation(async () => err("Bad request for rk-secret-1 and rk-secret-2"));
    const caught = await lookup().catch((e: Error) => e);
    expect((caught as Error).message).toContain("could not complete the request");
    expect((caught as Error).message).toContain("Bad request for");
    expect((caught as Error).message).not.toContain("rk-secret");
  });

  it("through the router: key 1 fails with an unfamiliar message, key 2 answers, the fallback provider is never called", async () => {
    fetchMock.mockResolvedValueOnce(err("No way to process this")).mockResolvedValueOnce(stories());
    const fallback: StoryProvider = { getProfile: vi.fn(), getStories: vi.fn(async () => []) };
    const clients = { scrapecreators: {}, rocketapi: new RocketApiStoryProvider(), hikerapi: fallback } as unknown as RouteClients;
    const router = new RoutedStoryProvider(
      {
        settings: { ...DEFAULT_PROVIDER_SETTINGS, order: ["rocketapi", "hikerapi", "scrapecreators"], maxProviders: 2, enabled: { ...DEFAULT_PROVIDER_SETTINGS.enabled } },
        configured: Object.fromEntries(ROUTE_PROVIDER_IDS.map((id) => [id, id === "rocketapi" || id === "hikerapi"])) as Record<RouteProviderId, boolean>,
      },
      clients,
      async () => {},
    );
    expect(await router.getStories("alice", { userId: "1" })).toHaveLength(1);
    expect(fallback.getStories).not.toHaveBeenCalled();
  });
});

describe("an exhausted key is handed to the clean-up that removes it (only once /usage confirms it)", () => {
  it("a key RocketAPI says is out of credits is offered for removal, after the lookup is served", async () => {
    fetchMock.mockResolvedValueOnce(http(402)).mockResolvedValueOnce(stories());
    expect(await lookup()).toHaveLength(1);
    expect(retireExhaustedKey).toHaveBeenCalledTimes(1);
    expect(retireExhaustedKey).toHaveBeenCalledWith("rocketapi", "rk1", expect.any(String));
  });

  it("a key that failed where the next key worked is offered too (the real-world unclassified failure)", async () => {
    fetchMock.mockResolvedValueOnce(envelope({ status: "error", message: "Request could not be processed" })).mockResolvedValueOnce(stories());
    await lookup();
    expect(retireExhaustedKey).toHaveBeenCalledWith("rocketapi", "rk1", "failed where the next key worked");
  });

  it("every dead key is offered, including when all of them fail", async () => {
    fetchMock.mockImplementation(async () => http(402));
    await expect(lookup()).rejects.toBeTruthy();
    expect(vi.mocked(retireExhaustedKey).mock.calls.map((c) => c[1])).toEqual(["rk1", "rk2", "rk3"]);
  });

  it("a rejected key, a rate limit, a 5xx and a healthy lookup are never offered for removal", async () => {
    fetchMock.mockResolvedValueOnce(http(401)).mockResolvedValueOnce(stories());
    await lookup();
    resetKeyHealthForTests();
    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce(http(429)).mockResolvedValueOnce(stories());
    await lookup();
    resetKeyHealthForTests();
    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce(stories());
    await lookup();
    expect(retireExhaustedKey).not.toHaveBeenCalled();
  });

  it("a failing clean-up never breaks the lookup", async () => {
    vi.mocked(retireExhaustedKey).mockRejectedValueOnce(new Error("boom"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    fetchMock.mockResolvedValueOnce(http(402)).mockResolvedValueOnce(stories());
    expect(await lookup()).toHaveLength(1);
  });
});
