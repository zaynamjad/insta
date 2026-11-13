import { beforeEach, describe, expect, it, vi } from "vitest";
import { RoutedStoryProvider, type RouteClients } from "../provider-router";
import { ProviderError, type StoryProvider } from "../provider";
import { CallBudgetError } from "../call-budget";
import {
  DEFAULT_PROVIDER_SETTINGS,
  ROUTE_PROVIDER_IDS,
  type ApiProviderSettings,
  type RouteProviderId,
} from "../provider-settings";
import type { ProviderAttemptRecord } from "../provider-stats";
import { isCircuitOpen, resetBreakersForTests } from "../circuit-breaker";
import type { Profile } from "@/types/profile";

vi.mock("../provider-stats", () => ({ recordAttempt: vi.fn(async () => {}) }));
vi.mock("@/lib/redis", () => ({ getRedisClient: () => null })); // per-process breaker state

beforeEach(() => resetBreakersForTests());

const profile = (username: string): Profile => ({
  username,
  profileImage: null,
  profileImageHd: null,
  fullName: null,
  bio: null,
  followers: 0,
  following: null,
  posts: null,
  isVerified: false,
  isPublic: true,
  stories: [],
  category: null,
  externalUrl: null,
});

function client(over: Partial<StoryProvider> = {}): StoryProvider {
  return {
    getProfile: vi.fn(async (u: string) => profile(u)),
    getBasicProfile: vi.fn(async (u: string) => profile(u)),
    getStories: vi.fn(async () => []),
    getPosts: vi.fn(async () => []),
    getPostByShortcode: vi.fn(async () => null),
    getHighlights: vi.fn(async () => []),
    getHighlightItems: vi.fn(async () => null),
    ...over,
  };
}

const failing = (err: () => Error) => client({
  getBasicProfile: vi.fn(async () => { throw err(); }),
  getPosts: vi.fn(async () => { throw err(); }),
});

function cfg(...ids: RouteProviderId[]) {
  return Object.fromEntries(ROUTE_PROVIDER_IDS.map((id) => [id, ids.includes(id)])) as Record<RouteProviderId, boolean>;
}

/**
 * The default setup: Scrape Creators first (cheap profile/posts data), HikerAPI as the one fallback.
 * `scKey: false` = Scrape Creators has no key, so HikerAPI serves everything alone.
 */
function setup(
  parts: { hiker?: StoryProvider; sc?: StoryProvider },
  opts: { scKey?: boolean; settings?: Partial<ApiProviderSettings> } = {},
) {
  const records: ProviderAttemptRecord[] = [];
  const hiker = parts.hiker ?? client();
  const sc = parts.sc ?? client();
  const rocket = client();
  const scKey = opts.scKey ?? true;
  const clients: RouteClients = { hikerapi: hiker, scrapecreators: sc, rocketapi: rocket, herascrape: client() };
  const router = new RoutedStoryProvider(
    {
      settings: {
        ...DEFAULT_PROVIDER_SETTINGS,
        order: ["scrapecreators", "hikerapi", "rocketapi"],
        // Scrape Creators plus one HikerAPI call when it has a key; a single HikerAPI call when not.
        maxProviders: scKey ? 2 : 1,
        enabled: { ...DEFAULT_PROVIDER_SETTINGS.enabled },
        ...opts.settings,
      },
      configured: cfg("hikerapi", ...(scKey ? (["scrapecreators"] as const) : [])),
    },
    clients,
    async (r) => {
      records.push(r);
    },
  );
  return { router, records, hiker, sc, rocket };
}

const timeout = () => new ProviderError("timed out", "UPSTREAM_TIMEOUT", undefined, true);
const rateLimited = () => new ProviderError("429", "RATE_LIMITED", undefined, true);
const blocked = () => new ProviderError("login wall", "UPSTREAM_ERROR", undefined, true);

describe("first tier: success", () => {
  it("serves profile metadata from Scrape Creators and never calls HikerAPI", async () => {
    const { router, hiker, records } = setup({});
    expect((await router.getBasicProfile("alice"))?.username).toBe("alice");
    expect(hiker.getBasicProfile).not.toHaveBeenCalled();
    expect(records).toMatchObject([{ provider: "scrapecreators", ok: true, isFallback: false }]);
  });

  it("serves posts/reels from Scrape Creators without a HikerAPI call", async () => {
    const { router, hiker } = setup({});
    await router.getPosts("alice");
    expect(hiker.getPosts).not.toHaveBeenCalled();
  });

  it("treats a confirmed 'no such profile' as the answer and does not buy a second opinion", async () => {
    const { router, hiker } = setup({ sc: client({ getBasicProfile: vi.fn(async () => null) }) });
    expect(await router.getBasicProfile("ghost")).toBeNull();
    expect(hiker.getBasicProfile).not.toHaveBeenCalled();
  });
});

describe("first tier: failure → one eligible fallback", () => {
  it.each([
    ["timeout", timeout],
    ["rate limit", rateLimited],
    ["login wall / blocked", blocked],
  ])("falls back to exactly one HikerAPI call on %s", async (_name, make) => {
    const { router, hiker, sc, rocket, records } = setup({ sc: failing(make) });
    expect((await router.getBasicProfile("alice"))?.username).toBe("alice");
    expect(sc.getBasicProfile).toHaveBeenCalledTimes(1);
    expect(hiker.getBasicProfile).toHaveBeenCalledTimes(1);
    expect(rocket.getBasicProfile).not.toHaveBeenCalled();
    expect(records).toMatchObject([
      { provider: "scrapecreators", ok: false, isFallback: false },
      { provider: "hikerapi", ok: true, isFallback: true, fallbackReason: expect.stringContaining("scrapecreators") },
    ]);
  });

  it("does not fall back on invalid input, which no other provider can resolve", async () => {
    const bad = failing(() => new ProviderError("Invalid username.", "UPSTREAM_ERROR"));
    const { router, hiker } = setup({ sc: bad });
    await expect(router.getBasicProfile("x")).rejects.toMatchObject({ retryable: false });
    expect(hiker.getBasicProfile).not.toHaveBeenCalled();
  });

  it("is skipped entirely when Scrape Creators has no key", async () => {
    const { router, sc, hiker } = setup({}, { scKey: false });
    await router.getBasicProfile("alice");
    expect(sc.getBasicProfile).not.toHaveBeenCalled();
    expect(hiker.getBasicProfile).toHaveBeenCalledTimes(1);
  });
});

