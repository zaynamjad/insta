// Works out which photo or video file the Download button should open on the website. Plain data in, plain data
// out, so it can be unit tested; download-buttons.js does the page work around it. Loaded as a classic content
// script before that file, in the extension's own (isolated) side of instagram.com, where it defines `InstaViewMedia`.
globalThis.InstaViewMedia = (() => {
  // Instagram serves photos and videos from these, and the button hands on nothing from anywhere else.
  const MEDIA_HOSTS = ["cdninstagram.com", "fbcdn.net"];
  // A response or embedded data block is only worth reading if it describes media.
  const MARKERS = /"(?:video_versions|image_versions2|display_url|video_url|display_resources)"/;
  const DIGITS = /^\d+$/;
  const SHORTCODE = /^[A-Za-z0-9_-]{5,64}$/;
  const USERNAME = /^[A-Za-z0-9._]{1,30}$/;
  const POSTS = new Set(["p", "reel", "reels", "tv"]);
  const EXTENSIONS = new Set(["mp4", "mov", "jpg", "jpeg", "png", "webp", "heic", "gif"]);
  // Remembered items per kind before the oldest are forgotten; a long scroll through the feed stays bounded.
  const LIMIT = 4000;
  // Objects read per response at most, so an unexpected huge one can't stall the page.
  const BUDGET = 400000;

  function cdnUrl(value) {
    if (typeof value !== "string" || !value) return null;
    try {
      const url = new URL(value);
      const host = url.hostname.toLowerCase();
      return url.protocol === "https:" && MEDIA_HOSTS.some((h) => host === h || host.endsWith(`.${h}`)) ? url.href : null;
    } catch {
      return null;
    }
  }

  /** The file name in a media address, e.g. "123_456_n.jpg". The same photo keeps it at every size. */
  function fileOf(value) {
    try {
      const name = new URL(value).pathname.split("/").pop();
      return name ? name.toLowerCase() : null;
    } catch {
      return null;
    }
  }

  function extensionOf(value) {
    const match = /\.([a-z0-9]{2,4})$/.exec(fileOf(value) ?? "");
    if (!match || !EXTENSIONS.has(match[1])) return null;
    return match[1] === "jpeg" ? "jpg" : match[1];
  }

  /** Every address in an <img> srcset. */
  function srcsetUrls(srcset) {
    return String(srcset ?? "")
      .split(/,\s+/)
      .map((part) => part.trim().split(/\s+/))
      .filter(([url]) => url)
      .map(([url, descriptor = ""]) => ({ url, size: parseFloat(descriptor) || 0 }));
  }

  /** The biggest Instagram-hosted picture an <img> offers. */
  function bestFromSrcset(srcset, fallback) {
    let best = null;
    let size = -1;
    for (const { url, size: candidate } of srcsetUrls(srcset)) {
      if (cdnUrl(url) && candidate > size) {
        best = cdnUrl(url);
        size = candidate;
      }
    }
    return best ?? cdnUrl(fallback);
  }

  /** The JSON values in a response: plain JSON, JSON behind "for (;;);", or one value per line. */
  function parsePayload(text) {
    if (typeof text !== "string" || !MARKERS.test(text)) return [];
    const body = text.replace(/^\s*for\s*\(\s*;\s*;\s*\)\s*;/, "");
    try {
      return [JSON.parse(body)];
    } catch {
      const values = [];
      for (const line of body.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          values.push(JSON.parse(line));
        } catch {
          // A line that isn't JSON (or a cut-off one) is skipped.
        }
      }
      return values;
    }
  }

  function largest(list, urlKey, widthKey, heightKey) {
    let best = null;
    let area = -1;
    for (const item of Array.isArray(list) ? list : []) {
      const url = cdnUrl(item?.[urlKey]);
      const size = (Number(item?.[widthKey]) || 0) * (Number(item?.[heightKey]) || 0);
      if (url && size > area) {
        best = url;
        area = size;
      }
    }
    return best;
  }

  // Instagram describes media in two ways: the current one (video_versions, image_versions2) and an older one
  // (video_url, display_url, display_resources, video_resources) that some pages still use.
  const videoOf = (o) => largest(o.video_versions, "url", "width", "height") ?? largest(o.video_resources, "src", "config_width", "config_height") ?? cdnUrl(o.video_url);
  const imageOf = (o) => largest(o.image_versions2?.candidates, "url", "width", "height") ?? largest(o.display_resources, "src", "config_width", "config_height") ?? cdnUrl(o.display_url);
  const isMedia = (o) => Boolean(o && typeof o === "object" && (o.video_versions || o.image_versions2 || o.display_url || o.video_url || o.display_resources));

  function urlsOf(o) {
    const lists = [
      [o.video_versions, "url"],
      [o.image_versions2?.candidates, "url"],
      [o.display_resources, "src"],
      [o.video_resources, "src"],
    ];
    const urls = [o.video_url, o.display_url];
    for (const [list, key] of lists) for (const item of Array.isArray(list) ? list : []) urls.push(item?.[key]);
    return urls.map(cdnUrl).filter(Boolean);
  }

  // Media ids are long numbers, sent as text because they don't fit in a JavaScript number. A story's "id" is
  // "<media id>_<owner id>".
  function idOf(o) {
    for (const value of [o.pk, o.id]) {
      if (typeof value === "string") {
        const head = value.split("_")[0];
        if (DIGITS.test(head)) return head;
      }
      if (Number.isSafeInteger(value) && value > 0) return String(value);
    }
    return null;
  }

  function codeOf(o) {
    const code = o.code ?? o.shortcode;
    return typeof code === "string" && SHORTCODE.test(code) ? code : null;
  }

  function usernameOf(o) {
    const name = o.user?.username ?? o.owner?.username;
    return typeof name === "string" && USERNAME.test(name) ? name.toLowerCase() : null;
  }

  function childrenOf(o) {
    if (Array.isArray(o.carousel_media)) return o.carousel_media;
    if (Array.isArray(o.edge_sidecar_to_children?.edges)) return o.edge_sidecar_to_children.edges.map((edge) => edge?.node);
    return [];
  }

  function reelIdOf(o) {
    const id = String(o.id ?? o.pk ?? "").replace(/^highlight:/, "");
    return DIGITS.test(id) ? id : null;
  }

  /**
   * The media described in some JSON values: every post, carousel slide, story and highlight item with a photo or
   * video, and every set of stories ("reel") with its items in order.
   */
  function extract(values) {
    const records = [];
    const reels = [];
    const made = new Map();

    function make(o, parent = null, position = null, reel = null) {
      if (made.has(o)) return made.get(o);
      const kids = childrenOf(o);
      const video = videoOf(o);
      const image = imageOf(o);
      if (!video && !image && !kids.some(isMedia)) {
        made.set(o, null);
        return null;
      }
      const record = {
        pk: idOf(o),
        code: codeOf(o),
        username: usernameOf(o) ?? parent?.username ?? reel?.username ?? null,
        video,
        image,
        duration: Number.isFinite(o.video_duration) ? o.video_duration : null,
        files: [...new Set(urlsOf(o).map(fileOf).filter(Boolean))],
        children: [],
        parent,
        position,
      };
      made.set(o, record);
      records.push(record);
      kids.forEach((kid, i) => {
        const child = isMedia(kid) ? make(kid, record, i + 1) : null;
        if (child) record.children.push(child);
      });
      return record;
    }

    const stack = [...values];
    let budget = BUDGET;
    while (stack.length && budget-- > 0) {
      const value = stack.pop();
      if (!value || typeof value !== "object") continue;
      if (Array.isArray(value)) {
        for (let i = value.length - 1; i >= 0; i--) stack.push(value[i]);
        continue;
      }
      if (Array.isArray(value.items) && value.items.some(isMedia)) {
        const reel = { id: reelIdOf(value), username: usernameOf(value), records: [] };
        for (const item of value.items) {
          const record = isMedia(item) ? make(item, null, null, reel) : null;
          if (record) reel.records.push(record);
        }
        reels.push(reel);
      }
      make(value);
      for (const key of Object.keys(value)) {
        const child = value[key];
        if (child && typeof child === "object") stack.push(child);
      }
    }
    return { records, reels };
  }

  function remember(map, key, value) {
    map.delete(key);
    map.set(key, value);
    if (map.size > LIMIT) map.delete(map.keys().next().value);
  }

  /** Everything seen so far on this page, looked up by media id, post code, file name or story owner. */
  class Library {
    constructor() {
      this.byPk = new Map();
      this.byCode = new Map();
      this.byFile = new Map();
      this.reels = new Map();
    }

    /** Reads a response or an embedded data block. Returns how many media items it described. */
    add(text) {
      const { records, reels } = extract(parsePayload(text));
      for (const record of records) {
        // The same item can arrive again with fewer details (in the story tray, for example): keep what was known.
        const old = (record.pk && this.byPk.get(record.pk)) || (record.code && this.byCode.get(record.code)) || null;
        if (old && old !== record) {
          record.video ??= old.video;
          record.image ??= old.image;
          record.username ??= old.username;
          record.duration ??= old.duration;
          if (!record.children.length) record.children = old.children;
        }
        if (record.pk) remember(this.byPk, record.pk, record);
        if (record.code) remember(this.byCode, record.code, record);
        for (const file of record.files) remember(this.byFile, file, record);
      }
      for (const reel of reels) {
        if (reel.id) remember(this.reels, reel.id, reel);
        if (reel.username) remember(this.reels, `@${reel.username}`, reel);
      }
      return records.length;
    }
  }

  /** The post code in a link such as /p/CODE/, /reel/CODE/ or /username/p/CODE/. */
  function codeFromHref(href) {
    try {
      const parts = new URL(href, "https://www.instagram.com/").pathname.split("/").filter(Boolean);
      const at = parts.findIndex((part) => POSTS.has(part));
      return at >= 0 && at <= 1 && SHORTCODE.test(parts[at + 1] ?? "") ? parts[at + 1] : null;
    } catch {
      return null;
    }
  }

  /** What an instagram.com page shows, from its address; null where the button has no business. */
  function pageOf(href) {
    let url;
    try {
      url = new URL(href);
    } catch {
      return null;
    }
    const parts = url.pathname.split("/").filter(Boolean);
    if (!parts.length) return { kind: "feed" };
    const [first, second, third] = parts;
    if (first === "stories") {
      if (second === "highlights") return DIGITS.test(third ?? "") ? { kind: "highlight", reel: third } : null;
      if (!second || !USERNAME.test(second)) return null;
      return { kind: "story", username: second.toLowerCase(), pk: DIGITS.test(third ?? "") ? third : null };
    }
    const code = codeFromHref(url.href);
    // Instagram adds ?img_index=N (counting from 1) to a post's address as you move through its slides.
    if (code) return { kind: "post", code, index: Number.parseInt(url.searchParams.get("img_index") ?? "", 10) || null };
    if (first === "reels" && !second) return { kind: "reels" };
    return null;
  }

  // Which item of several is the one playing, judged by its length; null unless one clearly fits.
  function closest(pool, duration) {
    if (pool.length === 1) return pool[0];
    if (!Number.isFinite(duration)) return null;
    const ranked = pool
      .filter((record) => Number.isFinite(record.duration))
      .map((record) => [Math.abs(record.duration - duration), record])
      .sort((a, b) => a[0] - b[0]);
    if (!ranked.length || ranked[0][0] > 1) return null;
    if (ranked[1] && ranked[1][0] - ranked[0][0] < 0.25) return null;
    return ranked[0][1];
  }

  // The slide of a carousel that is on screen.
  function pick(record, { isVideo, files, duration, index }) {
    if (!record.children.length) return record;
    const kids = record.children;
    const shown = kids.find((kid) => kid.files.some((file) => files.includes(file)));
    if (shown) return shown;
    const at = index ? kids.find((kid) => kid.position === index) : null;
    if (at && (!isVideo || at.video)) return at;
    const pool = isVideo ? kids.filter((kid) => kid.video) : kids;
    if (pool.length === 1) return pool[0];
    return isVideo ? closest(pool, duration) : null;
  }

  function filenameFor(record, page, url, articleCode) {
    const owner = record?.username ?? record?.parent?.username ?? (page?.kind === "story" ? page.username : null) ?? "instagram";
    const id = record?.parent
      ? `${record.parent.code ?? record.parent.pk ?? "post"}_${record.position}`
      : (record?.code ?? record?.pk ?? articleCode ?? (page?.kind === "post" ? page.code : null) ?? fileOf(url)?.replace(/\.[^.]*$/, "").slice(0, 60));
    const extension = extensionOf(url) ?? (record?.video === url ? "mp4" : "jpg");
    return `${[owner, id].filter(Boolean).join("_")}.${extension}`.replace(/[^A-Za-z0-9._-]+/g, "_");
  }

  // What to search for on the website when the file itself can't be found here.
  function viewQuery(page, articleCode) {
    if (articleCode) return `https://www.instagram.com/p/${articleCode}/`;
    if (page?.kind === "post") return `https://www.instagram.com/p/${page.code}/`;
    if (page?.kind === "story") return page.username;
    if (page?.kind === "highlight") return `https://www.instagram.com/stories/highlights/${page.reel}/`;
    return null;
  }

  /**
   * What the button on one photo or video should do: `{ url, kind, filename }` for a file ("video" or "image"),
   * `{ view }` to open the website with that search instead, or null when there is nothing to offer.
   *
   * `files` are the file names the element shows (its own picture, a video's cover); `src` is its own address.
   */
  function resolve(library, { page = null, isVideo = false, files = [], duration = Number.NaN, articleCode = null, src = null } = {}) {
    let record = files.map((file) => library.byFile.get(file)).find(Boolean) ?? null;
    if (!record && isVideo) {
      // A playing video's address is usually internal to the page ("blob:"), so find it from what is around it.
      if (page?.kind === "story" && page.pk) record = library.byPk.get(page.pk) ?? null;
      const code = articleCode ?? (page?.kind === "post" ? page.code : null);
      if (!record && code) record = library.byCode.get(code) ?? null;
    }
    if (record) {
      const index = page?.kind === "post" && record.code === page.code ? page.index : null;
      record = pick(record, { isVideo, files, duration, index });
    }
    if (!record && isVideo && (page?.kind === "story" || page?.kind === "highlight")) {
      const reel = library.reels.get(page.kind === "story" ? `@${page.username}` : page.reel);
      record = closest(reel?.records.filter((item) => item.video) ?? [], duration);
    }
    // A photo that is a video's cover stands for the video.
    const url = (record && (isVideo ? record.video : (record.video ?? record.image))) ?? cdnUrl(src);
    if (url) return { url, kind: isVideo || url === record?.video ? "video" : "image", filename: filenameFor(record, page, url, articleCode) };
    const view = viewQuery(page, articleCode);
    return view ? { view } : null;
  }

  return { Library, bestFromSrcset, cdnUrl, codeFromHref, extract, fileOf, pageOf, parsePayload, resolve, srcsetUrls };
})();
