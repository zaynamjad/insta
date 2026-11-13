/**
 * Herascrape-specific reshaping that the shared Instagram normalizers (`instagram-normalize.ts`) can't do on
 * their own. Everything Herascrape returns is Instagram's mobile-app JSON under `{status:"success", data}`; the
 * profile, stories, highlight tray, highlight items and single post can go straight to the shared readers.
 * Only these two need a step first (checked against real answers on 2026-11-10).
 */

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const asObj = (v: unknown): Obj | undefined => (isObj(v) ? v : undefined);
const asArr = (v: unknown): unknown[] | undefined => (Array.isArray(v) ? v : undefined);

/**
 * `GET /users/{id}/posts` answers with TWO views of the same page, each holding what the other lacks:
 *  - `data.feed.profile_grid_items[].media`: in true profile-grid order (pinned first, then newest first), with the
 *    media files (`image_versions2`, `video_versions`) but no caption, shortcode or counts;
 *  - `data.posts`: a map keyed `<pk>_<owner>` with caption, shortcode (`code`), like/comment counts and the
 *    carousel children (with their own video files), but no media files for the post itself.
 * This joins them per post, in grid order, into objects the shared `normalizePost` reads. Returns null when the
 * answer has neither view, i.e. when it isn't the shape described above.
 */
export function herascrapePostEntries(body: unknown): unknown[] | null {
  const data = asObj(asObj(body)?.data);
  const posts = asObj(data?.posts);
  const grid = asArr(asObj(data?.feed)?.profile_grid_items);
  if (!posts && !grid) return null;

  const metaOf = (media: Obj): Obj | undefined => {
    if (!posts) return undefined;
    const byId = typeof media.id === "string" ? asObj(posts[media.id]) : undefined;
    return byId ?? Object.values(posts).map(asObj).find((p) => p && p.pk !== undefined && String(p.pk) === String(media.pk));
  };

  if (!grid) return Object.values(posts ?? {});

  const entries: unknown[] = [];
  for (const item of grid) {
    const media = asObj(asObj(item)?.media);
    if (!media) continue;
    const meta = metaOf(media);
    entries.push({
      ...meta,
      pk: media.pk ?? meta?.pk,
      id: media.id ?? meta?.id,
      product_type: media.product_type ?? meta?.product_type,
      taken_at: media.taken_at ?? meta?.taken_at,
      image_versions2: media.image_versions2,
      video_versions: media.video_versions,
      // Prefer the children that carry their video files; the grid's own list only has still images.
      carousel_media: asArr(meta?.carousel_media) ?? asArr(media.carouselMedia) ?? asArr(media.carousel_media),
    });
  }
  return entries;
}

/**
 * `GET /highlights/{id}` is only the list of story items; the highlight's title travels on each item as
 * `highlights_info.added_to[{reel_id, title}]`. Takes the entry for this highlight, or the first one there is.
 */
export function herascrapeHighlightTitle(items: unknown[], highlightId: string): string {
  let first = "";
  for (const item of items) {
    for (const entry of asArr(asObj(asObj(item)?.highlights_info)?.added_to) ?? []) {
      const e = asObj(entry);
      const title = typeof e?.title === "string" ? e.title : "";
      if (!title) continue;
      if (typeof e?.reel_id === "string" && e.reel_id.replace(/^highlight:/, "") === highlightId) return title;
      first ||= title;
    }
  }
  return first;
}