describe("operations Scrape Creators cannot serve go straight to the next provider", () => {
  it("Stories and the combined profile never touch Scrape Creators", async () => {
    const { router, hiker, sc } = setup({});
    await router.getStories("alice", { userId: "1" });
    await router.getProfile("alice");

    expect(sc.getStories).not.toHaveBeenCalled();
    expect(sc.getProfile).not.toHaveBeenCalled();
    expect(hiker.getStories).toHaveBeenCalledWith("alice", { userId: "1" });
    expect(hiker.getProfile).toHaveBeenCalledTimes(1);
  });

  it("Highlights and single post/highlight by URL are served by Scrape Creators when it is first", async () => {
    const { router, hiker, sc } = setup({});
    await router.getHighlights("alice", { userId: "1" });
    await router.getHighlightItems("https://www.instagram.com/stories/highlights/1/");
    await router.getPostByShortcode("ABC");
    expect(sc.getHighlights).toHaveBeenCalledTimes(1);
    expect(sc.getHighlightItems).toHaveBeenCalledTimes(1);
    expect(sc.getPostByShortcode).toHaveBeenCalledTimes(1);
    for (const fn of [hiker.getHighlights, hiker.getHighlightItems!, hiker.getPostByShortcode!]) {
      expect(fn).not.toHaveBeenCalled();
    }
  });

  it("Stories go to RocketAPI when it is ranked above HikerAPI", async () => {
    const hiker = client();
    const rocket = client();
    const withRocket = new RoutedStoryProvider(
      {
        settings: { ...DEFAULT_PROVIDER_SETTINGS, order: ["scrapecreators", "rocketapi", "hikerapi"], maxProviders: 3 },
        configured: cfg("scrapecreators", "rocketapi", "hikerapi"),
      },
      { scrapecreators: client(), rocketapi: rocket, hikerapi: hiker, herascrape: client() },
      async () => {},
    );
    await withRocket.getStories("alice");
    expect(rocket.getStories).toHaveBeenCalledTimes(1);
    expect(hiker.getStories).not.toHaveBeenCalled();
  });

  it("passes the user id hint through to the provider", async () => {
    const { router, hiker } = setup({}, { scKey: false });
    await router.getPosts("alice", { userId: "42" });
    expect(hiker.getPosts).toHaveBeenCalledWith("alice", { userId: "42" });
  });
});

describe("no retry storms", () => {
  it("stops sending traffic to a failing first tier once its circuit opens", async () => {
    const sc = failing(timeout);
    const { router, hiker } = setup({ sc });

    // Threshold is 3: the first three requests each try Scrape Creators once, then fall back to HikerAPI once.
    for (let i = 0; i < 3; i++) await router.getBasicProfile(`user${i}`);
    expect(sc.getBasicProfile).toHaveBeenCalledTimes(3);
    expect(await isCircuitOpen("scrapecreators")).toBe(true);

    for (let i = 3; i < 8; i++) await router.getBasicProfile(`user${i}`);
    expect(sc.getBasicProfile).toHaveBeenCalledTimes(3); // no further attempts while open
    expect(hiker.getBasicProfile).toHaveBeenCalledTimes(8); // each request still got exactly one HikerAPI call
  });

  it("an isolated failure followed by success does not accumulate toward a trip", async () => {
    const sc = client({
      getBasicProfile: vi
        .fn()
        .mockRejectedValueOnce(timeout())
        .mockRejectedValueOnce(timeout())
        .mockResolvedValueOnce(profile("a"))
        .mockRejectedValueOnce(timeout())
        .mockRejectedValueOnce(timeout()),
    });
    const { router } = setup({ sc });
    for (let i = 0; i < 5; i++) await router.getBasicProfile("a");
    expect(await isCircuitOpen("scrapecreators")).toBe(false);
  });

  it("does not count our own call budget running out as a provider failure", async () => {
    const hiker = client({
      getBasicProfile: vi.fn(async () => { throw new CallBudgetError("HikerAPI", 4); }),
    });
    const { router } = setup({ hiker }, { scKey: false });
    for (let i = 0; i < 6; i++) await expect(router.getBasicProfile("a")).rejects.toBeInstanceOf(CallBudgetError);
    expect(await isCircuitOpen("hikerapi")).toBe(false);
  });

  it("fails fast with no provider call when every provider in the plan has an open circuit", async () => {
    const hiker = failing(timeout);
    const { router } = setup({ hiker }, { scKey: false });
    for (let i = 0; i < 3; i++) await expect(router.getBasicProfile("a")).rejects.toBeTruthy();
    expect(hiker.getBasicProfile).toHaveBeenCalledTimes(3);

    await expect(router.getBasicProfile("a")).rejects.toMatchObject({ message: expect.stringContaining("temporarily unavailable") });
    expect(hiker.getBasicProfile).toHaveBeenCalledTimes(3);
  });
});
