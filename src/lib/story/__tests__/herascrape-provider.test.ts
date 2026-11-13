import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeRedis } from "./fake-redis";
import fx from "./fixtures/herascrape-samples.json";

let redis: FakeRedis | null;
const store = vi.hoisted(() => ({ keys: ["hk1", "hk2"] as string[] }));
vi.mock("@/lib/redis", () => ({ getRedisClient: () => redis }));
vi.mock("../key-store", () => ({ getAllApiKeys: vi.fn(async () => store.keys) }));
vi.mock("../rate-limit", () => ({ checkOutboundRateLimit: () => ({ allowed: true, retryAfterSeconds: 0 }) }));

import { HerascrapeStoryProvider } from "../herascrape-provider";
import { herascrapeHighlightTitle, herascrapePostEntries } from "../herascrape-normalize";
import { getKeyIssue, resetKeyHealthForTests } from "../key-health";
import { CallBudget } from "../call-budget";
import { RoutedStoryProvider, SUPPORTED_OPERATIONS, type RouteClients } from "../provider-router";
import { DEFAULT_PROVIDER_SETTINGS, ROUTE_PROVIDER_IDS, type RouteProviderId } from "../provider-settings";
import { ProviderError, type StoryProvider } from "../provider";

// The fixtures are trimmed from real api.herascrape.com answers (see their _about note); `fx` is typed loosely on purpose.
const f = fx as unknown as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v));

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const fail = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const hera = (status: number, error_code: string, detail: string) => fail(status, { status: "client_error", error_code, detail });

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  redis = new FakeRedis();
  store.keys = ["hk1", "hk2"];
  resetKeyHealthForTests();
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const provider = () => new HerascrapeStoryProvider();
const urlOf = (i: number) => String(fetchMock.mock.calls[i][0]);
const keyOf = (i: number) => (fetchMock.mock.calls[i][1] as { headers: Record<string, string> }).headers["x-api-key"];

