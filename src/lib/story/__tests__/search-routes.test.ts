import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

/**
 * The three search routes have no captcha: what still stands between the public and the paid lookups is the
 * cross-site check and the per-visitor rate limit. These pin that down.
 */
const lookups = vi.hoisted(() => ({
  story: vi.fn(async () => ({ status: "not_found" })),
  post: vi.fn(async () => ({ status: "not_found" })),
  highlight: vi.fn(async () => ({ status: "not_found" })),
}));
vi.mock("@/lib/story/lookup", () => ({ lookupStory: lookups.story }));
vi.mock("@/lib/story/post-lookup", () => ({ lookupPostByShortcode: lookups.post }));
vi.mock("@/lib/story/highlight-lookup", () => ({ lookupHighlightItems: lookups.highlight }));

import { POST as storyRoute } from "@/app/api/story-viewer/route";
import { POST as postRoute } from "@/app/api/post-viewer/route";
import { POST as highlightRoute } from "@/app/api/highlight-viewer/route";
import { getClientIp } from "../request-guards";

const request = (body: unknown, headers: Record<string, string> = {}) =>
  new NextRequest("https://instaviewstories.com/api/x/", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json", ...headers },
  });

const routes = [
  { name: "story-viewer", run: storyRoute, lookup: lookups.story, body: { username: "nasa" } },
  { name: "post-viewer", run: postRoute, lookup: lookups.post, body: { url: "https://www.instagram.com/p/DfdAEEIA6oP/" } },
  { name: "highlight-viewer", run: highlightRoute, lookup: lookups.highlight, body: { url: "https://www.instagram.com/stories/highlights/18023864549864045/" } },
] as const;

beforeEach(() => {
  for (const r of routes) r.lookup.mockClear();
});

let visitor = 0;
const freshIp = () => `198.51.100.${++visitor}`;

describe.each(routes)("/api/$name", ({ run, lookup, body }) => {
  it("answers a search from our own site with no verification token", async () => {
    const res = await run(request(body, { "cf-connecting-ip": freshIp(), origin: "https://instaviewstories.com" }));
    expect(res.status).toBe(200);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it("still refuses another website calling it, without doing a lookup", async () => {
    const res = await run(request(body, { "cf-connecting-ip": freshIp(), origin: "https://evil.example" }));
    expect(res.status).toBe(403);
    expect(lookup).not.toHaveBeenCalled();
  });

  it("still limits one visitor to 12 searches a minute, however the forwarded-for header is varied", async () => {
    const ip = freshIp();
    const statuses: number[] = [];
    for (let i = 0; i < 14; i++) {
      statuses.push((await run(request(body, { "cf-connecting-ip": ip, "x-forwarded-for": `10.0.0.${i}, ${ip}` }))).status);
    }
    expect(statuses).toEqual([...Array(12).fill(200), 429, 429]);
    expect(lookup).toHaveBeenCalledTimes(12);
  });
});

describe("getClientIp", () => {
  const ip = (headers: Record<string, string>) => getClientIp(request({}, headers));
  it("prefers Cloudflare's own header over anything the client can set", () => {
    expect(ip({ "cf-connecting-ip": "203.0.113.9", "x-forwarded-for": "1.2.3.4", "x-real-ip": "5.6.7.8" })).toBe("203.0.113.9");
  });
  it("falls back to the proxy headers where there is no Cloudflare (local development)", () => {
    expect(ip({ "x-forwarded-for": "1.2.3.4, 9.9.9.9" })).toBe("1.2.3.4");
    expect(ip({ "x-real-ip": "5.6.7.8" })).toBe("5.6.7.8");
    expect(ip({})).toBe("unknown");
  });
});
