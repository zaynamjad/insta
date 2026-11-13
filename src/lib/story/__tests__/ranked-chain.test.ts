import { beforeEach, describe, expect, it, vi } from "vitest";
import { RoutedStoryProvider, type RouteClients } from "../provider-router";
import { ProviderError, type StoryProvider } from "../provider";
import { DEFAULT_PROVIDER_SETTINGS, ROUTE_PROVIDER_IDS, type RouteProviderId } from "../provider-settings";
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
  followers: 1,
  following: null,
  posts: null,
  isVerified: false,
  isPublic: true,
  stories: [],
  category: null,
  externalUrl: null,
});

const ok = () =>
  ({
    getProfile: vi.fn(async (u: string) => profile(u)),
    getBasicProfile: vi.fn(async (u: string) => profile(u)),
    getStories: vi.fn(async () => []),
    getPosts: vi.fn(async () => []),
    getPostByShortcode: vi.fn(async () => null),
    getHighlights: vi.fn(async () => []),
    getHighlightItems: vi.fn(async () => null),
  }) satisfies StoryProvider;

const failing = (err: () => Error): StoryProvider => ({
  ...ok(),
  getProfile: vi.fn(async () => { throw err(); }),
  getBasicProfile: vi.fn(async () => { throw err(); }),
  getStories: vi.fn(async () => { throw err(); }),
  getPosts: vi.fn(async () => { throw err(); }),
  getHighlights: vi.fn(async () => { throw err(); }),
});

const timeout = () => new ProviderError("timed out", "UPSTREAM_TIMEOUT", undefined, true);
const rateLimited = () => new ProviderError("429", "RATE_LIMITED", undefined, true);
const server5xx = () => new ProviderError("5xx", "UPSTREAM_ERROR", undefined, true);

function chain(
  order: RouteProviderId[],
  maxProviders: number,
  clients: Partial<Record<RouteProviderId, StoryProvider>>,
  configured: RouteProviderId[] = ["hikerapi", "scrapecreators", "rocketapi"],
) {
  const records: ProviderAttemptRecord[] = [];
  const all: RouteClients = {
    hikerapi: ok(),
    scrapecreators: ok(),
    rocketapi: ok(),
    herascrape: ok(),
    ...clients,
  };
  const router = new RoutedStoryProvider(
    {
      settings: { ...DEFAULT_PROVIDER_SETTINGS, order, maxProviders, enabled: { ...DEFAULT_PROVIDER_SETTINGS.enabled } },
      configured: Object.fromEntries(ROUTE_PROVIDER_IDS.map((id) => [id, configured.includes(id)])) as Record<RouteProviderId, boolean>,
    },
    all,
    async (r) => {
      records.push(r);
    },
  );
  return { router, records, all };
}

const ORDER: RouteProviderId[] = ["rocketapi", "hikerapi", "scrapecreators"];

