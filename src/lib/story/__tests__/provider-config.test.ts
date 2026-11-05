import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Global Config read-count and cache-invalidation tests. Every `getAll` / `get`
 * call on the SDK is one billed read, so these assert exact call counts.
 */
const gc = vi.hoisted(() => ({
  items: {} as Record<string, unknown>,
  fail: false,
  delayMs: 0,
}));
const getAllMock = vi.hoisted(() =>
  // `opts` is part of the signature only so tests can assert on `consistentRead`.
  vi.fn(async (...[keys]: [keys?: string[], opts?: { consistentRead?: boolean }]) => {
    // Like a real read, the answer reflects the store when the request was made.
    const fail = gc.fail;
    const out: Record<string, unknown> = {};
    for (const k of keys ?? Object.keys(gc.items)) if (k in gc.items) out[k] = structuredClone(gc.items[k]);
    if (gc.delayMs) await new Promise((r) => setTimeout(r, gc.delayMs));
    if (fail) throw new Error("network down");
    return out;
  }),
);
const getMock = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@vercel/global-config", () => ({ getAll: getAllMock, get: getMock }));
vi.mock("@/lib/redis", () => ({ getRedisClient: () => null }));

import {
  applyConfigWrite,
  CONFIG_ITEMS,
  configCacheTtlSeconds,
  getConfigItems,
  readConfigItemsFresh,
  resetProviderConfigForTests,
} from "../provider-config";
import { getAllApiKeys, getAllHikerApiKeys, getStoredKeys, getStoredKeysFresh, writeStoredKeys } from "../key-store";
import { getProviderSettings } from "../provider-settings";
import { getProvider, lazyProvider } from "../index";
import { RoutedStoryProvider } from "../provider-router";
import type { StoryProvider } from "../provider";

const key = (id: string, value = `${id}-secret`) => ({ id, label: id, key: value, addedAt: "2026-01-01T00:00:00Z" });

beforeEach(() => {
  resetProviderConfigForTests();
  getAllMock.mockClear();
  getMock.mockClear();
  gc.fail = false;
  gc.delayMs = 0;
  gc.items = {
    [CONFIG_ITEMS.hikerapi]: [key("h1")],
    [CONFIG_ITEMS.scrapecreators]: [key("s1")],
    [CONFIG_ITEMS.rocketapi]: [key("r1"), key("r2")],
    [CONFIG_ITEMS.settings]: { order: ["hikerapi", "scrapecreators", "rocketapi"], maxProviders: 2, enabled: {} },
    // Left over from the removed providers; must never be read.
    tikHubKeys: [key("t1")],
    featuredProfiles: [{ username: "nasa" }],
  };
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubEnv("PROVIDER_CONFIG_CACHE_TTL_S", "");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("Global Config read count", () => {
  it("reads every provider item with ONE getAll, and never the removed providers' items", async () => {
    await getConfigItems();
    expect(getAllMock).toHaveBeenCalledTimes(1);
    expect(getMock).not.toHaveBeenCalled();
    const [keys] = getAllMock.mock.calls[0];
    expect([...(keys ?? [])].sort()).toEqual(["apiProviderSettings", "hikerApiKeys", "rocketApiKeys", "scrapeCreatorsKeys"]);
    expect(keys).not.toContain("tikHubKeys");
  });

  it("building a provider plus every key/settings helper a request uses costs one read in total", async () => {
    const provider = await getProvider();
    await getProviderSettings();
    await getAllHikerApiKeys();
    await getAllApiKeys("scrapecreators");
    await getAllApiKeys("rocketapi");
    await getStoredKeys("rocketapi");
    // Provider clients re-check their keys before and during each call; simulate a busy request.
    for (let i = 0; i < 20; i++) await getAllApiKeys("hikerapi");
    expect(provider).toBeInstanceOf(RoutedStoryProvider);
    expect(getAllMock).toHaveBeenCalledTimes(1);
  });

  it("100 concurrent lookups on a cold instance share one in-flight read", async () => {
    gc.delayMs = 20;
    await Promise.all(Array.from({ length: 100 }, () => getProvider()));
    expect(getAllMock).toHaveBeenCalledTimes(1);
  });

  it("re-reads only after the TTL (default 60 s)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    expect(configCacheTtlSeconds()).toBe(60);
    await getConfigItems();
    vi.setSystemTime(Date.now() + 59_000);
    await getConfigItems();
    expect(getAllMock).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 2_000);
    await getConfigItems();
    expect(getAllMock).toHaveBeenCalledTimes(2);
  });

  it("the TTL is configurable, capped at 600 s, and 0 disables the cache", async () => {
    vi.stubEnv("PROVIDER_CONFIG_CACHE_TTL_S", "30");
    expect(configCacheTtlSeconds()).toBe(30);
    vi.stubEnv("PROVIDER_CONFIG_CACHE_TTL_S", "99999");
    expect(configCacheTtlSeconds()).toBe(600);
    vi.stubEnv("PROVIDER_CONFIG_CACHE_TTL_S", "nonsense");
    expect(configCacheTtlSeconds()).toBe(60);

    vi.stubEnv("PROVIDER_CONFIG_CACHE_TTL_S", "0");
    await getConfigItems();
    await getConfigItems();
    expect(getAllMock).toHaveBeenCalledTimes(2);
  });
});

