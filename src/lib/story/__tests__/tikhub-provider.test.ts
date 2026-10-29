import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeRedis } from "./fake-redis";

let redis: FakeRedis | null;
vi.mock("@/lib/redis", () => ({ getRedisClient: () => redis }));
vi.mock("../key-store", () => ({ getAllApiKeys: vi.fn(async () => ["tok1", "tok2"]) }));
vi.mock("../rate-limit", () => ({ checkOutboundRateLimit: () => ({ allowed: true, retryAfterSeconds: 0 }) }));

import { TikHubStoryProvider } from "../tikhub-provider";
import { CallBudget } from "../call-budget";
import { getMonthlyUsage, tikhubPriceFor } from "../usage";
import { getAllApiKeys } from "../key-store";

const ok = (data: unknown) =>
  new Response(JSON.stringify({ code: 200, data }), { status: 200, headers: { "content-type": "application/json" } });
const status = (code: number) => new Response(JSON.stringify({ code }), { status: code });

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  redis = new FakeRedis();
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const urlOf = (i: number) => String(fetchMock.mock.calls[i][0]);
const authOf = (i: number) => (fetchMock.mock.calls[i][1] as { headers: Record<string, string> }).headers.authorization;

const webUser = (over: Record<string, unknown> = {}) => ({
  user: {
    id: "777",
    username: "alice",
    full_name: "Alice A",
    biography: "",
    profile_pic_url: "https://x/a.jpg",
    profile_pic_url_hd: "https://x/a-hd.jpg",
    edge_followed_by: { count: 0 },
    edge_follow: { count: 12 },
    edge_owner_to_timeline_media: { count: 3 },
    is_private: false,
    is_verified: true,
    category_name: "",
    external_url: "",
    ...over,
  },
});

const appStory = (over: Record<string, unknown> = {}) => ({
  pk: "11",
  taken_at: 1_700_000_000,
  image_versions2: { candidates: [{ url: "https://x/s.jpg" }] },
  ...over,
});

