import { ProviderError } from "./provider";
import type { Profile } from "@/types/profile";
import type { Story } from "@/types/story";
import type { Post, PostMediaItem } from "@/types/post";
import type { HighlightMeta } from "@/types/highlight";

/**
 * Turns the raw Instagram payloads that pass-through data vendors (TikHub,
 * RocketAPI) return into the app's own types. Those vendors proxy Instagram's
 * own JSON rather than a schema of their own, and Instagram serves it in two
 * dialects — the mobile-app shape (`video_versions`, `image_versions2`,
 * `taken_at`, `like_count`) and the web/GraphQL shape (`video_url`,
 * `display_url`, `edge_followed_by`, `taken_at_timestamp`) — so every reader
 * here accepts both.
 *
 * Nothing in here invents data. An unrecognised response is reported as a
 * retryable `ProviderError` ("malformed"), never as an empty profile or an
 * empty list: an empty result would be cached as the truth, and the router
 * needs the failure to try another provider.
 */

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const asObj = (v: unknown): Obj | undefined => (isObj(v) ? v : undefined);
const asArr = (v: unknown): unknown[] | undefined => (Array.isArray(v) ? v : undefined);
const asStr = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/** Hidden or unavailable counts come back as null or a negative number; zero is a real count. */
export function asCount(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export function malformed(what: string): ProviderError {
  return new ProviderError(`Provider returned an unexpected ${what} response.`, "UPSTREAM_ERROR", undefined, true);
}

/** Unix seconds, unix milliseconds or an ISO string → ISO string. */
export function toIso(v: unknown): string | null {
  if (typeof v === "number" && v > 0) return new Date((v > 1e12 ? v : v * 1000)).toISOString();
  if (typeof v === "string" && v !== "") {
    if (/^\d+$/.test(v)) return toIso(Number(v));
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : new Date(t).toISOString();
  }
  return null;
}

/** The numeric Instagram id behind `"123"`, `123` or `"highlight:123"`; null when there isn't one. */
export function numericId(v: unknown): string | null {
  const s = typeof v === "number" ? String(v) : typeof v === "string" ? v.replace(/^highlight:/, "") : "";
  return /^\d+$/.test(s) ? s : null;
}

/**
 * Breadth-first search (a few levels deep) for the first array stored under
 * one of `keys`. `found` is true when a known key is present — even as
 * `null` or `[]` — so "no stories" is distinguishable from "no idea what
 * this response is".
 */
export function findList(body: unknown, keys: string[]): { found: boolean; items: unknown[] } {
  if (Array.isArray(body)) return { found: true, items: body };
  let level: unknown[] = [body];
  for (let depth = 0; depth < 4; depth++) {
    const next: unknown[] = [];
    for (const node of level) {
      const o = asObj(node);
      if (!o) continue;
      for (const key of keys) {
        if (!(key in o)) continue;
        const value = o[key];
        if (Array.isArray(value)) return { found: true, items: value };
        if (value === null) return { found: true, items: [] };
      }
      for (const v of Object.values(o)) if (isObj(v)) next.push(v);
    }
    level = next;
  }
  return { found: false, items: [] };
}

/** Story items from either a `reels_media` array, a `reels` map, a `reel` object or a plain `items` list. */
export function findStoryItems(body: unknown): { found: boolean; items: unknown[] } {
  const root = asObj(body);
  const reelsMedia = asArr(root?.reels_media) ?? asArr(asObj(root?.data)?.reels_media);
  if (reelsMedia) {
    return { found: true, items: reelsMedia.flatMap((r) => asArr(asObj(r)?.items) ?? []) };
  }
  const reels = asObj(root?.reels) ?? asObj(asObj(root?.data)?.reels);
  if (reels) {
    return { found: true, items: Object.values(reels).flatMap((r) => asArr(asObj(r)?.items) ?? []) };
  }
  if (root && ("reel" in root || (isObj(root.data) && "reel" in root.data))) {
    const reel = asObj(root.reel) ?? asObj(asObj(root.data)?.reel);
    return { found: true, items: asArr(reel?.items) ?? [] };
  }
  return findList(body, ["items"]);
}

// ---- media ----------------------------------------------------------------

interface RawMedia {
  video: string | null;
  image: string | null;
}

function pickMedia(m: Obj): RawMedia {
  const video =
    asStr(asObj(asArr(m.video_versions)?.[0])?.url) ?? (m.is_video === false ? null : asStr(m.video_url));
  const candidates = asArr(asObj(m.image_versions2)?.candidates);
  const image =
    asStr(asObj(candidates?.[0])?.url) ??
    asStr(m.display_url) ??
    asStr(m.display_uri) ??
    asStr(m.image_url) ??
    asStr(m.thumbnail_src) ??
    asStr(m.thumbnail_url);
  return { video, image };
}

function mediaItemOf(m: Obj): PostMediaItem | null {
  const { video, image } = pickMedia(m);
  const mediaUrl = video ?? image;
  if (!mediaUrl) return null;
  return { type: video ? "video" : "image", mediaUrl, thumbnailUrl: image };
}

export function normalizeStoryItem(raw: unknown): Story | null {
  const m = asObj(raw);
  if (!m) return null;
  const { video, image } = pickMedia(m);
  const mediaUrl = video ?? image;
  if (!mediaUrl) return null;

  const timestamp = toIso(m.taken_at ?? m.taken_at_timestamp ?? m.created_at ?? m.timestamp);
  const duration = typeof m.video_duration === "number" && m.video_duration > 0 ? m.video_duration : null;
  return {
    id: String(m.pk ?? m.id ?? timestamp ?? mediaUrl),
    type: video ? "video" : "image",
    mediaUrl,
    thumbnailUrl: image,
    timestamp,
    // Same convention as every other provider: an image gets Instagram's standard 5s, never 0.
    duration: video && duration ? duration : 5,
  };
}

export function normalizeStories(items: unknown[]): Story[] {
  return items.map(normalizeStoryItem).filter((s): s is Story => s !== null);
}

// ---- profile ----------------------------------------------------------------

/** `{data:{user}}`, `{user}`, `{data}` or the user object itself. */
function findUser(body: unknown): Obj | null {
  const root = asObj(body);
  if (!root) return null;
  const candidates = [
    asObj(asObj(root.data)?.user),
    asObj(root.user),
    asObj(asObj(asObj(root.data)?.data)?.user),
    asObj(root.data),
    root,
  ];
  return candidates.find((c) => c && typeof c.username === "string") ?? null;
}

/** Returns the profile (with its numeric user id), or throws "malformed" when the answer has no usable user. */
export function normalizeProfile(body: unknown, fallbackName: string): Profile {
  const user = findUser(body);
  if (!user || typeof user.is_private !== "boolean") throw malformed("profile");

  const image = asStr(user.profile_pic_url);
  return {
    username: asStr(user.username) ?? fallbackName,
    profileImage: image,
    profileImageHd:
      asStr(user.profile_pic_url_hd) ?? asStr(asObj(user.hd_profile_pic_url_info)?.url) ?? image,
    fullName: asStr(user.full_name),
    bio: asStr(user.biography),
    followers: asCount(asObj(user.edge_followed_by)?.count ?? user.follower_count),
    following: asCount(asObj(user.edge_follow)?.count ?? user.following_count),
    posts: asCount(asObj(user.edge_owner_to_timeline_media)?.count ?? user.media_count),
    isVerified: user.is_verified === true,
    isPublic: user.is_private === false,
    stories: [],
    category: asStr(user.category_name) ?? asStr(user.category),
    externalUrl: asStr(user.external_url),
    userId: numericId(user.pk ?? user.pk_id ?? user.id),
  };
}

// ---- posts ------------------------------------------------------------------

function captionOf(m: Obj): string | null {
  const caption = m.caption;
  if (typeof caption === "string") return asStr(caption);
  const fromObj = asStr(asObj(caption)?.text);
  if (fromObj) return fromObj;
  const edge = asObj(asObj(asArr(asObj(m.edge_media_to_caption)?.edges)?.[0])?.node);
  return asStr(edge?.text) ?? asStr(m.text);
}

export function normalizePost(raw: unknown): Post | null {
  let m = asObj(raw);
  if (!m) return null;
  // Some vendors wrap each feed entry as { media: {...} } or { node: {...} }.
  m = asObj(m.media) ?? asObj(m.node) ?? m;

  const children = (
    asArr(m.carousel_media) ??
    asArr(asObj(m.edge_sidecar_to_children)?.edges)?.map((e) => asObj(e)?.node) ??
    []
  )
    .map((c) => asObj(c))
    .filter((c): c is Obj => !!c)
    .map(mediaItemOf)
    .filter((c): c is PostMediaItem => c !== null);
  const own = mediaItemOf(m);
  const items = children.length > 0 ? children : own ? [own] : [];
  if (items.length === 0) return null;

  const shortcode = asStr(m.code) ?? asStr(m.shortcode);
  return {
    id: String(m.pk ?? m.id ?? shortcode),
    shortcode,
    caption: captionOf(m),
    timestamp: toIso(m.taken_at ?? m.taken_at_timestamp),
    likeCount: asCount(m.like_count ?? asObj(m.edge_media_preview_like)?.count ?? asObj(m.edge_liked_by)?.count),
    commentCount: asCount(
      m.comment_count ?? asObj(m.edge_media_to_parent_comment)?.count ?? asObj(m.edge_media_to_comment)?.count,
    ),
    items,
    isReel: m.product_type === "clips",
  };
}

export function normalizePosts(items: unknown[]): Post[] {
  return items.map(normalizePost).filter((p): p is Post => p !== null);
}

/** A single-post response: the post itself, or wrapped in `items[0]` / `data`. */
export function findSinglePost(body: unknown): unknown {
  const root = asObj(body);
  const items = asArr(root?.items) ?? asArr(asObj(root?.data)?.items);
  if (items) return items[0];
  const shortcodeMedia = asObj(asObj(root?.data)?.xdt_shortcode_media) ?? asObj(root?.xdt_shortcode_media);
  return shortcodeMedia ?? asObj(root?.data) ?? root;
}

// ---- highlights -------------------------------------------------------------

function coverOf(h: Obj): string | null {
  const cover = asObj(h.cover_media) ?? asObj(h.cover);
  return (
    asStr(asObj(cover?.cropped_image_version)?.url) ??
    asStr(cover?.thumbnail_src) ??
    asStr(asObj(h.cover_media_cropped_thumbnail)?.url) ??
    asStr(cover?.url) ??
    asStr(asObj(asArr(asObj(cover?.image_versions2)?.candidates)?.[0])?.url)
  );
}

/** One tray entry. Instagram ids look like `highlight:17895…`; the app wants the bare digits for the highlight URL. */
export function normalizeHighlightMeta(raw: unknown): HighlightMeta | null {
  const h = asObj(raw);
  const id = numericId(h?.pk ?? h?.id);
  if (!h || !id) return null;
  return {
    id,
    title: asStr(h.title) ?? "",
    coverImageUrl: coverOf(h),
    mediaCount: asCount(h.media_count ?? h.items_count ?? asObj(h.metrics)?.stories),
  };
}

export function normalizeHighlightTray(body: unknown): HighlightMeta[] {
  const { found, items } = findList(body, ["tray", "highlights", "items", "data"]);
  if (!found) throw malformed("highlights");
  return items.map(normalizeHighlightMeta).filter((h): h is HighlightMeta => h !== null);
}

/** The items inside one highlight (from a `reels` map, `reels_media` list or plain `items`), with its title and cover. */
export function normalizeHighlightDetail(
  body: unknown,
): { title: string; coverImageUrl: string | null; items: Story[] } {
  const { found, items } = findStoryItems(body);
  if (!found) throw malformed("highlight");

  const root = asObj(body);
  const reels = asObj(root?.reels) ?? asObj(asObj(root?.data)?.reels);
  const reel = asObj(reels ? Object.values(reels)[0] : undefined) ?? asArr(root?.reels_media)?.map(asObj)[0] ?? asObj(root?.data) ?? root;
  return {
    title: asStr(reel?.title) ?? "",
    coverImageUrl: reel ? coverOf(reel) : null,
    items: normalizeStories(items),
  };
}