describe("profile", () => {
  it("GETs /users/username/<name> with the x-api-key header and reads Instagram's user object", async () => {
    fetchMock.mockResolvedValueOnce(ok(f.profile));
    const p = await provider().getBasicProfile("NatGeo");
    expect(urlOf(0)).toBe("https://api.herascrape.com/users/username/natgeo");
    expect(keyOf(0)).toBe("hk1");
    expect(p).toMatchObject({
      username: "natgeo",
      fullName: "National Geographic",
      userId: "787132",
      isPublic: true,
      isVerified: true,
      posts: 32155,
      profileImage: "https://cdn.example/natgeo-profile.jpg",
      externalUrl: "http://visitstore.bio/natgeo",
    });
    expect(p!.followers).toBeGreaterThan(1_000_000);
  });

  it("an unknown profile (404 profile_not_found, free) is null — not an error, and no key is blamed", async () => {
    fetchMock.mockResolvedValueOnce(fail(404, f.errors.profileNotFound));
    expect(await provider().getBasicProfile("nosuchuser")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await getKeyIssue("herascrape", "hk1")).toBeNull();
  });

  it("a private profile gets no stories call", async () => {
    const priv = clone(f.profile);
    priv.data.is_private = true;
    fetchMock.mockResolvedValueOnce(ok(priv));
    const p = await provider().getProfile("natgeo");
    expect(p).toMatchObject({ isPublic: false, stories: [] });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("an answer that isn't a user object is 'malformed' (retryable), never an empty profile", async () => {
    fetchMock.mockResolvedValueOnce(ok({ status: "success", data: { something: "else" } }));
    await expect(provider().getBasicProfile("natgeo")).rejects.toMatchObject({ retryable: true, message: /unexpected profile/i });
  });
});

describe("stories", () => {
  it("uses the user id it was given (no profile call) and reads images and videos", async () => {
    fetchMock.mockResolvedValueOnce(ok(f.storiesLive));
    const s = await provider().getStories("nasa", { userId: "528817151" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(urlOf(0)).toBe("https://api.herascrape.com/users/528817151/stories");
    expect(s).toHaveLength(2);
    expect(s[0]).toMatchObject({ type: "image", duration: 5, mediaUrl: "https://cdn.example/story0-image.jpg" });
    expect(s[1]).toMatchObject({ type: "video", duration: 60.033, mediaUrl: "https://cdn.example/story1-video.mp4", thumbnailUrl: "https://cdn.example/story1-image.jpg" });
    expect(s[0].timestamp).toMatch(/^2026-11-09T/);
  });

  it("without a hint it looks the profile up first, then asks for that id's stories", async () => {
    fetchMock.mockResolvedValueOnce(ok(f.profile)).mockResolvedValueOnce(ok(f.storiesLive));
    const s = await provider().getStories("natgeo");
    expect(urlOf(0)).toBe("https://api.herascrape.com/users/username/natgeo");
    expect(urlOf(1)).toBe("https://api.herascrape.com/users/787132/stories");
    expect(s).toHaveLength(2);
  });

  it("no live stories (`items: []`) is an empty list, not an error", async () => {
    fetchMock.mockResolvedValueOnce(ok(f.storiesEmpty));
    expect(await provider().getStories("natgeo", { userId: "787132" })).toEqual([]);
  });

  it("an answer without an items list is 'malformed', and items that all fail to parse are too", async () => {
    fetchMock.mockResolvedValueOnce(ok({ status: "success", data: { next_cursor: null } }));
    await expect(provider().getStories("natgeo", { userId: "787132" })).rejects.toMatchObject({ retryable: true });
    fetchMock.mockResolvedValueOnce(ok({ status: "success", data: { items: [{ pk: "1", taken_at: 1 }] } }));
    await expect(provider().getStories("natgeo", { userId: "787132" })).rejects.toMatchObject({ retryable: true });
  });
});

describe("highlights", () => {
  it("reads the tray: bare numeric id (without 'highlight:'), title, cover and count", async () => {
    fetchMock.mockResolvedValueOnce(ok(f.highlights));
    const tray = await provider().getHighlights("natgeo", { userId: "787132" });
    expect(urlOf(0)).toBe("https://api.herascrape.com/users/787132/highlights");
    expect(tray).toEqual([{ id: "18023864549864045", title: "BOTW 2027", coverImageUrl: "https://cdn.example/highlight-cover.jpg", mediaCount: 8 }]);
  });

  it("opens one highlight from its public URL; the title comes from highlights_info, the cover isn't in this answer", async () => {
    fetchMock.mockResolvedValueOnce(ok(f.highlightItems));
    const d = await provider().getHighlightItems("https://www.instagram.com/stories/highlights/18023864549864045/");
    expect(urlOf(0)).toBe("https://api.herascrape.com/highlights/18023864549864045");
    expect(d).toMatchObject({ title: "BOTW 2027", coverImageUrl: null });
    expect(d!.items).toHaveLength(2);
    expect(d!.items.every((i) => i.type === "video" && i.mediaUrl.endsWith(".mp4"))).toBe(true);
  });

  it("an id that doesn't exist (Herascrape answers 200 with no items) is null", async () => {
    fetchMock.mockResolvedValueOnce(ok({ status: "success", data: { items: [], next_cursor: null, has_more: false } }));
    expect(await provider().getHighlightItems("https://instagram.com/stories/highlights/1/")).toBeNull();
  });

  it("rejects anything that isn't a highlight URL without calling out", async () => {
    await expect(provider().getHighlightItems("https://example.com/x")).rejects.toMatchObject({ retryable: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("posts", () => {
  it("joins the profile grid (order + media files) with the metadata map (code, caption, counts), in grid order", async () => {
    fetchMock.mockResolvedValueOnce(ok(f.posts));
    const posts = await provider().getPosts("natgeo", { userId: "787132" });
    expect(urlOf(0)).toBe("https://api.herascrape.com/users/787132/posts");

    const meta = (pk: string) => f.posts.data.posts[`${pk}_787132`];
    // Grid order: pinned reel, carousel, photo — and the map-only entry (4025373921246423567) is not listed.
    expect(posts.map((p) => p.shortcode)).toEqual([
      meta("4024784204432119856").code,
      meta("4025285530610309571").code,
      meta("4026746099520184790").code,
    ]);

    const [reel, carousel, photo] = posts;
    expect(reel).toMatchObject({ isReel: true, likeCount: meta("4024784204432119856").like_count, commentCount: meta("4024784204432119856").comment_count });
    expect(reel.items).toEqual([
      { type: "video", mediaUrl: "https://cdn.example/grid-4024784204432119856-video.mp4", thumbnailUrl: "https://cdn.example/grid-4024784204432119856-image.jpg" },
    ]);
    expect(reel.caption).toBe(meta("4024784204432119856").caption.text);
    // Carousel children come from the metadata map (they carry their video files), not the grid's still images.
    expect(carousel.items).toHaveLength(2);
    expect(carousel.items.every((i) => i.mediaUrl.includes("meta-4025285530610309571-child"))).toBe(true);
    expect(carousel.isReel).toBe(false);
    expect(photo.items).toEqual([
      { type: "image", mediaUrl: "https://cdn.example/grid-4026746099520184790-image.jpg", thumbnailUrl: "https://cdn.example/grid-4026746099520184790-image.jpg" },
    ]);
    expect(posts.every((p) => typeof p.timestamp === "string")).toBe(true);
  });

  it("an answer with neither the grid nor the map is 'malformed' (retryable), never an empty list", async () => {
    fetchMock.mockResolvedValueOnce(ok({ status: "success", data: { next_cursor: null } }));
    await expect(provider().getPosts("natgeo", { userId: "787132" })).rejects.toMatchObject({ retryable: true, message: /unexpected posts/i });
  });

  it("a 404 on the posts call is a failure, not 'no posts' (that would be cached as the truth)", async () => {
    fetchMock.mockResolvedValueOnce(hera(404, "not_found", "gone"));
    await expect(provider().getPosts("natgeo", { userId: "787132" })).rejects.toMatchObject({ retryable: true });
  });

  it("a single post by shortcode, a missing one is null, a bad shortcode never calls out", async () => {
    fetchMock.mockResolvedValueOnce(ok(f.post));
    const post = await provider().getPostByShortcode("DfdAEEIA6oP");
    expect(urlOf(0)).toBe("https://api.herascrape.com/posts/DfdAEEIA6oP");
    expect(post).toMatchObject({ shortcode: f.post.data.code, isReel: true, likeCount: f.post.data.like_count });
    expect(post!.items).toEqual([{ type: "video", mediaUrl: "https://cdn.example/post-video.mp4", thumbnailUrl: "https://cdn.example/post-image.jpg" }]);

    fetchMock.mockResolvedValueOnce(fail(404, f.errors.postNotFound));
    expect(await provider().getPostByShortcode("ZZZZZZZZZZZ")).toBeNull();

    fetchMock.mockClear();
    await expect(provider().getPostByShortcode("../x")).rejects.toMatchObject({ retryable: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("the posts join (herascrapePostEntries) and the highlight title", () => {
  it("falls back to the metadata map's own order when there is no grid, and gives up when there is neither", () => {
    const noGrid = { data: { posts: { "1_9": { pk: "1", code: "a" }, "2_9": { pk: "2", code: "b" } } } };
    expect((herascrapePostEntries(noGrid) as { code: string }[]).map((p) => p.code)).toEqual(["a", "b"]);
    expect(herascrapePostEntries({ data: {} })).toBeNull();
    expect(herascrapePostEntries(null)).toBeNull();
  });

  it("matches a grid entry to its metadata by pk when the ids differ in form", () => {
    const body = {
      data: {
        feed: { profile_grid_items: [{ media: { pk: "5", id: "5", product_type: "feed", taken_at: 1, image_versions2: { candidates: [{ url: "u" }] } } }] },
        posts: { "5_77": { pk: 5, code: "zzz", like_count: 3 } },
      },
    };
    expect(herascrapePostEntries(body)).toMatchObject([{ pk: "5", code: "zzz", like_count: 3 }]);
  });

  it("picks the title that belongs to this highlight, else the first one there is", () => {
    const items = [{ highlights_info: { added_to: [{ reel_id: "highlight:2", title: "Other" }, { reel_id: "highlight:1", title: "Mine" }] } }];
    expect(herascrapeHighlightTitle(items, "1")).toBe("Mine");
    expect(herascrapeHighlightTitle(items, "9")).toBe("Other");
    expect(herascrapeHighlightTitle([{}], "1")).toBe("");
  });
});

describe("keys: what happens when one fails", () => {
  it("an empty balance (HTTP 402) marks the key and the next key answers the same lookup", async () => {
    fetchMock.mockResolvedValueOnce(hera(402, "insufficient_balance", "Top up your balance")).mockResolvedValueOnce(ok(f.profile));
    const p = await provider().getBasicProfile("natgeo");
    expect(p?.username).toBe("natgeo");
    expect([keyOf(0), keyOf(1)]).toEqual(["hk1", "hk2"]);
    expect(await getKeyIssue("herascrape", "hk1")).toMatchObject({ issue: "out_of_credits", detail: expect.stringContaining("insufficient_balance") });

    // The next lookup goes straight to the working key.
    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce(ok(f.profile));
    await provider().getBasicProfile("natgeo");
    expect(keyOf(0)).toBe("hk2");
  });

  it("a rejected key (401 unauthorized) is marked 'rejected' and skipped", async () => {
    fetchMock.mockResolvedValueOnce(hera(401, "unauthorized", "Invalid API key")).mockResolvedValueOnce(ok(f.profile));
    await provider().getBasicProfile("natgeo");
    expect(await getKeyIssue("herascrape", "hk1")).toMatchObject({ issue: "rejected" });
    expect(await getKeyIssue("herascrape", "hk2")).toBeNull();
  });

  it("a rate limit (429) moves to the next key without marking anything", async () => {
    fetchMock.mockResolvedValueOnce(hera(429, "rate_limited", "slow down")).mockResolvedValueOnce(ok(f.profile));
    await provider().getBasicProfile("natgeo");
    expect(await getKeyIssue("herascrape", "hk1")).toBeNull();
  });

  it("a server error (5xx) says nothing about the key: it is thrown at once, no other key is spent, nothing is marked", async () => {
    fetchMock.mockResolvedValueOnce(fail(503, { status: "server_error", error_code: "upstream", detail: "try later" }));
    await expect(provider().getBasicProfile("natgeo")).rejects.toMatchObject({ retryable: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await getKeyIssue("herascrape", "hk1")).toBeNull();
  });

  it("when every key fails the error says why (retryable, so the router tries the next provider)", async () => {
    fetchMock.mockResolvedValueOnce(hera(402, "no_funds", "empty")).mockResolvedValueOnce(hera(402, "no_funds", "empty"));
    await expect(provider().getBasicProfile("natgeo")).rejects.toMatchObject({ retryable: true, message: /balance is empty/i });
    // Both are now skipped, and the next lookup fails fast without a call.
    fetchMock.mockClear();
    await expect(provider().getBasicProfile("natgeo")).rejects.toMatchObject({ retryable: true, message: /out of funds or was rejected/i });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("never leaks a key through an error message or the stored detail", async () => {
    store.keys = ["hk-very-secret"];
    fetchMock.mockResolvedValueOnce(hera(401, "unauthorized", "bad key hk-very-secret"));
    const err = await provider().getBasicProfile("natgeo").catch((e) => e);
    expect(String(err.message) + String(err.detail)).not.toContain("hk-very-secret");
    expect((await getKeyIssue("herascrape", "hk-very-secret"))?.detail).toBe("unauthorized: bad key ***");
  });

  it("no key configured, a timeout and a network failure are reported plainly", async () => {
    store.keys = [];
    await expect(provider().getBasicProfile("natgeo")).rejects.toMatchObject({ message: /No Herascrape key/ });
    store.keys = ["hk1"];
    const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
    fetchMock.mockRejectedValueOnce(abort);
    await expect(provider().getBasicProfile("natgeo")).rejects.toMatchObject({ code: "UPSTREAM_TIMEOUT", retryable: true });
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));
    await expect(provider().getBasicProfile("natgeo")).rejects.toMatchObject({ code: "UPSTREAM_ERROR", retryable: true });
  });

  it("the per-request call budget is respected", async () => {
    const limited = new HerascrapeStoryProvider(new CallBudget(1, "Herascrape"));
    fetchMock.mockResolvedValue(ok(f.profile));
    await limited.getBasicProfile("natgeo");
    await expect(limited.getBasicProfile("natgeo")).rejects.toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("Herascrape in the ranked chain", () => {
  const client = (): StoryProvider => ({
    getProfile: vi.fn(async () => null),
    getBasicProfile: vi.fn(async () => null),
    getStories: vi.fn(async () => []),
  });
  const everyone = Object.fromEntries(ROUTE_PROVIDER_IDS.map((id) => [id, true])) as Record<RouteProviderId, boolean>;

  it("supports every operation, so it takes part in stories, posts, highlights and post links", () => {
    expect([...SUPPORTED_OPERATIONS.herascrape].sort()).toEqual([...SUPPORTED_OPERATIONS.rocketapi].sort());
  });

  it("is last and on by default, and a lookup falls through to it when everything before it fails", async () => {
    expect(DEFAULT_PROVIDER_SETTINGS.order.at(-1)).toBe("herascrape");
    expect(DEFAULT_PROVIDER_SETTINGS.enabled.herascrape).toBe(true);

    const down = (): StoryProvider => ({
      getProfile: vi.fn(async () => {
        throw new ProviderError("down", "UPSTREAM_ERROR", undefined, true);
      }),
    });
    const herascrapeClient = client();
    const clients: RouteClients = { hikerapi: down(), scrapecreators: down(), rocketapi: down(), herascrape: herascrapeClient };
    const router = new RoutedStoryProvider({ settings: DEFAULT_PROVIDER_SETTINGS, configured: everyone }, clients, async () => {});
    await router.getProfile("alice");
    expect(herascrapeClient.getProfile).toHaveBeenCalledTimes(1);
  });
});