describe("TikHubStoryProvider requests and mapping", () => {
  it("profile: one GET with the Bearer token; keeps zero and unavailable counts distinct and exposes the user id", async () => {
    fetchMock.mockResolvedValueOnce(ok(webUser()));
    const p = await new TikHubStoryProvider().getBasicProfile("Alice");
    expect(urlOf(0)).toBe("https://api.tikhub.io/api/v1/instagram/v1/fetch_user_info_by_username_v2?username=alice");
    expect(authOf(0)).toBe("Bearer tok1");
    expect(p).toMatchObject({
      username: "alice",
      fullName: "Alice A",
      bio: null,
      profileImage: "https://x/a.jpg",
      profileImageHd: "https://x/a-hd.jpg",
      followers: 0,
      following: 12,
      posts: 3,
      isVerified: true,
      isPublic: true,
      category: null,
      externalUrl: null,
      userId: "777",
    });
  });

  it("profile also understands the mobile-app field names", async () => {
    fetchMock.mockResolvedValueOnce(
      ok({ pk: 9, username: "bob", follower_count: 5, following_count: 6, media_count: 7, is_private: true, hd_profile_pic_url_info: { url: "https://x/hd.jpg" }, profile_pic_url: "https://x/b.jpg", category: "Blogger" }),
    );
    expect(await new TikHubStoryProvider().getBasicProfile("bob")).toMatchObject({
      followers: 5, following: 6, posts: 7, isPublic: false, profileImageHd: "https://x/hd.jpg", category: "Blogger", userId: "9",
    });
  });

  it("an unknown profile (404) is null; a 200 without a usable user is an error, never an empty profile", async () => {
    fetchMock.mockResolvedValueOnce(status(404));
    expect(await new TikHubStoryProvider().getBasicProfile("ghost")).toBeNull();
    fetchMock.mockResolvedValueOnce(ok({ unexpected: true }));
    await expect(new TikHubStoryProvider().getBasicProfile("alice")).rejects.toMatchObject({ retryable: true });
  });

  it("stories: by username, or by user id when a cached profile supplied one; maps video and image items", async () => {
    fetchMock.mockImplementation(async () =>
      ok({
        items: [
          appStory({ pk: "1", video_versions: [{ url: "https://x/v.mp4" }], video_duration: 12.5 }),
          appStory({ pk: "2" }),
          { pk: "3" }, // no media: dropped
        ],
      }),
    );
    const tk = new TikHubStoryProvider();
    const stories = await tk.getStories("alice");
    expect(urlOf(0)).toBe("https://api.tikhub.io/api/v1/instagram/v2/fetch_user_stories?username=alice");
    expect(stories).toEqual([
      { id: "1", type: "video", mediaUrl: "https://x/v.mp4", thumbnailUrl: "https://x/s.jpg", timestamp: new Date(1_700_000_000_000).toISOString(), duration: 12.5 },
      { id: "2", type: "image", mediaUrl: "https://x/s.jpg", thumbnailUrl: "https://x/s.jpg", timestamp: new Date(1_700_000_000_000).toISOString(), duration: 5 },
    ]);

    await tk.getStories("alice", { userId: "777" });
    expect(urlOf(1)).toBe("https://api.tikhub.io/api/v1/instagram/v2/fetch_user_stories?user_id=777");
  });

  it("stories: an empty list is 'no stories'; a 404 is 'no stories'; an unrecognised response is an error", async () => {
    const tk = new TikHubStoryProvider();
    fetchMock.mockResolvedValueOnce(ok({ items: [] }));
    expect(await tk.getStories("alice")).toEqual([]);
    fetchMock.mockResolvedValueOnce(status(404));
    expect(await tk.getStories("alice")).toEqual([]);
    fetchMock.mockResolvedValueOnce(ok({ somethingElse: 1 }));
    await expect(tk.getStories("alice")).rejects.toMatchObject({ retryable: true });
    fetchMock.mockResolvedValueOnce(ok({ items: [{ pk: "1" }, { pk: "2" }] })); // items present but nothing readable
    await expect(tk.getStories("alice")).rejects.toMatchObject({ retryable: true });
  });

  it("posts: one call fills Posts and Reels (clips flagged), carousels expand, hidden likes are null", async () => {
    fetchMock.mockResolvedValueOnce(
      ok({
        items: [
          { pk: "1", code: "AAA", taken_at: 1_700_000_000, caption: { text: "hi" }, like_count: -1, comment_count: 0, product_type: "clips", video_versions: [{ url: "https://x/v.mp4" }], image_versions2: { candidates: [{ url: "https://x/t.jpg" }] } },
          { pk: "2", code: "BBB", like_count: 5, comment_count: 1, carousel_media: [{ image_versions2: { candidates: [{ url: "https://x/1.jpg" }] } }, { video_versions: [{ url: "https://x/2.mp4" }], image_versions2: { candidates: [{ url: "https://x/2.jpg" }] } }] },
          { pk: "3", code: "CCC" },
        ],
        pagination_token: "next",
      }),
    );
    const posts = await new TikHubStoryProvider().getPosts("alice", { userId: "777" });
    expect(urlOf(0)).toBe("https://api.tikhub.io/api/v1/instagram/v2/fetch_user_posts?user_id=777");
    expect(posts).toHaveLength(2);
    expect(posts[0]).toMatchObject({ id: "1", shortcode: "AAA", caption: "hi", likeCount: null, commentCount: 0, isReel: true, items: [{ type: "video", mediaUrl: "https://x/v.mp4", thumbnailUrl: "https://x/t.jpg" }] });
    expect(posts[1].items.map((i) => i.type)).toEqual(["image", "video"]);
    expect(posts[1].isReel).toBe(false);
  });

  it("posts: a 404 for a profile we know exists is a failure to list, never an empty list", async () => {
    fetchMock.mockResolvedValueOnce(status(404));
    await expect(new TikHubStoryProvider().getPosts("alice", { userId: "1" })).rejects.toMatchObject({ retryable: true });
  });

  it("highlights tray: bare numeric ids, cover and count; a single highlight's items, title and cover", async () => {
    const tk = new TikHubStoryProvider();
    fetchMock.mockResolvedValueOnce(
      ok({ items: [{ id: "highlight:17895069621772257", title: "Trip", cover_media: { cropped_image_version: { url: "https://x/c.jpg" } }, media_count: 4 }, { title: "no id" }] }),
    );
    expect(await tk.getHighlights("alice")).toEqual([{ id: "17895069621772257", title: "Trip", coverImageUrl: "https://x/c.jpg", mediaCount: 4 }]);

    fetchMock.mockResolvedValueOnce(
      ok({ reels: { "highlight:17895069621772257": { title: "Trip", cover_media: { cropped_image_version: { url: "https://x/c.jpg" } }, items: [appStory({ video_versions: [{ url: "https://x/v.mp4" }], video_duration: 8 })] } } }),
    );
    const detail = await tk.getHighlightItems("https://www.instagram.com/stories/highlights/17895069621772257/");
    expect(urlOf(1)).toBe("https://api.tikhub.io/api/v1/instagram/v2/fetch_highlight_stories?highlight_id=17895069621772257");
    expect(detail).toMatchObject({ title: "Trip", coverImageUrl: "https://x/c.jpg", items: [{ type: "video", duration: 8 }] });
  });

  it("post by shortcode: maps it, 404 is null", async () => {
    const tk = new TikHubStoryProvider();
    fetchMock.mockResolvedValueOnce(ok({ items: [{ pk: "9", code: "DLD", caption: { text: "cap" }, like_count: 7, comment_count: 3, product_type: "clips", video_versions: [{ url: "https://x/v.mp4" }] }] }));
    expect(await tk.getPostByShortcode("DLD")).toMatchObject({ id: "9", shortcode: "DLD", caption: "cap", likeCount: 7, isReel: true });
    expect(urlOf(0)).toBe("https://api.tikhub.io/api/v1/instagram/v2/fetch_post_info?code_or_url=DLD");
    fetchMock.mockResolvedValueOnce(status(404));
    expect(await tk.getPostByShortcode("GONE")).toBeNull();
  });

  it("getProfile = profile + stories (2 calls); a private profile skips stories", async () => {
    fetchMock.mockResolvedValueOnce(ok(webUser())).mockResolvedValueOnce(ok({ items: [appStory()] }));
    const p = await new TikHubStoryProvider().getProfile("alice");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(urlOf(1)).toContain("fetch_user_stories?user_id=777");
    expect(p?.stories).toHaveLength(1);

    fetchMock.mockReset().mockResolvedValueOnce(ok(webUser({ is_private: true })));
    expect((await new TikHubStoryProvider().getProfile("alice"))?.stories).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("TikHubStoryProvider failures", () => {
  it("rotates to the next token on 401, 402 or 429 and succeeds", async () => {
    for (const code of [401, 402, 429]) {
      fetchMock.mockReset().mockResolvedValueOnce(status(code)).mockResolvedValueOnce(ok({ items: [] }));
      expect(await new TikHubStoryProvider().getStories("alice")).toEqual([]);
      expect(authOf(1)).toBe("Bearer tok2");
    }
  });

  it("does not rotate through tokens for a 5xx or a bad request — it fails at once so the router can move on", async () => {
    for (const code of [500, 503, 400, 422]) {
      fetchMock.mockReset().mockImplementation(async () => status(code));
      await expect(new TikHubStoryProvider().getStories("alice")).rejects.toMatchObject({ retryable: true });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  it("treats an error code inside a 200 envelope as that error", async () => {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ code: 500, data: null }), { status: 200 }));
    await expect(new TikHubStoryProvider().getStories("alice")).rejects.toMatchObject({ retryable: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("every token failing reports the last (retryable) error", async () => {
    fetchMock.mockImplementation(async () => status(402));
    await expect(new TikHubStoryProvider().getStories("alice")).rejects.toMatchObject({ retryable: true, message: expect.stringContaining("balance") });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("timeouts and network errors are retryable and are not retried with the next token", async () => {
    fetchMock.mockRejectedValue(Object.assign(new Error("aborted"), { name: "AbortError" }));
    await expect(new TikHubStoryProvider().getStories("alice")).rejects.toMatchObject({ code: "UPSTREAM_TIMEOUT", retryable: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fetchMock.mockReset().mockRejectedValue(new TypeError("fetch failed"));
    await expect(new TikHubStoryProvider().getStories("alice")).rejects.toMatchObject({ code: "UPSTREAM_ERROR", retryable: true });
  });

  it("rejects invalid input before any request, and reports a missing key clearly", async () => {
    const tk = new TikHubStoryProvider();
    await expect(tk.getStories("not valid!!")).rejects.toMatchObject({ retryable: false });
    await expect(tk.getPostByShortcode("bad shortcode")).rejects.toMatchObject({ retryable: false });
    await expect(tk.getHighlightItems("https://example.com/x")).rejects.toMatchObject({ retryable: false });
    expect(fetchMock).not.toHaveBeenCalled();

    vi.mocked(getAllApiKeys).mockResolvedValueOnce([]);
    await expect(tk.getStories("alice")).rejects.toMatchObject({ message: expect.stringContaining("No TikHub key") });
  });

  it("stops at the per-request call budget even with tokens left", async () => {
    fetchMock.mockImplementation(async () => status(429));
    await expect(new TikHubStoryProvider(new CallBudget(1, "TikHub")).getStories("alice")).rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("TikHub spend metering", () => {
  it("knows the published prices", () => {
    expect(tikhubPriceFor("/api/v1/instagram/v1/fetch_user_info_by_username_v2?username=a")).toBe(0.001);
    expect(tikhubPriceFor("/api/v1/instagram/v2/fetch_user_stories?username=a")).toBe(0.002);
    expect(tikhubPriceFor("/api/v1/other")).toBeNull();
  });

  it("records calls per endpoint and estimated USD for successes only, without usernames", async () => {
    fetchMock.mockResolvedValueOnce(ok(webUser())).mockResolvedValueOnce(ok({ items: [appStory()] })).mockResolvedValueOnce(status(500));
    const tk = new TikHubStoryProvider();
    await tk.getProfile("alice"); // $0.001 + $0.002
    await expect(tk.getPosts("alice", { userId: "1" })).rejects.toBeTruthy(); // a call, but no cost

    const usage = (await getMonthlyUsage())?.paid.find((p) => p.provider === "tikhub");
    expect(usage?.callsTotal).toBe(3);
    expect(usage?.estimatedUsd).toBeCloseTo(0.003, 6);
    expect(JSON.stringify(usage)).not.toContain("alice");
  });

  it("without Redis, metering is skipped and lookups still work", async () => {
    redis = null;
    fetchMock.mockResolvedValueOnce(ok({ items: [] }));
    expect(await new TikHubStoryProvider().getStories("alice")).toEqual([]);
    expect(await getMonthlyUsage()).toBeNull();
  });
});
