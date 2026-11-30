import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const cf = vi.hoisted(() => ({
  limiter: null as null | { limit: (o: { key: string }) => Promise<{ success: boolean }> },
}));
vi.mock("@/lib/cloudflare", () => ({ getSearchLimiter: () => cf.limiter }));
const lookup = vi.hoisted(() => vi.fn(async () => ({ status: "not_found" })));
vi.mock("../lookup", () => ({ lookupStory: lookup }));

import { checkVisitorLimit } from "../visitor-limit";
import { lookupProfileForPage } from "../profile-page-lookup";
import robots from "@/app/robots";

let visitor = 0;
const freshIp = () => `203.0.113.${++visitor}`;
const headers = (ip: string) => new Headers({ "cf-connecting-ip": ip });

beforeEach(() => {
  cf.limiter = null;
  lookup.mockClear();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("checkVisitorLimit", () => {
  it("asks Cloudflare's limiter with a per-visitor key, and refuses with a 60 s wait when it says no", async () => {
    const limit = vi.fn(async () => ({ success: true }));
    cf.limiter = { limit };
    const ip = freshIp();
    expect(await checkVisitorLimit(ip)).toEqual({ allowed: true, retryAfterSeconds: 0 });
    expect(limit).toHaveBeenCalledWith({ key: `search:${ip}` });
    limit.mockResolvedValueOnce({ success: false });
    expect(await checkVisitorLimit(ip)).toEqual({ allowed: false, retryAfterSeconds: 60 });
  });

  it("still applies the in-memory limit of 12 a minute, without asking Cloudflare once it is exceeded", async () => {
    const limit = vi.fn(async () => ({ success: true }));
    cf.limiter = { limit };
    const ip = freshIp();
    for (let i = 0; i < 12; i++) expect((await checkVisitorLimit(ip)).allowed).toBe(true);
    expect((await checkVisitorLimit(ip)).allowed).toBe(false);
    expect(limit).toHaveBeenCalledTimes(12);
  });

  it("works without the binding (local development), and lets the visitor through if the binding fails", async () => {
    expect((await checkVisitorLimit(freshIp())).allowed).toBe(true);
    cf.limiter = { limit: async () => Promise.reject(new Error("binding down")) };
    expect((await checkVisitorLimit(freshIp())).allowed).toBe(true);
    expect(console.error).toHaveBeenCalled();
  });
});

describe("the profile page's lookup", () => {
  it("looks the profile up for a visitor within the limit", async () => {
    expect(await lookupProfileForPage("nasa", headers(freshIp()))).toEqual({ status: "not_found" });
    expect(lookup).toHaveBeenCalledWith("nasa");
  });

  it("calls no provider once the visitor is over the limit — either limit", async () => {
    cf.limiter = { limit: async () => ({ success: false }) };
    expect(await lookupProfileForPage("nasa", headers(freshIp()))).toMatchObject({ status: "error", code: "RATE_LIMITED" });
    cf.limiter = null;
    const ip = freshIp();
    for (let i = 0; i < 12; i++) await lookupProfileForPage(`user${i}`, headers(ip));
    lookup.mockClear();
    expect(await lookupProfileForPage("another", headers(ip))).toMatchObject({ code: "RATE_LIMITED" });
    expect(lookup).not.toHaveBeenCalled();
  });
});

describe("configuration", () => {
  it("wrangler.jsonc declares the binding the code reads", () => {
    const wrangler = readFileSync(path.resolve(__dirname, "../../../../wrangler.jsonc"), "utf8");
    expect(wrangler).toMatch(/"ratelimits"[\s\S]*"name": "SEARCH_LIMITER"[\s\S]*"limit": 20, "period": 60/);
  });

  it("robots.txt keeps crawlers off the profile pages, in every language", () => {
    const rules = robots().rules as { disallow: string[] }[];
    expect(rules[0].disallow).toEqual(["/api/", "/admin/", "/profile/", "/*/profile/"]);
  });
});
