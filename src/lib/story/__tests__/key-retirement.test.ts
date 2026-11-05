import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeRedis } from "./fake-redis";

let redis: FakeRedis | null;
const state = vi.hoisted(() => ({
  stored: [] as { id: string; label: string; key: string; addedAt: string }[],
  writes: [] as string[][],
  failWrite: false,
}));
vi.mock("@/lib/redis", () => ({ getRedisClient: () => redis }));
vi.mock("../key-store", () => ({
  getStoredKeysFresh: vi.fn(async () => state.stored),
  writeStoredKeys: vi.fn(async (keys: { key: string }[]) => {
    if (state.failWrite) throw new Error("VERCEL_API_TOKEN is not configured — Global Config writes are disabled.");
    state.writes.push(keys.map((k) => k.key));
    state.stored = keys as typeof state.stored;
  }),
}));
const usage = vi.hoisted(() => ({ result: { status: "ok", summary: "0 requests left", remaining: 0 } as unknown }));
vi.mock("../rocketapi-balance", () => ({ getRocketBalance: vi.fn(async () => usage.result) }));

import { getRetiredKeys, retireExhaustedKey } from "../key-retirement";
import { getKeyIssue, resetKeyHealthForTests } from "../key-health";
import { getRocketBalance } from "../rocketapi-balance";

const entry = (id: string, key: string) => ({ id, label: `Account ${id}`, key, addedAt: "2026-01-01T00:00:00Z" });

beforeEach(() => {
  redis = new FakeRedis();
  resetKeyHealthForTests();
  state.stored = [entry("1", "rk-secret-one"), entry("2", "rk-secret-two"), entry("3", "rk-secret-three")];
  state.writes = [];
  state.failWrite = false;
  usage.result = { status: "ok", summary: "0 requests left", remaining: 0 };
  vi.mocked(getRocketBalance).mockClear();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("removing a RocketAPI key whose credits are used up", () => {
  it("removes it from the key list when RocketAPI's /usage confirms 0 left, and keeps the other keys", async () => {
    expect(await retireExhaustedKey("rocketapi", "rk-secret-one", "balance is empty")).toBe("removed");
    expect(state.stored.map((k) => k.key)).toEqual(["rk-secret-two", "rk-secret-three"]);
    expect(state.writes).toHaveLength(1);
  });

  it("removes only the exhausted key, wherever it sits in the list", async () => {
    await retireExhaustedKey("rocketapi", "rk-secret-two", "x");
    expect(state.stored.map((k) => k.id)).toEqual(["1", "3"]);
  });

  it("can remove the last remaining key too (the provider then shows 'No key')", async () => {
    state.stored = [entry("1", "rk-secret-one")];
    expect(await retireExhaustedKey("rocketapi", "rk-secret-one", "x")).toBe("removed");
    expect(state.stored).toEqual([]);
  });

  it("stops using the key immediately, even before the removal has propagated", async () => {
    await retireExhaustedKey("rocketapi", "rk-secret-one", "x");
    expect((await getKeyIssue("rocketapi", "rk-secret-one"))?.issue).toBe("out_of_credits");
  });

  it("remembers what it removed for the admin page — label and a masked fragment, never the key", async () => {
    await retireExhaustedKey("rocketapi", "rk-secret-one", "balance is empty");
    const [r] = await getRetiredKeys("rocketapi");
    expect(r).toMatchObject({ label: "Account 1", mask: "rk-s…-one", why: "balance is empty" });
    expect(JSON.stringify(redis!.keys())).not.toContain("rk-secret");
    expect(JSON.stringify(await getRetiredKeys("rocketapi"))).not.toContain("rk-secret-one");
  });

  it("keeps the newest removals first and only the most recent 20", async () => {
    for (let i = 0; i < 25; i++) {
      state.stored = [entry(String(i), `rk-key-number-${i}-abcd`)];
      await retireExhaustedKey("rocketapi", `rk-key-number-${i}-abcd`, "x");
    }
    const all = await getRetiredKeys("rocketapi", 50);
    expect(all).toHaveLength(20);
    expect(all[0].label).toBe("Account 24");
  });
});

describe("it never removes a key without proof", () => {
  it.each([
    ["credits left", { status: "ok", summary: "4,210 requests left", remaining: 4210 }],
    ["usage in a format it can't read", { status: "ok", summary: "Key OK (usage format not recognised)", remaining: null }],
    ["a rejected key", { status: "invalid" }],
    ["a /usage error", { status: "error", message: "HTTP 502" }],
  ])("keeps the key when /usage reports %s", async (_name, result) => {
    usage.result = result;
    expect(await retireExhaustedKey("rocketapi", "rk-secret-one", "x")).toBe("not_confirmed");
    expect(state.stored).toHaveLength(3);
    expect(state.writes).toEqual([]);
    expect(await getRetiredKeys("rocketapi")).toEqual([]);
    expect(await getKeyIssue("rocketapi", "rk-secret-one")).toBeNull(); // not even skipped: nothing proves it is dead
  });

  it("does nothing if the key is no longer in the list", async () => {
    state.stored = [entry("2", "rk-secret-two")];
    expect(await retireExhaustedKey("rocketapi", "rk-secret-one", "x")).toBe("already_gone");
    expect(state.writes).toEqual([]);
  });

  it("reports a failed write (e.g. no VERCEL_API_TOKEN) without throwing, and keeps the key in the list", async () => {
    state.failWrite = true;
    expect(await retireExhaustedKey("rocketapi", "rk-secret-one", "x")).toBe("failed");
    expect(state.stored).toHaveLength(3);
    // …but it is still skipped, so lookups don't keep hitting it.
    expect((await getKeyIssue("rocketapi", "rk-secret-one"))?.issue).toBe("out_of_credits");
  });
});

describe("overlapping removals", () => {
  it("only one removal runs at a time per provider, so a stale list can't bring a removed key back", async () => {
    const [a, b] = await Promise.all([
      retireExhaustedKey("rocketapi", "rk-secret-one", "x"),
      retireExhaustedKey("rocketapi", "rk-secret-two", "x"),
    ]);
    expect([a, b].sort()).toEqual(["busy", "removed"]);
    expect(state.writes).toHaveLength(1);
    // The one that was busy is retried the next time that key fails; the list is never left inconsistent.
    expect(state.stored.length).toBe(2);
  });

  it("releases the lock afterwards so the next removal can go ahead", async () => {
    await retireExhaustedKey("rocketapi", "rk-secret-one", "x");
    expect(redis!.keys().filter((k) => k.startsWith("key-retire-lock:"))).toEqual([]);
    expect(await retireExhaustedKey("rocketapi", "rk-secret-two", "x")).toBe("removed");
  });

  it("works without Redis (no lock, no admin note)", async () => {
    redis = null;
    expect(await retireExhaustedKey("rocketapi", "rk-secret-one", "x")).toBe("removed");
    expect(await getRetiredKeys("rocketapi")).toEqual([]);
  });
});
