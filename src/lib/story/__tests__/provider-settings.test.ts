import { describe, expect, it } from "vitest";
import {
  DEFAULT_PROVIDER_SETTINGS,
  parseProviderSettings,
  planProviders,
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
  order: ["hikerapi", "scrapecreators", "tikhub", "rocketapi", "instaloader"],
  maxProviders: 2,
  enabled: { ...DEFAULT_PROVIDER_SETTINGS.enabled },
  ...over,
});

describe("parseProviderSettings", () => {
  it("defaults to Scrape Creators → HikerAPI → TikHub → RocketAPI, Instaloader first when it is on", () => {
    const d = parseProviderSettings(undefined);
    expect(d).toEqual(DEFAULT_PROVIDER_SETTINGS);
    expect(d.order).toEqual(["instaloader", "scrapecreators", "hikerapi", "tikhub", "rocketapi"]);
    expect(parseProviderSettings({ order: "x", enabled: "y" })).toEqual(DEFAULT_PROVIDER_SETTINGS);
  });

  it("keeps a valid stored order, max providers and switches", () => {
    const s = parseProviderSettings({
      order: ["tikhub", "hikerapi", "scrapecreators", "rocketapi", "instaloader"],
      maxProviders: 4,
      enabled: { hikerapi: false },
    });
    expect(s.order).toEqual(["tikhub", "hikerapi", "scrapecreators", "rocketapi", "instaloader"]);
    expect(s.maxProviders).toBe(4);
    expect(s.enabled.hikerapi).toBe(false);
    expect(s.enabled.tikhub).toBe(true);
  });

  it("repairs a damaged order: drops unknown and duplicate ids, appends missing ones", () => {
    const s = parseProviderSettings({ order: ["rocketapi", "bogus", "rocketapi", "hikerapi"] });
    expect(s.order).toEqual(["rocketapi", "hikerapi", "instaloader", "scrapecreators", "tikhub"]);
  });

  it("clamps max providers to the number of providers", () => {
    expect(parseProviderSettings({ maxProviders: 99 }).maxProviders).toBe(ROUTE_PROVIDER_IDS.length);
    expect(parseProviderSettings({ maxProviders: 0 }).maxProviders).toBe(1);
  });

  describe("settings saved before the ranked chain existed", () => {
    it("Scrape Creators primary, failover on → Scrape Creators, HikerAPI, two tried", () => {
      const s = parseProviderSettings({ primary: "scrapecreators", fallbackEnabled: true, enabled: { hikerapi: true, scrapecreators: true } });
      expect(s.order.slice(0, 3)).toEqual(["instaloader", "scrapecreators", "hikerapi"]);
      expect(s.maxProviders).toBe(2);
    });
    it("HikerAPI primary, failover off → HikerAPI first, only one tried", () => {
      const s = parseProviderSettings({ primary: "hikerapi", fallbackEnabled: false });
      expect(s.order.slice(0, 3)).toEqual(["instaloader", "hikerapi", "scrapecreators"]);
      expect(s.maxProviders).toBe(1);
    });
    it("the two newer providers start enabled but only join once they have a key", () => {
      const s = parseProviderSettings({ primary: "hikerapi", fallbackEnabled: true });
      expect(s.enabled.tikhub).toBe(true);
      expect(planProviders(s, cfg("hikerapi", "scrapecreators"), all)).toEqual(["hikerapi", "scrapecreators"]);
    });
  });
});

describe("planProviders", () => {
  it("walks the order: first usable is Primary, next is Secondary", () => {
    expect(planProviders(settings(), cfg("hikerapi", "scrapecreators"), all)).toEqual(["hikerapi", "scrapecreators"]);
    expect(planProviders(settings({ order: ["scrapecreators", "hikerapi", "tikhub", "rocketapi", "instaloader"] }), cfg("hikerapi", "scrapecreators"), all)).toEqual([
      "scrapecreators",
      "hikerapi",
    ]);
  });

  it("tries up to maxProviders in rank order (1st, 2nd, 3rd, 4th)", () => {
    const s = settings({ order: ["tikhub", "rocketapi", "hikerapi", "scrapecreators", "instaloader"], maxProviders: 3 });
    const everyone = cfg("hikerapi", "scrapecreators", "tikhub", "rocketapi");
    expect(planProviders(s, everyone, all)).toEqual(["tikhub", "rocketapi", "hikerapi"]);
    expect(planProviders({ ...s, maxProviders: 4 }, everyone, all)).toEqual(["tikhub", "rocketapi", "hikerapi", "scrapecreators"]);
  });

  it("maxProviders 1 means no failover", () => {
    expect(planProviders(settings({ maxProviders: 1 }), cfg("hikerapi", "scrapecreators"), all)).toEqual(["hikerapi"]);
  });

  it("skips disabled providers and providers without credentials, without leaving gaps", () => {
    const s = settings({ order: ["hikerapi", "tikhub", "rocketapi", "scrapecreators", "instaloader"], maxProviders: 3, enabled: { ...DEFAULT_PROVIDER_SETTINGS.enabled, tikhub: false } });
    expect(planProviders(s, cfg("hikerapi", "rocketapi", "scrapecreators"), all)).toEqual(["hikerapi", "rocketapi", "scrapecreators"]);
    expect(planProviders(s, cfg("hikerapi", "tikhub", "scrapecreators"), all)).toEqual(["hikerapi", "scrapecreators"]);
  });

  it("skips a provider that doesn't support the operation, so the next in rank takes over", () => {
    const s = settings({ order: ["scrapecreators", "hikerapi", "tikhub", "rocketapi", "instaloader"], maxProviders: 2 });
    const noSc = (id: RouteProviderId) => id !== "scrapecreators";
    expect(planProviders(s, cfg("hikerapi", "scrapecreators", "tikhub"), noSc)).toEqual(["hikerapi", "tikhub"]);
    expect(planProviders({ ...s, maxProviders: 1 }, cfg("hikerapi", "scrapecreators"), noSc)).toEqual(["hikerapi"]);
  });

  it("is empty when nothing usable supports the operation", () => {
    expect(planProviders(settings(), cfg("scrapecreators"), (id) => id !== "scrapecreators")).toEqual([]);
  });

  it("never lists a provider twice", () => {
    const plan = planProviders(settings({ maxProviders: 5 }), cfg(...ROUTE_PROVIDER_IDS), all);
    expect(new Set(plan).size).toBe(plan.length);
  });
});

describe("validateProviderSettings", () => {
  it("accepts any order when a keyed provider is enabled", () => {
    expect(validateProviderSettings(settings(), cfg("hikerapi"))).toBeNull();
    expect(validateProviderSettings(settings({ order: ["rocketapi", "tikhub", "scrapecreators", "hikerapi", "instaloader"] }), cfg("tikhub"))).toBeNull();
  });
  it("rejects a setup where no enabled provider has a key (Stories could never be served)", () => {
    expect(validateProviderSettings(settings(), cfg())).toMatch(/at least one provider/i);
    expect(validateProviderSettings(settings(), cfg("instaloader"))).toMatch(/at least one provider/i);
    expect(
      validateProviderSettings(settings({ enabled: { ...DEFAULT_PROVIDER_SETTINGS.enabled, hikerapi: false } }), cfg("hikerapi")),
    ).toMatch(/at least one provider/i);
  });
});
