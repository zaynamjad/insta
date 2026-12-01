import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeRedis } from "./fake-redis";

let redis: FakeRedis | null;
vi.mock("@/lib/redis", () => ({ getRedisClient: () => redis }));

import { creditTone, fractionOf, keyRoles, percentOf, rateTone, trafficShare } from "../dashboard-math";
import { notePeak, resetKeyPeaksForTests } from "../key-peak";
import { rocketLimitOf } from "../rocketapi-balance";

describe("fractionOf", () => {
  it("is value / total, kept between 0 and 1", () => {
    expect(fractionOf(25, 100)).toBe(0.25);
    expect(fractionOf(0, 100)).toBe(0);
    expect(fractionOf(150, 100)).toBe(1);
    expect(fractionOf(-5, 100)).toBe(0);
  });
  it("is null when a bar can't be drawn: a missing value, no total, or a total that isn't positive", () => {
    expect(fractionOf(null, 100)).toBeNull();
    expect(fractionOf(5, null)).toBeNull();
    expect(fractionOf(5, 0)).toBeNull();
    expect(fractionOf(5, -1)).toBeNull();
    expect(fractionOf(Number.NaN, 10)).toBeNull();
    expect(fractionOf(5, Number.POSITIVE_INFINITY)).toBeNull();
  });
});

describe("percentOf", () => {
  it("rounds, but never shows a non-empty bar as 0% or a non-full one as 100%", () => {
    expect(percentOf(0.5)).toBe(50);
    expect(percentOf(0.004)).toBe(1);
    expect(percentOf(0.996)).toBe(99);
    expect(percentOf(0)).toBe(0);
    expect(percentOf(1)).toBe(100);
  });
});

describe("tones", () => {
  it("credits: plenty above half, low above a fifth, nearly out below", () => {
    expect(creditTone(1)).toBe("ok");
    expect(creditTone(0.51)).toBe("ok");
    expect(creditTone(0.5)).toBe("warn");
    expect(creditTone(0.21)).toBe("warn");
    expect(creditTone(0.2)).toBe("bad");
    expect(creditTone(0)).toBe("bad");
  });
  it("success rate: 95% and up is fine, 80% and up is a warning, less is bad", () => {
    expect(rateTone(1)).toBe("ok");
    expect(rateTone(0.95)).toBe("ok");
    expect(rateTone(0.94)).toBe("warn");
    expect(rateTone(0.8)).toBe("warn");
    expect(rateTone(0.79)).toBe("bad");
  });
});

describe("keyRoles — which key of a provider answers requests", () => {
  it("the first healthy key is active, the second is next, the rest stand by", () => {
    expect(keyRoles([null, null, null, null])).toEqual(["active", "next", "standby", "standby"]);
  });
  it("keys with a problem are skipped, and the roles move down to the healthy ones in list order", () => {
    expect(keyRoles([{ issue: "out_of_credits" }, null, { issue: "rejected" }, null, null])).toEqual(["skipped", "active", "skipped", "next", "standby"]);
  });
  it("a single key, no keys, and every key skipped", () => {
    expect(keyRoles([null])).toEqual(["active"]);
    expect(keyRoles([])).toEqual([]);
    expect(keyRoles([{ issue: "rejected" }, { issue: "failing" }])).toEqual(["skipped", "skipped"]);
  });
});

describe("trafficShare", () => {
  it("each provider's part of all requests", () => {
    const out = trafficShare([{ id: "a", requests: 75 }, { id: "b", requests: 25 }, { id: "c", requests: 0 }]);
    expect(out.map((e) => [e.id, e.share])).toEqual([["a", 0.75], ["b", 0.25], ["c", 0]]);
  });
  it("is all zero when nothing was recorded", () => {
    expect(trafficShare([{ requests: 0 }, { requests: 0 }]).map((e) => e.share)).toEqual([0, 0]);
    expect(trafficShare([])).toEqual([]);
  });
});

describe("rocketLimitOf — the denominator of RocketAPI's bar", () => {
  const headers = (h: Record<string, string> = {}) => new Headers(h);
  it("reads the real /usage answer {requests, limit, expires_at}", () => {
    expect(rocketLimitOf({ requests: 11, limit: 100, expires_at: 1796554402 }, headers())).toBe(100);
  });
  it("prefers the rate-limit header, and is null when nothing says", () => {
    expect(rocketLimitOf({ limit: 100 }, headers({ "x-ratelimit-requests-limit": "5000" }))).toBe(5000);
    expect(rocketLimitOf({ requests: 3 }, headers())).toBeNull();
    expect(rocketLimitOf(null, headers())).toBeNull();
  });
});

describe("notePeak — the highest amount seen on a key, so a bar has something to measure against", () => {
  beforeEach(() => {
    redis = new FakeRedis();
    resetKeyPeaksForTests();
  });

  it("a key seen for the first time is its own peak (a full bar), then drains as it is used", async () => {
    expect(await notePeak("hikerapi", "k1", 1000)).toBe(1000);
    expect(await notePeak("hikerapi", "k1", 940)).toBe(1000);
    expect(await notePeak("hikerapi", "k1", 5)).toBe(1000);
  });

  it("a top-up raises the peak", async () => {
    await notePeak("hikerapi", "k1", 10);
    expect(await notePeak("hikerapi", "k1", 500)).toBe(500);
    expect(await notePeak("hikerapi", "k1", 499)).toBe(500);
  });

  it("is remembered across processes (Redis), per provider and per key, and never stores the key itself", async () => {
    await notePeak("scrapecreators", "sc-secret", 300);
    resetKeyPeaksForTests(); // a fresh process
    expect(await notePeak("scrapecreators", "sc-secret", 120)).toBe(300);
    expect(await notePeak("scrapecreators", "other", 120)).toBe(120);
    expect(await notePeak("herascrape", "sc-secret", 120)).toBe(120);
    expect(redis!.keys().filter((k) => k.startsWith("key-peak:"))).toHaveLength(3);
    expect(redis!.keys().join(" ")).not.toContain("sc-secret");
  });

  it("writes only when a new high is reached", async () => {
    const set = vi.spyOn(redis!, "set");
    await notePeak("hikerapi", "k1", 100);
    await notePeak("hikerapi", "k1", 90);
    await notePeak("hikerapi", "k1", 80);
    expect(set).toHaveBeenCalledTimes(1);
  });

  it("works without Redis (per-process memory) and never throws when Redis fails", async () => {
    redis = null;
    expect(await notePeak("hikerapi", "m1", 50)).toBe(50);
    expect(await notePeak("hikerapi", "m1", 20)).toBe(50);

    redis = new FakeRedis();
    vi.spyOn(redis, "get").mockRejectedValue(new Error("down"));
    expect(await notePeak("hikerapi", "m2", 7)).toBe(7);
  });

  it("ignores amounts that aren't numbers", async () => {
    expect(await notePeak("hikerapi", "k9", Number.NaN)).toBe(0);
    expect(await notePeak("hikerapi", "k9", -3)).toBe(0);
  });
});
