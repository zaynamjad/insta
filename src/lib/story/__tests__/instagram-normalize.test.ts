import { describe, expect, it } from "vitest";
import {
  asCount,
  findList,
  findStoryItems,
  normalizeHighlightDetail,
  normalizePost,
  normalizeProfile,
  normalizeStoryItem,
  numericId,
  toIso,
} from "../instagram-normalize";

describe("scalar helpers", () => {
  it("counts: zero is real, negative/null/garbage is unavailable", () => {
    expect(asCount(0)).toBe(0);
    expect(asCount("12")).toBe(12);
    expect([asCount(-1), asCount(null), asCount(undefined), asCount("x"), asCount("")]).toEqual([null, null, null, null, null]);
  });

  it("timestamps: unix seconds, unix milliseconds and ISO strings all become ISO", () => {
    const iso = "2023-11-14T22:13:20.000Z";
    expect(toIso(1_700_000_000)).toBe(iso);
    expect(toIso(1_700_000_000_000)).toBe(iso);
    expect(toIso("1700000000")).toBe(iso);
    expect(toIso(iso)).toBe(iso);
    expect([toIso(0), toIso(null), toIso("not a date")]).toEqual([null, null, null]);
  });

  it("ids: bare digits, or the digits behind a 'highlight:' prefix; nothing else", () => {
    expect(numericId("123")).toBe("123");
    expect(numericId(123)).toBe("123");
    expect(numericId("highlight:456")).toBe("456");
    expect([numericId("abc"), numericId(null), numericId("12a")]).toEqual([null, null, null]);
  });
});

describe("finding lists in vendor envelopes", () => {
  it("finds a known key a few levels deep, and tells 'empty' apart from 'not there'", () => {
    expect(findList({ data: { items: [1, 2] } }, ["items"])).toEqual({ found: true, items: [1, 2] });
    expect(findList({ data: { items: [] } }, ["items"])).toEqual({ found: true, items: [] });
    expect(findList({ items: null }, ["items"])).toEqual({ found: true, items: [] });
    expect(findList({ data: { other: [1] } }, ["items"])).toEqual({ found: false, items: [] });
    expect(findList([1, 2], ["items"])).toEqual({ found: true, items: [1, 2] });
  });

  it("story items from reels_media, a reels map, a reel object or a plain items list", () => {
    expect(findStoryItems({ reels_media: [{ items: [1] }, { items: [2] }] }).items).toEqual([1, 2]);
    expect(findStoryItems({ data: { reels: { a: { items: [1] } } } }).items).toEqual([1]);
    expect(findStoryItems({ reel: null })).toEqual({ found: true, items: [] });
    expect(findStoryItems({ data: { reel: { items: [3] } } }).items).toEqual([3]);
    expect(findStoryItems({ data: { items: [4] } }).items).toEqual([4]);
    expect(findStoryItems({ nope: 1 }).found).toBe(false);
  });
});

describe("profile", () => {
  it("requires a boolean is_private: without it the answer is malformed, not a private profile", () => {
    expect(() => normalizeProfile({ data: { user: { username: "a" } } }, "a")).toThrow(/unexpected profile/);
    expect(() => normalizeProfile({}, "a")).toThrow();
    expect(() => normalizeProfile(null, "a")).toThrow();
  });

  it("finds the user however the vendor nests it", () => {
    const user = { username: "a", is_private: false, id: "5" };
    for (const body of [{ data: { user } }, { user }, { data: user }, user, { data: { data: { user } } }]) {
      expect(normalizeProfile(body, "a")).toMatchObject({ username: "a", isPublic: true, userId: "5" });
    }
  });
});

describe("stories and posts", () => {
  it("a story prefers video, falls back to image, defaults images to 5 seconds and never invents media", () => {
    expect(normalizeStoryItem({ pk: 1, video_versions: [{ url: "v" }], image_versions2: { candidates: [{ url: "i" }] }, video_duration: 7 })).toMatchObject({ type: "video", mediaUrl: "v", thumbnailUrl: "i", duration: 7 });
    expect(normalizeStoryItem({ pk: 2, display_url: "i" })).toMatchObject({ type: "image", mediaUrl: "i", duration: 5 });
    expect(normalizeStoryItem({ pk: 3 })).toBeNull();
    expect(normalizeStoryItem("nope")).toBeNull();
  });

  it("a post accepts the web/GraphQL shape too, including wrapped nodes", () => {
    const web = {
      node: {
        id: "9",
        shortcode: "ABC",
        is_video: true,
        video_url: "https://x/v.mp4",
        display_url: "https://x/d.jpg",
        taken_at_timestamp: 1_700_000_000,
        edge_media_to_caption: { edges: [{ node: { text: "cap" } }] },
        edge_media_preview_like: { count: 4 },
        edge_media_to_parent_comment: { count: 2 },
      },
    };
    expect(normalizePost(web)).toMatchObject({ id: "9", shortcode: "ABC", caption: "cap", likeCount: 4, commentCount: 2, isReel: false, items: [{ type: "video", mediaUrl: "https://x/v.mp4", thumbnailUrl: "https://x/d.jpg" }] });
    expect(normalizePost({ pk: "1", code: "X" })).toBeNull();
  });
});

describe("highlights", () => {
  it("a highlight detail reads title, cover and items from a reels map", () => {
    const d = normalizeHighlightDetail({
      reels: { "highlight:1": { title: "T", cover_media: { cropped_image_version: { url: "c" } }, items: [{ pk: 1, display_url: "i" }] } },
    });
    expect(d).toMatchObject({ title: "T", coverImageUrl: "c", items: [{ type: "image" }] });
  });

  it("an unrecognised highlight response is an error", () => {
    expect(() => normalizeHighlightDetail({ nope: 1 })).toThrow(/unexpected highlight/);
  });
});
