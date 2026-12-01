import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeRedis } from "./fake-redis";

let redis: FakeRedis | null;
vi.mock("@/lib/redis", () => ({ getRedisClient: () => redis }));

import { readConfigItems, storeConfigItem } from "@/lib/config-store";
import { applyConfigWrite, getConfigItems, resetProviderConfigForTests, writeConfigItem } from "../provider-config";

beforeEach(() => {
  redis = new FakeRedis();
  resetProviderConfigForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("config store (one Redis hash)", () => {
  it("stores items as JSON in a single hash and reads back exactly what was written", async () => {
    const keys = [{ id: "1", label: "A", key: "secret-1", addedAt: "2026-01-01T00:00:00Z" }];
    await storeConfigItem("rocketApiKeys", keys);
    await storeConfigItem("apiProviderSettings", { order: ["hikerapi"], maxProviders: 1, enabled: {} });

    expect(redis!.keys()).toEqual(["app-config"]);
    expect(await readConfigItems(["rocketApiKeys", "apiProviderSettings"])).toEqual({
      rocketApiKeys: keys,
      apiProviderSettings: { order: ["hikerapi"], maxProviders: 1, enabled: {} },
    });
  });

  it("returns only the items that exist, and {} when none do", async () => {
    await storeConfigItem("hikerApiKeys", []);
    expect(await readConfigItems(["hikerApiKeys", "missing"])).toEqual({ hikerApiKeys: [] });
    expect(await readConfigItems(["missing"])).toEqual({});
    redis = new FakeRedis();
    expect(await readConfigItems(["hikerApiKeys"])).toEqual({});
    expect(await readConfigItems([])).toEqual({});
  });

  it("copes with a value the client library already parsed, and with text that isn't JSON", async () => {
    await redis!.hset("app-config", { parsed: { a: 1 }, text: "plain words", json: '{"b":2}' });
    expect(await readConfigItems(["parsed", "text", "json"])).toEqual({ parsed: { a: 1 }, text: "plain words", json: { b: 2 } });
  });

  it("overwrites an item, leaving the others alone", async () => {
    await storeConfigItem("a", [1]);
    await storeConfigItem("b", [2]);
    await storeConfigItem("a", [3]);
    expect(await readConfigItems(["a", "b"])).toEqual({ a: [3], b: [2] });
  });

  it("without Redis, reads and writes fail loudly (so 'no keys' is never confused with 'could not read')", async () => {
    redis = null;
    await expect(readConfigItems(["a"])).rejects.toThrow(/Redis is not configured/);
    await expect(storeConfigItem("a", [])).rejects.toThrow(/Redis is not configured/);
  });

  it("propagates a Redis error from a write instead of pretending it saved", async () => {
    redis!.hset = vi.fn(async () => {
      throw new Error("ECONNRESET");
    }) as never;
    await expect(storeConfigItem("a", [])).rejects.toThrow("ECONNRESET");
  });
});

describe("writeConfigItem (store + this instance's snapshot)", () => {
  it("a saved key list is used at once on this instance, and persisted for every other one", async () => {
    await writeConfigItem("hikerApiKeys", [{ id: "1", label: "A", key: "k1", addedAt: "x" }]);
    expect((await getConfigItems())["hikerApiKeys"]).toEqual([{ id: "1", label: "A", key: "k1", addedAt: "x" }]);
    expect(await readConfigItems(["hikerApiKeys"])).toHaveProperty("hikerApiKeys");
  });

  it("nothing is applied locally when the store rejects the write", async () => {
    redis!.hset = vi.fn(async () => {
      throw new Error("down");
    }) as never;
    await expect(writeConfigItem("hikerApiKeys", [{ id: "1", key: "k1" }])).rejects.toThrow("down");
    expect((await getConfigItems())["hikerApiKeys"]).toBeUndefined();
    applyConfigWrite("hikerApiKeys", []); // (the helper itself stays usable)
  });
});