describe("ranked fallback chain (1st → 2nd → 3rd)", () => {
  it("serves from the 1st provider and touches no other", async () => {
    const { router, all } = chain(ORDER, 3, {});
    await router.getBasicProfile("alice");
    expect(all.rocketapi.getBasicProfile).toHaveBeenCalledTimes(1);
    for (const id of ["hikerapi", "scrapecreators"] as const) {
      expect(all[id].getBasicProfile).not.toHaveBeenCalled();
    }
  });

  it("walks 1st → 2nd → 3rd on consecutive retryable failures and each is called exactly once", async () => {
    const { router, records, all } = chain(ORDER, 3, { rocketapi: failing(timeout), hikerapi: failing(rateLimited) });
    expect((await router.getBasicProfile("alice"))?.username).toBe("alice");
    expect(all.rocketapi.getBasicProfile).toHaveBeenCalledTimes(1);
    expect(all.hikerapi.getBasicProfile).toHaveBeenCalledTimes(1);
    expect(all.scrapecreators.getBasicProfile).toHaveBeenCalledTimes(1);
    expect(records.map((r) => [r.provider, r.ok, r.isFallback])).toEqual([
      ["rocketapi", false, false],
      ["hikerapi", false, true],
      ["scrapecreators", true, true],
    ]);
    expect(records[2].fallbackReason).toContain("hikerapi");
  });

  it("stops at maxProviders: with 2 allowed, the 3rd provider is never called", async () => {
    const { router, all } = chain(ORDER, 2, { rocketapi: failing(server5xx), hikerapi: failing(timeout) });
    await expect(router.getBasicProfile("alice")).rejects.toMatchObject({ code: "UPSTREAM_TIMEOUT" });
    expect(all.scrapecreators.getBasicProfile).not.toHaveBeenCalled();
  });

  it("maxProviders 1 = no failover at all", async () => {
    const { router, all } = chain(ORDER, 1, { rocketapi: failing(timeout) });
    await expect(router.getBasicProfile("alice")).rejects.toThrow();
    expect(all.hikerapi.getBasicProfile).not.toHaveBeenCalled();
  });

  it("when every allowed provider fails, throws the last error after trying each once", async () => {
    const { router, all } = chain(ORDER, 3, {
      rocketapi: failing(rateLimited),
      hikerapi: failing(server5xx),
      scrapecreators: failing(timeout),
    });
    await expect(router.getPosts("alice")).rejects.toMatchObject({ code: "UPSTREAM_TIMEOUT" });
    for (const id of ORDER) {
      expect(all[id].getPosts).toHaveBeenCalledTimes(1);
    }
  });

  it("changing the order changes who is Primary, with the same clients", async () => {
    const a = chain(["hikerapi", "rocketapi", "scrapecreators"], 2, {});
    await a.router.getHighlights("alice");
    expect(a.all.hikerapi.getHighlights).toHaveBeenCalledTimes(1);
    expect(a.all.rocketapi.getHighlights).not.toHaveBeenCalled();

    const b = chain(["rocketapi", "hikerapi", "scrapecreators"], 2, {});
    await b.router.getHighlights("alice");
    expect(b.all.rocketapi.getHighlights).toHaveBeenCalledTimes(1);
    expect(b.all.hikerapi.getHighlights).not.toHaveBeenCalled();
  });

  it("does not fall through on a definitive answer ('not found') or invalid input", async () => {
    const notFound = chain(ORDER, 3, { rocketapi: { ...ok(), getBasicProfile: vi.fn(async () => null) } });
    await expect(notFound.router.getBasicProfile("ghost")).resolves.toBeNull();
    expect(notFound.all.hikerapi.getBasicProfile).not.toHaveBeenCalled();

    const invalid = chain(ORDER, 3, { rocketapi: failing(() => new ProviderError("Invalid username.", "UPSTREAM_ERROR")) });
    await expect(invalid.router.getBasicProfile("x")).rejects.toMatchObject({ retryable: false });
    expect(invalid.all.hikerapi.getBasicProfile).not.toHaveBeenCalled();
  });

  it("skips providers without a key or switched off, keeping the rest in rank order", async () => {
    const { router, all } = chain(ORDER, 3, { hikerapi: failing(timeout) }, ["hikerapi", "scrapecreators"]);
    // RocketAPI has no key: the chain is hikerapi → scrapecreators.
    await router.getBasicProfile("alice");
    expect(all.rocketapi.getBasicProfile).not.toHaveBeenCalled();
    expect(all.hikerapi.getBasicProfile).toHaveBeenCalledTimes(1);
    expect(all.scrapecreators.getBasicProfile).toHaveBeenCalledTimes(1);
  });

  it("Stories skip providers without a Stories endpoint (Scrape Creators) and go to the next ranked one", async () => {
    const { router, all } = chain(["scrapecreators", "rocketapi", "hikerapi"], 2, {});
    await router.getStories("alice", { userId: "1" });
    expect(all.scrapecreators.getStories).not.toHaveBeenCalled();
    expect(all.rocketapi.getStories).toHaveBeenCalledWith("alice", { userId: "1" });
  });

  it("a failing provider's circuit opens, and later lookups go straight to the next in rank", async () => {
    const rocket = failing(timeout);
    const { router, all } = chain(ORDER, 2, { rocketapi: rocket });
    for (let i = 0; i < 3; i++) await router.getBasicProfile(`user${i}`);
    expect(await isCircuitOpen("rocketapi")).toBe(true);
    for (let i = 3; i < 7; i++) await router.getBasicProfile(`user${i}`);
    expect(rocket.getBasicProfile).toHaveBeenCalledTimes(3); // no further traffic while the circuit is open
    expect(all.hikerapi.getBasicProfile).toHaveBeenCalledTimes(7); // each lookup still got exactly one answer
  });

  it("a failure in one lookup never leaks into another provider's circuit", async () => {
    const { router } = chain(ORDER, 3, { rocketapi: failing(timeout) });
    for (let i = 0; i < 3; i++) await router.getBasicProfile(`u${i}`);
    expect(await isCircuitOpen("rocketapi")).toBe(true);
    expect(await isCircuitOpen("hikerapi")).toBe(false);
    expect(await isCircuitOpen("scrapecreators")).toBe(false);
  });
});