describe("outages", () => {
  it("a failed read on a cold instance degrades to 'no keys' without throwing", async () => {
    gc.fail = true;
    expect(await getAllApiKeys("hikerapi")).toEqual([]);
    expect((await getProviderSettings()).order).toEqual(["scrapecreators", "hikerapi", "rocketapi"]);
  });

  it("keeps serving the last good snapshot during an outage, and retries after 5 s rather than on every request", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await getConfigItems();
    vi.setSystemTime(Date.now() + 61_000);
    gc.fail = true;

    expect(await getAllApiKeys("rocketapi")).toEqual(["r1-secret", "r2-secret"]);
    expect(getAllMock).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 10; i++) await getAllApiKeys("rocketapi");
    expect(getAllMock).toHaveBeenCalledTimes(2);

    vi.setSystemTime(Date.now() + 5_001);
    gc.fail = false;
    await getConfigItems();
    expect(getAllMock).toHaveBeenCalledTimes(3);
  });
});

describe("admin changes and cache invalidation", () => {
  it("fresh reads bypass every cache (consistentRead) and throw on failure", async () => {
    await getConfigItems();
    expect((await getStoredKeysFresh("hikerapi")).map((k) => k.id)).toEqual(["h1"]);
    expect(getAllMock).toHaveBeenLastCalledWith(expect.any(Array), { consistentRead: true });

    gc.fail = true;
    await expect(readConfigItemsFresh()).rejects.toThrow("network down");
    await expect(getStoredKeysFresh("hikerapi")).rejects.toThrow();
  });

  it("a key removed in the admin stops being used on this instance immediately", async () => {
    expect(await getAllApiKeys("rocketapi")).toEqual(["r1-secret", "r2-secret"]);
    applyConfigWrite(CONFIG_ITEMS.rocketapi, [key("r2")]);
    expect(await getAllApiKeys("rocketapi")).toEqual(["r2-secret"]);
    expect(getAllMock).toHaveBeenCalledTimes(1); // no extra read needed
  });

  it("a provider disabled in the admin stops being planned on this instance immediately", async () => {
    await getProvider();
    applyConfigWrite(CONFIG_ITEMS.settings, {
      order: ["hikerapi", "scrapecreators", "rocketapi"],
      maxProviders: 3,
      enabled: { hikerapi: false, scrapecreators: false, rocketapi: false },
    });
    // Nothing enabled any more: the keyed router is no longer used.
    expect(await getProvider()).not.toBeInstanceOf(RoutedStoryProvider);
  });

  it("a read that started before an admin write never overwrites the new value", async () => {
    gc.delayMs = 30;
    const slow = getConfigItems(); // in flight, will return the OLD list
    applyConfigWrite(CONFIG_ITEMS.rocketapi, [key("r9")]);
    gc.items[CONFIG_ITEMS.rocketapi] = [key("r9")];
    expect(((await slow)[CONFIG_ITEMS.rocketapi] as { id: string }[]).map((k) => k.id)).toEqual(["r1", "r2"]);
    // The stale in-flight result was discarded instead of cached: the next read sees the write.
    expect(await getAllApiKeys("rocketapi")).toEqual(["r9-secret"]);
  });

  it("writes outside the provider items (e.g. featured profiles) don't touch the snapshot", async () => {
    await getConfigItems();
    applyConfigWrite("featuredProfiles", []);
    applyConfigWrite("tikHubKeys", [key("t2")]);
    expect(Object.keys(await getConfigItems()).sort()).toEqual([
      "apiProviderSettings",
      "hikerApiKeys",
      "rocketApiKeys",
      "scrapeCreatorsKeys",
    ]);
  });

  it("a successful Global Config write updates this instance's snapshot", async () => {
    vi.stubEnv("VERCEL_API_TOKEN", "test-token");
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await getConfigItems();
    await writeStoredKeys([key("h2")], "hikerapi");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await getAllHikerApiKeys()).toEqual(["h2-secret"]);
    expect(getAllMock).toHaveBeenCalledTimes(1);
  });

  it("a failed write leaves the snapshot unchanged", async () => {
    vi.stubEnv("VERCEL_API_TOKEN", "test-token");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 500 })));
    await getConfigItems();
    await expect(writeStoredKeys([], "hikerapi")).rejects.toThrow(/Failed to update/);
    expect(await getAllHikerApiKeys()).toEqual(["h1-secret"]);
  });
});

describe("lazyProvider", () => {
  it("builds once on first use and reuses it", async () => {
    const built = { getProfile: vi.fn() } as unknown as StoryProvider;
    const build = vi.fn(async () => built);
    const p = lazyProvider(build);
    expect(build).not.toHaveBeenCalled();
    expect(await p()).toBe(built);
    expect(await p()).toBe(built);
    expect(build).toHaveBeenCalledTimes(1);
  });

  it("does not remember a failed build", async () => {
    const build = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValueOnce({ getProfile: vi.fn() });
    const p = lazyProvider(build);
    await expect(p()).rejects.toThrow("boom");
    await expect(p()).resolves.toBeTruthy();
    expect(build).toHaveBeenCalledTimes(2);
  });
});
