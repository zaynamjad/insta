import { describe, expect, it } from "vitest";
import {
  DEFAULT_PROVIDER_SETTINGS,
  parseProviderSettings,
  planProviders,
  PROVIDER_IDS,
  ROUTE_PROVIDER_IDS,
  validateProviderSettings,
  type ApiProviderSettings,
  type RouteProviderId,
} from "../provider-settings";

const cfg = (...ids: RouteProviderId[]) =>
  Object.fromEntries(ROUTE_PROVIDER_IDS.map((id) => [id, ids.includes(id)])) as Record<RouteProviderId, boolean>;
const all = () => true;
const settings = (over: Partial<ApiProviderSettings> = {}): ApiProviderSettings => ({
  ...DEFAULT_PROVIDER_SETTINGS,
  order: ["hikerapi", "scrapecreators", "rocketapi"],
  maxProviders: 2,
  enabled: { ...DEFAULT_PROVIDER_SETTINGS.enabled },
  ...over,
});

describe("the provider set", () => {
  it("is exactly HikerAPI, Scrape Creators and RocketAPI", () => {
    expect([...PROVIDER_IDS].sort()).toEqual(["hikerapi", "rocketapi", "scrapecreators"]);
    expect([...ROUTE_PROVIDER_IDS].sort()).toEqual(["hikerapi", "rocketapi", "scrapecreators"]);
  });
});

describe("parseProviderSettings", () => {
  it("defaults to Scrape Creators → HikerAPI → RocketAPI, all three tried", () => {
    const d = parseProviderSettings(undefined);
    expect(d).toEqual(DEFAULT_PROVIDER_SETTINGS);
    expect(d.order).toEqual(["scrapecreators", "hikerapi", "rocketapi"]);
    expect(d.maxProviders).toBe(3);
    expect(d.enabled).toEqual({ hikerapi: true, scrapecreators: true, rocketapi: true });
    expect(parseProviderSettings({ order: "x", enabled: "y" })).toEqual(DEFAULT_PROVIDER_SETTINGS);
  });

  it("keeps a valid stored order, max providers and switches", () => {
    const s = parseProviderSettings({
      order: ["rocketapi", "hikerapi", "scrapecreators"],
      maxProviders: 2,
      enabled: { hikerapi: false },
    });
    expect(s.order).toEqual(["rocketapi", "hikerapi", "scrapecreators"]);
    expect(s.maxProviders).toBe(2);
    expect(s.enabled.hikerapi).toBe(false);
    expect(s.enabled.rocketapi).toBe(true);
  });

  it("repairs a damaged order: drops unknown and duplicate ids, appends missing ones", () => {
    const s = parseProviderSettings({ order: ["rocketapi", "bogus", "rocketapi", "hikerapi"] });
    expect(s.order).toEqual(["rocketapi", "hikerapi", "scrapecreators"]);
  });

  it("clamps max providers to the number of providers", () => {
    expect(parseProviderSettings({ maxProviders: 99 }).maxProviders).toBe(3);
    expect(parseProviderSettings({ maxProviders: 0 }).maxProviders).toBe(1);
  });

  describe("settings saved while TikHub and Instaloader still existed", () => {
    const stored = {
      order: ["instaloader", "tikhub", "rocketapi", "hikerapi", "scrapecreators"],
      maxProviders: 5,
      enabled: { instaloader: true, tikhub: true, rocketapi: false, hikerapi: true, scrapecreators: true },
    };

    it("drops the removed providers and keeps the relative order of the rest", () => {
      const s = parseProviderSettings(stored);
      expect(s.order).toEqual(["rocketapi", "hikerapi", "scrapecreators"]);
      expect(Object.keys(s.enabled).sort()).toEqual(["hikerapi", "rocketapi", "scrapecreators"]);
    });

    it("keeps the remaining providers' switches and caps the depth at three", () => {
      const s = parseProviderSettings(stored);
      expect(s.enabled).toEqual({ rocketapi: false, hikerapi: true, scrapecreators: true });
      expect(s.maxProviders).toBe(3);
    });

    it("a depth that counted a removed provider still covers every remaining one", () => {
      // e.g. "Instaloader + 2 backups" (3) with Instaloader first: the three real providers are all still tried.
      const s = parseProviderSettings({ ...stored, maxProviders: 3, enabled: {} });
      expect(planProviders(s, cfg(...ROUTE_PROVIDER_IDS), all)).toEqual(["rocketapi", "hikerapi", "scrapecreators"]);
    });

    it("never plans a removed provider, even if stored as configured and enabled", () => {
      const s = parseProviderSettings(stored);
      const plan = planProviders(s, cfg(...ROUTE_PROVIDER_IDS), all);
      expect(plan).not.toContain("tikhub");
      expect(plan).not.toContain("instaloader");
    });
  });

  describe("settings saved before the ranked chain existed", () => {
    it("Scrape Creators primary, failover on → Scrape Creators, HikerAPI, two tried", () => {
      const s = parseProviderSettings({ primary: "scrapecreators", fallbackEnabled: true, enabled: { hikerapi: true, scrapecreators: true } });
      expect(s.order).toEqual(["scrapecreators", "hikerapi", "rocketapi"]);
      expect(s.maxProviders).toBe(2);
    });
    it("HikerAPI primary, failover off → HikerAPI first, only one tried", () => {
      const s = parseProviderSettings({ primary: "hikerapi", fallbackEnabled: false });
      expect(s.order).toEqual(["hikerapi", "scrapecreators", "rocketapi"]);
      expect(s.maxProviders).toBe(1);
    });
    it("RocketAPI starts enabled but only joins once it has a key", () => {
      const s = parseProviderSettings({ primary: "hikerapi", fallbackEnabled: true });
      expect(s.enabled.rocketapi).toBe(true);
      expect(planProviders(s, cfg("hikerapi", "scrapecreators"), all)).toEqual(["hikerapi", "scrapecreators"]);
    });
  });
});

