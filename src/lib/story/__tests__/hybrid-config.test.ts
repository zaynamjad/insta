import { describe, expect, it } from "vitest";
import { getHybridConfig } from "../hybrid-config";
import { boundTtlByMedia, mediaUrlExpiry } from "../lookup-support";

// Moved here unchanged from the removed Instaloader test file: they cover shared configuration and caching code.

describe("environment configuration", () => {
  it("ignores nonsense numbers and keeps the documented defaults", () => {
    const cfg = getHybridConfig({ CACHE_TTL_PROFILE_S: "abc", CACHE_TTL_STORIES_S: "-5" });
    expect(cfg.ttl).toEqual({ profileS: 21600, shortS: 600, postsS: 1800, storiesS: 120, highlightsS: 21600, mediaS: 3600, negativeS: 30 });
  });

  it("honours configured TTLs and limits", () => {
    const cfg = getHybridConfig({ CACHE_TTL_STORIES_S: "45", HIKERAPI_MAX_CALLS_PER_REQUEST: "2", HIKERAPI_MONTHLY_UNIT_LIMIT: "1000", BREAKER_OPEN_S: "60" });
    expect(cfg.ttl.storiesS).toBe(45);
    expect(cfg.hiker).toEqual({ maxCallsPerRequest: 2, monthlyUnitLimit: 1000 });
    expect(cfg.breaker.openForS).toBe(60);
  });

  it("no longer carries any Instaloader settings", () => {
    expect("instaloader" in getHybridConfig({ INSTALOADER_ENABLED: "true", INSTALOADER_SECRET: "s" })).toBe(false);
  });
});

describe("media URL expiry", () => {
  const url = (oe: number) => `https://scontent.cdninstagram.com/v/x.jpg?oe=${oe.toString(16).toUpperCase()}&sig=1`;
  const now = Date.UTC(2026, 0, 1);

  it("reads Instagram's oe= expiry", () => {
    expect(mediaUrlExpiry(url(1_800_000_000))).toBe(1_800_000_000);
    expect(mediaUrlExpiry("https://x/a.jpg")).toBeNull();
    expect(mediaUrlExpiry("not a url")).toBeNull();
  });

  it("never caches longer than the media stays valid (minus a safety margin)", () => {
    const expiresIn = (s: number) => url(now / 1000 + s);
    expect(boundTtlByMedia(21600, [expiresIn(3600)], now)).toBe(3600 - 300);
    expect(boundTtlByMedia(120, [expiresIn(3600)], now)).toBe(120);
    expect(boundTtlByMedia(21600, [expiresIn(3600), expiresIn(900)], now)).toBe(900 - 300);
  });

  it("does not cache media that is about to expire or already has", () => {
    expect(boundTtlByMedia(120, [url(now / 1000 + 200)], now)).toBe(0);
    expect(boundTtlByMedia(120, [url(now / 1000 - 10)], now)).toBe(0);
  });

  it("leaves TTLs alone when there is no expiry information", () => {
    expect(boundTtlByMedia(21600, ["https://x/a.jpg", null, undefined], now)).toBe(21600);
  });
});
