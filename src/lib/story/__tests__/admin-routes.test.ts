import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

/**
 * Admin API key management, provider settings and authentication, exercised
 * through the real route handlers and the real session signing. Only the
 * config store (Redis reads and writes) is faked.
 */
const gc = vi.hoisted(() => ({ items: {} as Record<string, unknown>, fail: false }));
const getAllMock = vi.hoisted(() =>
  vi.fn(async (keys?: string[]) => {
    if (gc.fail) throw new Error("Redis unreachable");
    const out: Record<string, unknown> = {};
    for (const k of keys ?? []) if (k in gc.items) out[k] = structuredClone(gc.items[k]);
    return out;
  }),
);
const storeMock = vi.hoisted(() =>
  vi.fn(async (key: string, value: unknown) => {
    gc.items[key] = structuredClone(value); // the store now holds the written value
  }),
);
vi.mock("@/lib/config-store", () => ({ readConfigItems: getAllMock, storeConfigItem: storeMock }));
vi.mock("@/lib/redis", () => ({ getRedisClient: () => null }));

import { POST as keysPost } from "@/app/admin/api-management/keys/route";
import { POST as settingsPost } from "@/app/admin/api-management/settings/route";
import { POST as testPost } from "@/app/admin/api-management/test/route";
import { POST as loginPost } from "@/app/admin/api-management/login/route";
import { ADMIN_SESSION_COOKIE, createSessionToken } from "@/lib/admin-auth";
import { CONFIG_ITEMS, resetProviderConfigForTests } from "../provider-config";
import { getAllApiKeys } from "../key-store";
import { getProviderSettings } from "../provider-settings";

const entry = (id: string) => ({ id, label: id, key: `${id}-secret`, addedAt: "2026-01-01T00:00:00Z" });

function form(path: string, fields: Record<string, string>, opts: { session?: string | null } = {}) {
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.set(k, v);
  const headers = new Headers();
  const session = opts.session === undefined ? createSessionToken() : opts.session;
  if (session) headers.set("cookie", `${ADMIN_SESSION_COOKIE}=${session}`);
  return new NextRequest(`https://example.test${path}`, { method: "POST", body, headers });
}

const location = (res: Response) => new URL(res.headers.get("location")!);
const patches = () => storeMock.mock.calls.map(([key, value]) => ({ key, value }) as { key: string; value: unknown });