describe("planProviders", () => {
  it("walks the order: first usable is Primary, next is Secondary", () => {
    expect(planProviders(settings(), cfg("hikerapi", "scrapecreators"), all)).toEqual(["hikerapi", "scrapecreators"]);
    expect(planProviders(settings({ order: ["scrapecreators", "hikerapi", "rocketapi"] }), cfg("hikerapi", "scrapecreators"), all)).toEqual([
      "scrapecreators",
      "hikerapi",
    ]);
  });

  it("tries up to maxProviders in rank order (1st, 2nd, 3rd)", () => {
    const s = settings({ order: ["rocketapi", "hikerapi", "scrapecreators"], maxProviders: 2 });
    const everyone = cfg("hikerapi", "scrapecreators", "rocketapi");
    expect(planProviders(s, everyone, all)).toEqual(["rocketapi", "hikerapi"]);
    expect(planProviders({ ...s, maxProviders: 3 }, everyone, all)).toEqual(["rocketapi", "hikerapi", "scrapecreators"]);
  });

  it("maxProviders 1 means no failover", () => {
    expect(planProviders(settings({ maxProviders: 1 }), cfg("hikerapi", "scrapecreators"), all)).toEqual(["hikerapi"]);
  });

  it("skips disabled providers and providers without credentials, without leaving gaps", () => {
    const s = settings({
      order: ["hikerapi", "rocketapi", "scrapecreators"],
      maxProviders: 2,
      enabled: { ...DEFAULT_PROVIDER_SETTINGS.enabled, rocketapi: false },
    });
    expect(planProviders(s, cfg("hikerapi", "rocketapi", "scrapecreators"), all)).toEqual(["hikerapi", "scrapecreators"]);
    expect(planProviders({ ...s, enabled: { ...DEFAULT_PROVIDER_SETTINGS.enabled } }, cfg("rocketapi", "scrapecreators"), all)).toEqual([
      "rocketapi",
      "scrapecreators",
    ]);
  });

  it("skips a provider that doesn't support the operation, so the next in rank takes over", () => {
    const s = settings({ order: ["scrapecreators", "hikerapi", "rocketapi"], maxProviders: 2 });
    const noSc = (id: RouteProviderId) => id !== "scrapecreators";
    expect(planProviders(s, cfg("hikerapi", "scrapecreators", "rocketapi"), noSc)).toEqual(["hikerapi", "rocketapi"]);
    expect(planProviders({ ...s, maxProviders: 1 }, cfg("hikerapi", "scrapecreators"), noSc)).toEqual(["hikerapi"]);
  });

  it("is empty when nothing usable supports the operation", () => {
    expect(planProviders(settings(), cfg("scrapecreators"), (id) => id !== "scrapecreators")).toEqual([]);
  });

  it("never lists a provider twice", () => {
    const plan = planProviders(settings({ maxProviders: 3 }), cfg(...ROUTE_PROVIDER_IDS), all);
    expect(new Set(plan).size).toBe(plan.length);
  });
});

describe("validateProviderSettings", () => {
  it("accepts any order when a keyed provider is enabled", () => {
    expect(validateProviderSettings(settings(), cfg("hikerapi"))).toBeNull();
    expect(validateProviderSettings(settings({ order: ["rocketapi", "scrapecreators", "hikerapi"] }), cfg("rocketapi"))).toBeNull();
  });
  it("rejects a setup where no enabled provider has a key", () => {
    expect(validateProviderSettings(settings(), cfg())).toMatch(/at least one provider/i);
    expect(
      validateProviderSettings(settings({ enabled: { ...DEFAULT_PROVIDER_SETTINGS.enabled, hikerapi: false } }), cfg("hikerapi")),
    ).toMatch(/at least one provider/i);
  });
});
