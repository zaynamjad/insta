import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeRedis } from "./fake-redis";

let redis: FakeRedis | null;
vi.mock("@/lib/redis", () => ({ getRedisClient: () => redis }));
vi.mock("../key-store", () => ({ getAllApiKeys: vi.fn(async () => ["rk1", "rk2"]) }));
vi.mock("../rate-limit", () => ({ checkOutboundRateLimit: () => ({ allowed: true, retryAfterSeconds: 0 }) }));
vi.mock("../key-retirement", () => ({ retireExhaustedKey: vi.fn(async () => "not_confirmed") }));

import { RocketApiStoryProvider } from "../rocketapi-provider";
import { CallBudget } from "../call-budget";
import { getMonthlyUsage } from "../usage";
import { resetKeyHealthForTests } from "../key-health";

/** RocketAPI wraps Instagram's answer: { status: "done", response: { status_code, content_type, body } }. */
const done = (body: unknown, instagramStatus = 200) =>
  new Response(
    JSON.stringify({ status: "done", response: { status_code: instagramStatus, content_type: "application/json", body } }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
const http = (code: number) => new Response("", { status: code });

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  redis = new FakeRedis();
  resetKeyHealthForTests();
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const urlOf = (i: number) => String(fetchMock.mock.calls[i][0]);
const initOf = (i: number) => fetchMock.mock.calls[i][1] as { method: string; headers: Record<string, string>; body: string };
const bodyOf = (i: number) => JSON.parse(initOf(i).body);

const profileBody = (over: Record<string, unknown> = {}) => ({
  data: {
    user: {
      id: "777",
      username: "alice",
      full_name: "Alice",
      biography: "hello",
      profile_pic_url: "https://x/a.jpg",
      profile_pic_url_hd: "https://x/a-hd.jpg",
      edge_followed_by: { count: 10 },
      edge_follow: { count: 0 },
      edge_owner_to_timeline_media: { count: 4 },
      is_private: false,
      is_verified: false,
      ...over,
    },
  },
});
const story = (over: Record<string, unknown> = {}) => ({ pk: "5", taken_at: 1_700_000_000, image_versions2: { candidates: [{ url: "https://x/s.jpg" }] }, ...over });

describe("RocketApiStoryProvider requests and mapping", () => {
  it("profile: POSTs {username} to get_web_profile_info with the Token header and maps the web-shaped user", async () => {
    fetchMock.mockResolvedValueOnce(done(profileBody()));
    const p = await new RocketApiStoryProvider().getBasicProfile("Alice");
    expect(urlOf(0)).toBe("https://v1.rocketapi.io/instagram/user/get_web_profile_info");
    expect(initOf(0).method).toBe("POST");
    expect(initOf(0).headers.authorization).toBe("Token rk1");
    expect(bodyOf(0)).toEqual({ username: "alice" });
    expect(p).toMatchObject({ username: "alice", followers: 10, following: 0, posts: 4, bio: "hello", isPublic: true, userId: "777", profileImageHd: "https://x/a-hd.jpg" });
  });

  it("an Instagram-side 404 inside the envelope is 'no such profile'", async () => {
    fetchMock.mockResolvedValueOnce(done(null, 404));
    expect(await new RocketApiStoryProvider().getBasicProfile("ghost")).toBeNull();
  });

  it("stories with a cached user id: ONE call, ids sent as numbers", async () => {
    fetchMock.mockResolvedValueOnce(done({ reels_media: [{ items: [story({ video_versions: [{ url: "https://x/v.mp4" }], video_duration: 9 }), story({ pk: "6" })] }] }));
    const stories = await new RocketApiStoryProvider().getStories("alice", { userId: "777" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(urlOf(0)).toBe("https://v1.rocketapi.io/instagram/user/get_stories");
    expect(bodyOf(0)).toEqual({ ids: [777] });
    expect(stories.map((s) => [s.type, s.duration])).toEqual([["video", 9], ["image", 5]]);
  });

  it("stories without an id resolve the profile first (2 calls); a private profile stops there", async () => {
    fetchMock.mockResolvedValueOnce(done(profileBody())).mockResolvedValueOnce(done({ reels: { "777": { items: [story()] } } }));
    expect(await new RocketApiStoryProvider().getStories("alice")).toHaveLength(1);
    expect(urlOf(0)).toContain("get_web_profile_info");
    expect(bodyOf(1)).toEqual({ ids: [777] });

    fetchMock.mockReset().mockResolvedValueOnce(done(profileBody({ is_private: true })));
    expect(await new RocketApiStoryProvider().getStories("alice")).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("stories: empty is 'no stories'; an unrecognised answer is an error, not an empty list", async () => {
    const rk = new RocketApiStoryProvider();
    fetchMock.mockResolvedValueOnce(done({ reels_media: [] }));
    expect(await rk.getStories("alice", { userId: "1" })).toEqual([]);
    fetchMock.mockResolvedValueOnce(done({ nothing: "useful" }));
    await expect(rk.getStories("alice", { userId: "1" })).rejects.toMatchObject({ retryable: true });
  });

  it("posts: get_media_by_username with a page size; reels flagged by product type", async () => {
    fetchMock.mockResolvedValueOnce(
      done({ items: [{ pk: "1", code: "AAA", taken_at: 1_700_000_000, caption: { text: "c" }, like_count: 3, comment_count: 1, product_type: "clips", video_versions: [{ url: "https://x/v.mp4" }], image_versions2: { candidates: [{ url: "https://x/t.jpg" }] } }, { pk: "2", code: "BBB", image_versions2: { candidates: [{ url: "https://x/p.jpg" }] } }] }),
    );
    const posts = await new RocketApiStoryProvider().getPosts("alice");
    expect(urlOf(0)).toBe("https://v1.rocketapi.io/instagram/user/get_media_by_username");
    expect(bodyOf(0)).toEqual({ username: "alice", count: 12 });
    expect(posts.map((p) => [p.id, p.isReel])).toEqual([["1", true], ["2", false]]);
  });

  it("posts: a 404 for a profile we know exists is a failure to list, never an empty list", async () => {
    fetchMock.mockResolvedValueOnce(done(null, 404));
    await expect(new RocketApiStoryProvider().getPosts("alice")).rejects.toMatchObject({ retryable: true });
  });

  it("highlights use the user id; one highlight's stories use its id", async () => {
    const rk = new RocketApiStoryProvider();
    fetchMock.mockResolvedValueOnce(done({ tray: [{ id: "highlight:123", title: "T", cover_media: { cropped_image_version: { url: "https://x/c.jpg" } }, media_count: 2 }] }));
    expect(await rk.getHighlights("alice", { userId: "777" })).toEqual([{ id: "123", title: "T", coverImageUrl: "https://x/c.jpg", mediaCount: 2 }]);
    expect(urlOf(0)).toBe("https://v1.rocketapi.io/instagram/user/get_highlights");
    expect(bodyOf(0)).toEqual({ id: 777 });

    fetchMock.mockResolvedValueOnce(done({ reels: { "highlight:123": { title: "T", items: [story()] } } }));
    const detail = await rk.getHighlightItems("https://www.instagram.com/stories/highlights/123/");
    expect(urlOf(1)).toBe("https://v1.rocketapi.io/instagram/highlight/get_stories");
    expect(bodyOf(1)).toEqual({ ids: [123] });
    expect(detail).toMatchObject({ title: "T", items: [{ type: "image" }] });
  });

  it("post by shortcode: maps it, 404 is null", async () => {
    const rk = new RocketApiStoryProvider();
    fetchMock.mockResolvedValueOnce(done({ items: [{ pk: "9", code: "DLD", like_count: 7, comment_count: 3, video_versions: [{ url: "https://x/v.mp4" }], product_type: "clips" }] }));
    expect(await rk.getPostByShortcode("DLD")).toMatchObject({ id: "9", shortcode: "DLD", likeCount: 7, isReel: true });
    expect(bodyOf(0)).toEqual({ shortcode: "DLD" });
    fetchMock.mockResolvedValueOnce(done(null, 404));
    expect(await rk.getPostByShortcode("GONE")).toBeNull();
  });
});

describe("RocketApiStoryProvider failures", () => {
  it("rotates to the next key on a rejected key, empty balance or rate limit", async () => {
    for (const code of [401, 402, 429]) {
      // A 401/402 now marks the first key as dead, so every case starts from a clean slate.
      redis = new FakeRedis();
      resetKeyHealthForTests();
      fetchMock.mockReset().mockResolvedValueOnce(http(code)).mockResolvedValueOnce(done({ reels_media: [] }));
      expect(await new RocketApiStoryProvider().getStories("alice", { userId: "1" })).toEqual([]);
      expect(initOf(1).headers.authorization).toBe("Token rk2");
    }
  });

  it("every key is tried before giving up on a 5xx or an error envelope; an Instagram-side refusal fails at once", async () => {
    fetchMock.mockImplementation(async () => http(503));
    await expect(new RocketApiStoryProvider().getStories("alice", { userId: "1" })).rejects.toMatchObject({ retryable: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // RocketAPI reports key problems as a 200 with an error envelope, so every key is tried before giving up.
    redis = new FakeRedis();
    resetKeyHealthForTests();
    fetchMock.mockReset().mockImplementation(async () => new Response(JSON.stringify({ status: "failed" }), { status: 200 }));
    await expect(new RocketApiStoryProvider().getStories("alice", { userId: "1" })).rejects.toMatchObject({ retryable: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fetchMock.mockReset().mockImplementation(async () => done(null, 429));
    await expect(new RocketApiStoryProvider().getStories("alice", { userId: "1" })).rejects.toMatchObject({ code: "RATE_LIMITED", retryable: true });
    fetchMock.mockReset().mockImplementation(async () => done(null, 403));
    await expect(new RocketApiStoryProvider().getStories("alice", { userId: "1" })).rejects.toMatchObject({ retryable: true });
  });

  it("timeouts are retryable and not retried with the next key", async () => {
    fetchMock.mockRejectedValue(Object.assign(new Error("aborted"), { name: "AbortError" }));
    await expect(new RocketApiStoryProvider().getBasicProfile("alice")).rejects.toMatchObject({ code: "UPSTREAM_TIMEOUT", retryable: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects invalid input before any request", async () => {
    const rk = new RocketApiStoryProvider();
    await expect(rk.getBasicProfile("not valid!!")).rejects.toMatchObject({ retryable: false });
    await expect(rk.getHighlightItems("https://example.com/x")).rejects.toMatchObject({ retryable: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("stops at the per-request call budget", async () => {
    fetchMock.mockImplementation(async () => http(429));
    await expect(new RocketApiStoryProvider(new CallBudget(1, "RocketAPI")).getStories("alice", { userId: "1" })).rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("meters calls but no spend (RocketAPI publishes no per-request price)", async () => {
    fetchMock.mockResolvedValueOnce(done(profileBody()));
    await new RocketApiStoryProvider().getBasicProfile("alice");
    const usage = (await getMonthlyUsage())?.paid.find((p) => p.provider === "rocketapi");
    expect(usage).toMatchObject({ callsTotal: 1 });
    expect(usage).not.toHaveProperty("estimatedUsd"); // spend is never estimated for RocketAPI
    expect(usage?.perEndpoint.every((e) => !("usd" in e))).toBe(true);
    expect(JSON.stringify(usage)).not.toContain("alice");
  });
});