beforeEach(() => {
  resetProviderConfigForTests();
  getAllMock.mockClear();
  storeMock.mockClear();
  gc.fail = false;
  gc.items = {
    [CONFIG_ITEMS.hikerapi]: [entry("h1")],
    [CONFIG_ITEMS.scrapecreators]: [],
    [CONFIG_ITEMS.rocketapi]: [entry("r1"), entry("r2")],
    [CONFIG_ITEMS.settings]: { order: ["scrapecreators", "hikerapi", "rocketapi"], maxProviders: 3, enabled: {} },
  };
  vi.stubEnv("ADMIN_DASHBOARD_PASSWORD", "correct horse");
  vi.stubEnv("PROVIDER_CONFIG_CACHE_TTL_S", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("authentication", () => {
  it("rejects every admin write without a valid session, before reading or writing anything", async () => {
    for (const session of [null, "garbage", "123.deadbeef"]) {
      for (const [handler, path] of [
        [keysPost, "/admin/api-management/keys"],
        [settingsPost, "/admin/api-management/settings"],
        [testPost, "/admin/api-management/test"],
      ] as const) {
        const res = await handler(form(path, { intent: "remove", provider: "hikerapi", id: "h1" }, { session }));
        expect(res.status).toBe(303);
        expect(location(res).pathname).toBe("/admin/api-management");
        expect(location(res).searchParams.get("error")).toMatch(/session expired/i);
      }
    }
    expect(getAllMock).not.toHaveBeenCalled();
    expect(storeMock).not.toHaveBeenCalled();
  });

  it("a session signed for a different password is rejected", async () => {
    const forged = createSessionToken();
    vi.stubEnv("ADMIN_DASHBOARD_PASSWORD", "another password");
    const res = await keysPost(form("/admin/api-management/keys", { intent: "remove", provider: "hikerapi", id: "h1" }, { session: forged }));
    expect(location(res).searchParams.get("error")).toMatch(/session expired/i);
  });

  it("login: a wrong password is refused, the right one sets an httpOnly session cookie", async () => {
    const bad = await loginPost(form("/admin/api-management/login", { password: "nope" }, { session: null }));
    expect(location(bad).searchParams.get("error")).toBe("Incorrect password.");
    expect(bad.headers.get("set-cookie")).toBeNull();

    const good = await loginPost(form("/admin/api-management/login", { password: "correct horse" }, { session: null }));
    expect(good.status).toBe(303);
    expect(good.headers.get("set-cookie")).toMatch(new RegExp(`${ADMIN_SESSION_COOKIE}=.+HttpOnly`, "i"));
  });
});

describe("API key management", () => {
  it("adds a key on top of the CURRENT list (a fresh read) and uses it at once", async () => {
    await getAllApiKeys("rocketapi"); // warm this instance's snapshot
    gc.items[CONFIG_ITEMS.rocketapi] = [entry("r1"), entry("r2"), entry("r3")]; // added on another server

    const res = await keysPost(form("/admin/api-management/keys", { intent: "add", provider: "rocketapi", label: "New", key: "r4-secret" }));
    expect(location(res).searchParams.get("notice")).toMatch(/other servers pick it up within 60 seconds/);
    expect(getAllMock).toHaveBeenLastCalledWith(expect.any(Array)); // read fresh, not from the snapshot

    const [write] = patches();
    expect(write.key).toBe("rocketApiKeys");
    expect((write.value as { key: string }[]).map((k) => k.key)).toEqual(["r1-secret", "r2-secret", "r3-secret", "r4-secret"]);
    expect(await getAllApiKeys("rocketapi")).toEqual(["r1-secret", "r2-secret", "r3-secret", "r4-secret"]);
  });

  it("a removed key is gone from this instance's rotation immediately", async () => {
    expect(await getAllApiKeys("rocketapi")).toEqual(["r1-secret", "r2-secret"]);
    await keysPost(form("/admin/api-management/keys", { intent: "remove", provider: "rocketapi", id: "r1" }));
    expect(await getAllApiKeys("rocketapi")).toEqual(["r2-secret"]);
  });

  it("replacing a key swaps it in place", async () => {
    await keysPost(form("/admin/api-management/keys", { intent: "replace", provider: "hikerapi", id: "h1", label: "", key: "h1-new" }));
    expect(await getAllApiKeys("hikerapi")).toEqual(["h1-new"]);
  });

  it("moving a key up or down changes which one is used first, and applies on this instance at once", async () => {
    expect(await getAllApiKeys("rocketapi")).toEqual(["r1-secret", "r2-secret"]);

    const down = await keysPost(form("/admin/api-management/keys", { intent: "move_down", provider: "rocketapi", id: "r1" }));
    expect(location(down).searchParams.get("notice")).toMatch(/Key order saved: "r1" is now #2/);
    expect(await getAllApiKeys("rocketapi")).toEqual(["r2-secret", "r1-secret"]);

    await keysPost(form("/admin/api-management/keys", { intent: "move_up", provider: "rocketapi", id: "r1" }));
    expect(await getAllApiKeys("rocketapi")).toEqual(["r1-secret", "r2-secret"]);
    // Only the order changed: every key keeps its id, label and secret.
    const written = patches().at(-1)!.value as { id: string; label: string; key: string }[];
    expect(written.map((k) => [k.id, k.label, k.key])).toEqual([["r1", "r1", "r1-secret"], ["r2", "r2", "r2-secret"]]);
  });

  it("can't move the first key up, the last key down, or a key that no longer exists — and writes nothing", async () => {
    const top = await keysPost(form("/admin/api-management/keys", { intent: "move_up", provider: "rocketapi", id: "r1" }));
    expect(location(top).searchParams.get("error")).toMatch(/already at the end/);
    const bottom = await keysPost(form("/admin/api-management/keys", { intent: "move_down", provider: "rocketapi", id: "r2" }));
    expect(location(bottom).searchParams.get("error")).toMatch(/already at the end/);
    const gone = await keysPost(form("/admin/api-management/keys", { intent: "move_up", provider: "rocketapi", id: "zzz" }));
    expect(location(gone).searchParams.get("error")).toMatch(/no longer exists/);
    expect(patches()).toEqual([]);
  });

  it("if the current list can't be read, nothing is written (other keys can't be wiped)", async () => {
    gc.fail = true;
    const res = await keysPost(form("/admin/api-management/keys", { intent: "add", provider: "hikerapi", key: "x" }));
    expect(location(res).searchParams.get("error")).toMatch(/unreachable/);
    expect(patches()).toEqual([]);
  });

  it("refuses the removed providers and an empty key", async () => {
    for (const provider of ["tikhub", "instaloader"]) {
      const res = await keysPost(form("/admin/api-management/keys", { intent: "add", provider, key: "x" }));
      expect(location(res).searchParams.get("error")).toBe("Unknown provider.");
    }
    const empty = await keysPost(form("/admin/api-management/keys", { intent: "add", provider: "hikerapi", key: "  " }));
    expect(location(empty).searchParams.get("error")).toBe("Key value is required.");
    expect(patches()).toEqual([]);
  });

  it("'Test connection' refuses the removed providers", async () => {
    const res = await testPost(form("/admin/api-management/test", { provider: "tikhub" }));
    expect(location(res).searchParams.get("error")).toBe("Unknown provider.");
  });
});

describe("provider settings", () => {
  const order = (o: Record<string, number>, extra: Record<string, string> = {}) =>
    form("/admin/api-management/settings", {
      priority_herascrape: "4", // last unless a test says otherwise
      ...Object.fromEntries(Object.entries(o).map(([id, rank]) => [`priority_${id}`, String(rank)])),
      maxProviders: "2",
      enabled_hikerapi: "on",
      enabled_rocketapi: "on",
      enabled_scrapecreators: "on",
      ...extra,
    });

  it("saves a four-provider order and applies it on this instance immediately", async () => {
    await getProviderSettings();
    const res = await settingsPost(order({ rocketapi: 1, hikerapi: 2, scrapecreators: 3 }));
    expect(location(res).searchParams.get("notice")).toMatch(/Provider order saved/);
    expect(patches()[0]).toMatchObject({
      key: "apiProviderSettings",
      value: {
        order: ["rocketapi", "hikerapi", "scrapecreators", "herascrape"],
        maxProviders: 2,
        enabled: { scrapecreators: true, hikerapi: true, rocketapi: true, herascrape: false },
      },
    });
    expect((await getProviderSettings()).order).toEqual(["rocketapi", "hikerapi", "scrapecreators", "herascrape"]);
  });

  it("ignores fields for removed providers", async () => {
    await settingsPost(order({ rocketapi: 1, hikerapi: 2, scrapecreators: 3 }, { priority_tikhub: "5", enabled_tikhub: "on", priority_instaloader: "6" }));
    const saved = patches()[0].value as { order: string[]; enabled: Record<string, boolean> };
    expect(saved.order).toEqual(["rocketapi", "hikerapi", "scrapecreators", "herascrape"]);
    expect(Object.keys(saved.enabled).sort()).toEqual(["herascrape", "hikerapi", "rocketapi", "scrapecreators"]);
  });

  it("rejects priorities outside 1–4, duplicates and a depth above 4", async () => {
    expect(location(await settingsPost(order({ rocketapi: 1, hikerapi: 2, scrapecreators: 5 }))).searchParams.get("error")).toMatch(/1 to 4/);
    expect(location(await settingsPost(order({ rocketapi: 1, hikerapi: 1, scrapecreators: 2 }))).searchParams.get("error")).toMatch(/own priority/);
    expect(
      location(await settingsPost(order({ rocketapi: 1, hikerapi: 2, scrapecreators: 3 }, { maxProviders: "5" }))).searchParams.get("error"),
    ).toMatch(/between 1 and 4/);
    expect(patches()).toEqual([]);
  });

  it("validates against the current keys, not a stale snapshot", async () => {
    await getProviderSettings(); // snapshot says HikerAPI has a key
    gc.items[CONFIG_ITEMS.hikerapi] = []; // removed elsewhere
    const res = await settingsPost(
      form("/admin/api-management/settings", {
        priority_hikerapi: "1",
        priority_rocketapi: "2",
        priority_scrapecreators: "3",
        priority_herascrape: "4",
        maxProviders: "1",
        enabled_hikerapi: "on", // the only enabled provider, which no longer has a key
      }),
    );
    expect(location(res).searchParams.get("error")).toMatch(/at least one provider/i);
    expect(patches()).toEqual([]);
  });
});
