import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeRedis } from "./fake-redis";

let redis: FakeRedis | null;
const store = vi.hoisted(() => ({ keys: ["k1", "k2", "k3"] as string[] }));
vi.mock("@/lib/redis", () => ({ getRedisClient: () => redis }));
vi.mock("../key-store", () => ({
  getAllApiKeys: vi.fn(async () => store.keys),
  getAllHikerApiKeys: vi.fn(async () => store.keys),
}));
vi.mock("../rate-limit", () => ({ checkOutboundRateLimit: () => ({ allowed: true, retryAfterSeconds: 0 }) }));
vi.mock("../provider-stats", () => ({ recordCredits: vi.fn(async () => {}) }));

import { ScrapeCreatorsStoryProvider } from "../scrapecreators-provider";
import { HikerApiStoryProvider } from "../hikerapi-provider";
import { getKeyIssue, resetKeyHealthForTests } from "../key-health";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const scProfile = () => json({ data: { user: { username: "alice", is_private: false } } });
const hikerProfile = () => json({ user: { pk: 7, username: "alice", is_private: false } });

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  redis = new FakeRedis();
  store.keys = ["k1", "k2", "k3"];
  resetKeyHealthForTests();
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const headersOf = (i: number) => (fetchMock.mock.calls[i][1] as { headers: Record<string, string> }).headers;
const scKeyOf = (i: number) => headersOf(i)["x-api-key"];
const hikerKeyOf = (i: number) => headersOf(i)["x-access-key"];

describe.each([
  {
    name: "Scrape Creators",
    id: "scrapecreators",
    lookup: () => new ScrapeCreatorsStoryProvider().getBasicProfile("alice"),
    good: scProfile,
    keyOf: scKeyOf,
  },
  {
    name: "HikerAPI",
    id: "hikerapi",
    lookup: () => new HikerApiStoryProvider().getBasicProfile("alice"),
    good: hikerProfile,
    keyOf: hikerKeyOf,
  },
])("$name uses its keys in the order they are listed", ({ id, lookup, good, keyOf }) => {
  it("key 1 answers every lookup while it works — the later keys are not touched", async () => {
    fetchMock.mockImplementation(async () => good());
    await lookup();
    await lookup();
    await lookup();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (let i = 0; i < 3; i++) expect(keyOf(i)).toBe("k1");
  });

  it("out of credits (402): the next key answers the same lookup, and the dead key is skipped from then on", async () => {
    fetchMock.mockResolvedValueOnce(json({}, 402)).mockResolvedValueOnce(good());
    await lookup();
    expect([keyOf(0), keyOf(1)]).toEqual(["k1", "k2"]);
    expect(await getKeyIssue(id, "k1")).toMatchObject({ issue: "out_of_credits" });

    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce(good());
    await lookup();
    expect(fetchMock).toHaveBeenCalledTimes(1); // no wasted call on the dead key
    expect(keyOf(0)).toBe("k2");
  });

  it("a rejected key (401) is skipped from then on", async () => {
    fetchMock.mockResolvedValueOnce(json({}, 401)).mockResolvedValueOnce(good());
    await lookup();
    expect(await getKeyIssue(id, "k1")).toMatchObject({ issue: "rejected" });
    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce(good());
    await lookup();
    expect(keyOf(0)).toBe("k2");
  });

  it("a rate limit (429) or an outage (5xx) moves on to the next key without marking anything", async () => {
    fetchMock.mockResolvedValueOnce(json({}, 429)).mockResolvedValueOnce(json({}, 503)).mockResolvedValueOnce(good());
    await lookup();
    expect([keyOf(0), keyOf(1), keyOf(2)]).toEqual(["k1", "k2", "k3"]);
    expect(await getKeyIssue(id, "k1")).toBeNull();
    expect(await getKeyIssue(id, "k2")).toBeNull();
    // Both are tried first again next time: it is key 1 that serves.
    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce(good());
    await lookup();
    expect(keyOf(0)).toBe("k1");
  });

  it("when every key is dead the failure is retryable (so the router tries the next provider) and costs no call", async () => {
    fetchMock.mockResolvedValue(json({}, 402));
    await expect(lookup()).rejects.toMatchObject({ retryable: true });
    fetchMock.mockClear();
    await expect(lookup()).rejects.toMatchObject({ retryable: true, message: /out of (credits|funds) or was rejected/i });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a replaced key is a new key and is used again at once", async () => {
    fetchMock.mockResolvedValueOnce(json({}, 402)).mockResolvedValueOnce(good());
    await lookup();
    store.keys = ["k1-new", "k2", "k3"];
    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce(good());
    await lookup();
    expect(keyOf(0)).toBe("k1-new");
  });

  it("a 404 is a genuine answer: the next key is not asked and no key is marked", async () => {
    fetchMock.mockResolvedValueOnce(json({}, 404));
    expect(await lookup()).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await getKeyIssue(id, "k1")).toBeNull();
  });
});
