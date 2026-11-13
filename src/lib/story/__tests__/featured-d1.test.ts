import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** A stand-in for the D1 binding: answers the two queries the app makes from plain arrays. */
const d1 = vi.hoisted(() => ({
  available: true,
  fail: false,
  profiles: [] as Record<string, unknown>[],
  logo: null as Record<string, unknown> | null,
  queries: [] as { sql: string; bound: unknown[] }[],
}));

vi.mock("@/lib/cloudflare", () => ({
  getDb: () =>
    d1.available
      ? {
          prepare(sql: string) {
            const record = { sql, bound: [] as unknown[] };
            d1.queries.push(record);
            const statement = {
              bind(...values: unknown[]) {
                record.bound = values;
                return statement;
              },
              async all() {
                if (d1.fail) throw new Error("D1 unreachable");
                return { results: d1.profiles };
              },
              async first() {
                if (d1.fail) throw new Error("D1 unreachable");
                return d1.logo;
              },
            };
            return statement;
          },
        }
      : null,
}));

import { FEATURED_META, featuredLogoPath, getFeaturedProfiles } from "../featured-profiles";
import { getFeaturedLogo } from "../featured-profiles-store";
import { GET as logoRoute } from "@/app/api/featured-logo/[username]/route";

const row = (over: Record<string, unknown> = {}) => ({
  username: "natgeo",
  display_name: "National Geographic",
  category: "Magazine and media brand",
  country: "United States",
  fallback_followers: "270M",
  full_name: null,
  followers: null,
  is_verified: 0,
  profile_category: null,
  updated_at: null,
  has_logo: 0,
  ...over,
});

beforeEach(() => {
  d1.available = true;
  d1.fail = false;
  d1.profiles = [];
  d1.logo = null;
  d1.queries = [];
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("getFeaturedProfiles (from D1)", () => {
  it("an account with real data stored comes back with a profile and its logo served from /api/featured-logo/", async () => {
    d1.profiles = [row({ full_name: "National Geographic", followers: 268165990, is_verified: 1, profile_category: "Media", has_logo: 1, updated_at: "2026-11-13T00:00:00Z" })];
    const [nat] = await getFeaturedProfiles();
    expect(nat.meta).toEqual({ username: "natgeo", displayName: "National Geographic", category: "Magazine and media brand", country: "United States", fallbackFollowers: "270M" });
    expect(nat.profile).toMatchObject({
      username: "natgeo",
      fullName: "National Geographic",
      followers: 268165990,
      isVerified: true,
      category: "Media",
      profileImage: "/api/featured-logo/natgeo/",
      profileImageHd: "/api/featured-logo/natgeo/",
    });
  });

  it("an account with nothing real stored yet has no profile: the carousel shows its name, rounded count and initials", async () => {
    d1.profiles = [row()];
    const [nat] = await getFeaturedProfiles();
    expect(nat.profile).toBeNull();
    expect(nat.meta.fallbackFollowers).toBe("270M");
  });

  it("a logo without a name or count still gives a profile (the picture is shown, the rest falls back)", async () => {
    d1.profiles = [row({ has_logo: 1 })];
    const [nat] = await getFeaturedProfiles();
    expect(nat.profile).toMatchObject({ profileImage: "/api/featured-logo/natgeo/", fullName: null, followers: null, category: "Magazine and media brand" });
  });

  it("keeps D1's order, and one account's data never leaks into another", async () => {
    d1.profiles = [row({ username: "nasa", display_name: "NASA", full_name: "NASA", followers: 100, has_logo: 1 }), row({ username: "nike", display_name: "Nike" })];
    const out = await getFeaturedProfiles();
    expect(out.map((p) => p.meta.username)).toEqual(["nasa", "nike"]);
    expect(out[0].profile?.followers).toBe(100);
    expect(out[1].profile).toBeNull();
  });

  it("only reads profile rows — never image bytes — to build the list", async () => {
    d1.profiles = [row()];
    await getFeaturedProfiles();
    expect(d1.queries).toHaveLength(1);
    expect(d1.queries[0].sql).not.toMatch(/\bl\.data\b|SELECT\s+\*/i);
    expect(d1.queries[0].sql).toMatch(/WHERE p\.active = 1/);
    expect(d1.queries[0].sql).toMatch(/ORDER BY p\.position/);
  });

  it("falls back to the built-in list (initials, rounded counts) when D1 isn't there, is empty, or fails", async () => {
    d1.available = false;
    const none = await getFeaturedProfiles();
    expect(none).toHaveLength(FEATURED_META.length);
    expect(none.every((p) => p.profile === null)).toBe(true);
    expect(none[0].meta.username).toBe(FEATURED_META[0].username);

    d1.available = true;
    d1.profiles = [];
    expect(await getFeaturedProfiles()).toHaveLength(FEATURED_META.length);

    d1.fail = true;
    expect(await getFeaturedProfiles()).toHaveLength(FEATURED_META.length);
    expect(console.error).toHaveBeenCalled();
  });

  it("featuredLogoPath is the trailing-slash route the site uses", () => {
    expect(featuredLogoPath("louisvuitton")).toBe("/api/featured-logo/louisvuitton/");
  });
});

describe("getFeaturedLogo", () => {
  it("reads one logo by username with a bound parameter", async () => {
    d1.logo = { content_type: "image/jpeg", data: [255, 216, 255, 224] };
    const logo = await getFeaturedLogo("natgeo");
    expect(logo).toEqual({ contentType: "image/jpeg", data: new Uint8Array([255, 216, 255, 224]) });
    expect(d1.queries[0].bound).toEqual(["natgeo"]);
    expect(d1.queries[0].sql).toMatch(/WHERE username = \?/);
  });

  it("understands every shape D1 may return a BLOB in: a number array, an ArrayBuffer, a typed array", async () => {
    const expected = new Uint8Array([1, 2, 3]);
    for (const data of [[1, 2, 3], new Uint8Array([1, 2, 3]).buffer, new Uint8Array([1, 2, 3])]) {
      d1.logo = { content_type: "image/png", data };
      expect((await getFeaturedLogo("a"))?.data).toEqual(expected);
    }
    // A view into a larger buffer only yields its own bytes.
    const big = new Uint8Array([9, 1, 2, 3, 9]);
    d1.logo = { content_type: "image/png", data: big.subarray(1, 4) };
    expect((await getFeaturedLogo("a"))?.data).toEqual(expected);
  });

  it("is null when there is no logo, no bytes, bytes in a shape it can't read, no D1, or the read fails", async () => {
    expect(await getFeaturedLogo("natgeo")).toBeNull();
    d1.logo = { content_type: "image/png", data: [] };
    expect(await getFeaturedLogo("natgeo")).toBeNull();
    d1.logo = { content_type: "image/png", data: "not bytes" };
    expect(await getFeaturedLogo("natgeo")).toBeNull();
    d1.logo = { content_type: "image/png", data: [1] };
    d1.fail = true;
    expect(await getFeaturedLogo("natgeo")).toBeNull();
    d1.fail = false;
    d1.available = false;
    expect(await getFeaturedLogo("natgeo")).toBeNull();
  });
});

describe("GET /api/featured-logo/<username>/", () => {
  const call = (username: string) => logoRoute(new Request(`https://example.test/api/featured-logo/${username}/`), { params: Promise.resolve({ username }) });

  it("sends the stored image with its type, length, and a day-long browser cache", async () => {
    d1.logo = { content_type: "image/jpeg", data: [255, 216, 255, 224, 0] };
    const res = await call("natgeo");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    expect(res.headers.get("content-length")).toBe("5");
    expect(res.headers.get("cache-control")).toMatch(/public, max-age=86400/);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([255, 216, 255, 224, 0]);
  });

  it("404s a username that can't exist, without asking D1", async () => {
    for (const bad of ["..", "NatGeo", "a b", "x".repeat(31), "a/b", ""]) {
      expect((await call(bad)).status).toBe(404);
    }
    expect(d1.queries).toEqual([]);
  });

  it("404s an account with no logo, and never serves something that isn't an image", async () => {
    expect((await call("nike")).status).toBe(404);
    d1.logo = { content_type: "text/html", data: [60, 104, 62] };
    expect((await call("nike")).status).toBe(404);
    d1.logo = { content_type: "image/svg+xml", data: [60, 115, 118, 103] };
    expect((await call("nike")).status).toBe(404); // SVG can carry script, so it is not served from here
  });
});

describe("migrations/0001_featured_profiles.sql", () => {
  const sql = readFileSync(path.resolve(__dirname, "../../../../migrations/0001_featured_profiles.sql"), "utf8");
  const seeded = [...sql.matchAll(/^\s+\('((?:[^']|'')+)', '((?:[^']|'')+)', '((?:[^']|'')+)', '((?:[^']|'')+)', '((?:[^']|'')+)', (\d+)\)/gm)].map((m) => ({
    username: m[1].replace(/''/g, "'"),
    displayName: m[2].replace(/''/g, "'"),
    category: m[3].replace(/''/g, "'"),
    country: m[4].replace(/''/g, "'"),
    fallbackFollowers: m[5].replace(/''/g, "'"),
    position: Number(m[6]),
  }));

  it("seeds exactly the built-in list, in the same order, so D1 and the fallback agree", () => {
    expect(seeded.map((s) => ({ username: s.username, displayName: s.displayName, category: s.category, country: s.country, fallbackFollowers: s.fallbackFollowers }))).toEqual(FEATURED_META);
    expect(seeded.map((s) => s.position)).toEqual(FEATURED_META.map((_, i) => i + 1));
  });

  it("creates both tables, the logo table keyed by username with a BLOB, and never overwrites existing rows", () => {
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS featured_profiles/);
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS featured_logos/);
    expect(sql).toMatch(/data\s+BLOB NOT NULL/);
    expect(sql).toMatch(/INSERT OR IGNORE INTO featured_profiles/);
    expect(sql).not.toMatch(/DROP\s+TABLE/i);
  });
});
