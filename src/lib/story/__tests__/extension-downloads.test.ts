import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildDownloadUrl, buildViewUrl, downloadName, isInstagramPage, mediaUrl } from "../../../../extension/src/lib.js";
import { readMediaLink } from "../media-link";

const ROOT = path.resolve(__dirname, "../../../../extension");
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");

type Rec = {
  pk: string | null;
  code: string | null;
  username: string | null;
  video: string | null;
  image: string | null;
  duration: number | null;
  files: string[];
  children: Rec[];
  parent: Rec | null;
  position: number | null;
};
type Reel = { id: string | null; username: string | null; records: Rec[] };
type Page = { kind: string; username?: string; pk?: string | null; code?: string; index?: number | null; reel?: string } | null;
type Library = { add(text: string): number; byPk: Map<string, Rec>; byCode: Map<string, Rec>; byFile: Map<string, Rec>; reels: Map<string, Reel> };
type Input = { page?: Page; isVideo?: boolean; files?: string[]; duration?: number; articleCode?: string | null; src?: string | null };
type Media = {
  Library: new () => Library;
  bestFromSrcset(srcset: string, fallback?: string): string | null;
  codeFromHref(href: string): string | null;
  extract(values: unknown[]): { records: Rec[]; reels: Reel[] };
  fileOf(value: string): string | null;
  pageOf(href: string): Page;
  parsePayload(text: unknown): unknown[];
  resolve(library: Library, input: Input): { url?: string; kind?: string; filename?: string; view?: string } | null;
};

/** media.js as the content script loads it; it defines InstaViewMedia on the global object it is given. */
function loadMedia(): Media {
  const scope: { InstaViewMedia?: Media } = {};
  new Function("globalThis", read("src/media.js"))(scope);
  return scope.InstaViewMedia!;
}
const media = loadMedia();

const IMG = "https://scontent-lhr8-1.cdninstagram.com/v/t51.2885-15";
const VID = "https://scontent-lhr8-1.cdninstagram.com/o1/v/t16/f2/m69";

// The shapes Instagram's web app receives, trimmed to the fields that matter.
const STORIES = {
  data: {
    xdt_api__v1__feed__reels_media__connection: {
      edges: [
        {
          node: {
            id: "528817151",
            user: { pk: "528817151", username: "NASA" },
            items: [
              {
                pk: "3700000000000000001",
                id: "3700000000000000001_528817151",
                media_type: 2,
                video_duration: 12.4,
                image_versions2: {
                  candidates: [
                    { url: `${IMG}/story1_n.jpg?stp=dst-jpg_e35_p640x640`, width: 640, height: 1136 },
                    { url: `${IMG}/story1_n.jpg?stp=dst-jpg_e35`, width: 1080, height: 1920 },
                  ],
                },
                video_versions: [
                  { url: `${VID}/story1_low.mp4?efg=1`, width: 480, height: 852 },
                  { url: `${VID}/story1_hd.mp4?efg=2`, width: 720, height: 1280 },
                ],
              },
              { pk: "3700000000000000002", id: "3700000000000000002_528817151", media_type: 1, image_versions2: { candidates: [{ url: `${IMG}/story2_n.jpg`, width: 1080, height: 1920 }] } },
              {
                pk: "3700000000000000003",
                id: "3700000000000000003_528817151",
                media_type: 2,
                video_duration: 5,
                image_versions2: { candidates: [{ url: `${IMG}/story3_n.jpg`, width: 1080, height: 1920 }] },
                video_versions: [{ url: `${VID}/story3.mp4`, width: 720, height: 1280 }],
              },
            ],
          },
        },
      ],
    },
  },
  extensions: { is_final: true },
};

const CAROUSEL = {
  data: {
    xdt_api__v1__media__shortcode__web_info: {
      items: [
        {
          code: "DfdAEEIA6oP",
          pk: "3600000000000000000",
          media_type: 8,
          user: { username: "natgeo" },
          carousel_media: [
            { pk: "3600000000000000011", media_type: 1, image_versions2: { candidates: [{ url: `${IMG}/slide1_n.jpg`, width: 1080, height: 1350 }] } },
            {
              pk: "3600000000000000012",
              media_type: 2,
              video_duration: 30.2,
              image_versions2: { candidates: [{ url: `${IMG}/slide2cover_n.jpg`, width: 1080, height: 1350 }] },
              video_versions: [{ url: `${VID}/slide2.mp4`, width: 1080, height: 1350 }],
            },
            {
              pk: "3600000000000000013",
              media_type: 2,
              video_duration: 8,
              image_versions2: { candidates: [{ url: `${IMG}/slide3cover_n.jpg`, width: 1080, height: 1350 }] },
              video_versions: [{ url: `${VID}/slide3.mp4`, width: 1080, height: 1350 }],
            },
          ],
        },
      ],
    },
  },
};

const LEGACY = {
  graphql: {
    shortcode_media: {
      shortcode: "CoLdOldOne1",
      id: "2900000000000000000",
      owner: { username: "nasa" },
      is_video: true,
      display_url: `${IMG}/old_n.jpg`,
      display_resources: [
        { src: `${IMG}/old_n.jpg?stp=s640x640`, config_width: 640, config_height: 640 },
        { src: `${IMG}/old_n.jpg`, config_width: 1080, config_height: 1080 },
      ],
      video_url: `${VID}/old.mp4`,
    },
  },
};

const library = (...payloads: unknown[]) => {
  const lib = new media.Library();
  for (const payload of payloads) lib.add(typeof payload === "string" ? payload : JSON.stringify(payload));
  return lib;
};

describe("reading Instagram's responses", () => {
  it("reads plain JSON, JSON behind for (;;);, and one value per line", () => {
    const one = JSON.stringify(CAROUSEL);
    expect(media.parsePayload(one)).toHaveLength(1);
    expect(media.parsePayload(`for (;;);${one}`)).toHaveLength(1);
    expect(media.parsePayload(`${one}\r\n${JSON.stringify(STORIES)}\r\n{"label":"x"`)).toHaveLength(2);
  });

  it("skips anything that doesn't describe media", () => {
    for (const text of ["", "not json", '{"data":{}}', undefined, 42]) expect(media.parsePayload(text)).toEqual([]);
  });

  it("finds each story, its best video and cover, and the set it belongs to", () => {
    const { records, reels } = media.extract(media.parsePayload(JSON.stringify(STORIES)));
    expect(records.map((r) => r.pk)).toEqual(["3700000000000000001", "3700000000000000002", "3700000000000000003"]);
    expect(records[0]).toMatchObject({
      username: "nasa",
      video: `${VID}/story1_hd.mp4?efg=2`,
      image: `${IMG}/story1_n.jpg?stp=dst-jpg_e35`,
      duration: 12.4,
    });
    expect(records[0].files).toEqual(["story1_low.mp4", "story1_hd.mp4", "story1_n.jpg"]);
    expect(records[1]).toMatchObject({ video: null, image: `${IMG}/story2_n.jpg` });
    expect(reels).toHaveLength(1);
    expect(reels[0]).toMatchObject({ id: "528817151", username: "nasa" });
    expect(reels[0].records).toEqual(records);
  });

  it("finds a carousel and its slides in order, with the owner passed down", () => {
    const { records } = media.extract(media.parsePayload(JSON.stringify(CAROUSEL)));
    const post = records.find((r) => r.code === "DfdAEEIA6oP")!;
    expect(post.children.map((c) => [c.pk, c.position, c.username, c.video])).toEqual([
      ["3600000000000000011", 1, "natgeo", null],
      ["3600000000000000012", 2, "natgeo", `${VID}/slide2.mp4`],
      ["3600000000000000013", 3, "natgeo", `${VID}/slide3.mp4`],
    ]);
    expect(post.children[1].parent).toBe(post);
  });

  it("reads Instagram's older description of a post", () => {
    const [post] = media.extract(media.parsePayload(JSON.stringify(LEGACY))).records;
    expect(post).toMatchObject({ code: "CoLdOldOne1", pk: "2900000000000000000", username: "nasa", video: `${VID}/old.mp4`, image: `${IMG}/old_n.jpg` });
  });

  it("never trusts a number too long for JavaScript, and takes the id text instead", () => {
    const [item] = media.extract([{ pk: 3700000000000000001, id: "3700000000000000001_1", display_url: `${IMG}/a.jpg` }]).records;
    expect(item.pk).toBe("3700000000000000001");
    expect(media.extract([{ pk: 12345, display_url: `${IMG}/a.jpg` }]).records[0].pk).toBe("12345");
  });

  it("ignores files that aren't on Instagram's servers", () => {
    const { records } = media.extract([{ pk: "1", video_versions: [{ url: "https://evil.example/x.mp4", width: 9, height: 9 }], display_url: "http://scontent.cdninstagram.com/a.jpg" }]);
    expect(records).toEqual([]);
  });

  it("keeps what it knew when an item comes back with fewer details", () => {
    const lib = library(STORIES, { reels_tray: [{ pk: "3700000000000000001", image_versions2: { candidates: [{ url: `${IMG}/tray_n.jpg`, width: 150, height: 150 }] } }] });
    expect(lib.byPk.get("3700000000000000001")).toMatchObject({ video: `${VID}/story1_hd.mp4?efg=2`, username: "nasa", duration: 12.4 });
  });
});

describe("where the page is", () => {
  it.each([
    ["https://www.instagram.com/", { kind: "feed" }],
    ["https://www.instagram.com/stories/NASA/3700000000000000001/", { kind: "story", username: "nasa", pk: "3700000000000000001" }],
    ["https://www.instagram.com/stories/nasa/", { kind: "story", username: "nasa", pk: null }],
    ["https://www.instagram.com/stories/highlights/18023864549864045/", { kind: "highlight", reel: "18023864549864045" }],
    ["https://www.instagram.com/p/DfdAEEIA6oP/?img_index=2", { kind: "post", code: "DfdAEEIA6oP", index: 2 }],
    ["https://www.instagram.com/reel/DfdAEEIA6oP/", { kind: "post", code: "DfdAEEIA6oP", index: null }],
    ["https://www.instagram.com/reels/DfdAEEIA6oP/", { kind: "post", code: "DfdAEEIA6oP", index: null }],
    ["https://www.instagram.com/natgeo/p/DfdAEEIA6oP/", { kind: "post", code: "DfdAEEIA6oP", index: null }],
    ["https://www.instagram.com/reels/", { kind: "reels" }],
  ])("%s", (href, page) => {
    expect(media.pageOf(href)).toEqual(page);
  });

  it.each(["https://www.instagram.com/nasa/", "https://www.instagram.com/explore/", "https://www.instagram.com/direct/inbox/", "https://www.instagram.com/stories/highlights/abc/", "nonsense"])(
    "no buttons on %s",
    (href) => {
      expect(media.pageOf(href)).toBeNull();
    },
  );

  it("reads the post code from a post's own links", () => {
    expect(media.codeFromHref("/p/DfdAEEIA6oP/")).toBe("DfdAEEIA6oP");
    expect(media.codeFromHref("/p/DfdAEEIA6oP/c/18000000000000000/")).toBe("DfdAEEIA6oP");
    expect(media.codeFromHref("/natgeo/reel/DfdAEEIA6oP/")).toBe("DfdAEEIA6oP");
    for (const href of ["/natgeo/", "/explore/tags/p/", "/a/b/p/DfdAEEIA6oP/"]) expect(media.codeFromHref(href)).toBeNull();
  });

  it("takes the biggest Instagram-hosted picture from a srcset", () => {
    const srcset = `${IMG}/a_n.jpg?s=320 320w, ${IMG}/a_n.jpg?s=1080 1080w, https://evil.example/b.jpg 4000w, ${IMG}/a_n.jpg?s=640 640w`;
    expect(media.bestFromSrcset(srcset, `${IMG}/a_n.jpg?s=150`)).toBe(`${IMG}/a_n.jpg?s=1080`);
    expect(media.bestFromSrcset("", `${IMG}/a_n.jpg?s=150`)).toBe(`${IMG}/a_n.jpg?s=150`);
    expect(media.bestFromSrcset("", "data:image/png;base64,AA")).toBeNull();
  });
});

describe("which file a button opens", () => {
  const story = media.pageOf("https://www.instagram.com/stories/nasa/3700000000000000001/");
  const lib = library(STORIES, CAROUSEL, LEGACY);

  it("a story video, from the story id in the address", () => {
    expect(media.resolve(lib, { page: story, isVideo: true, src: "blob:https://www.instagram.com/1" })).toEqual({
      url: `${VID}/story1_hd.mp4?efg=2`,
      kind: "video",
      filename: "nasa_3700000000000000001.mp4",
    });
  });

  it("a story photo, from its own file", () => {
    const page = media.pageOf("https://www.instagram.com/stories/nasa/3700000000000000002/");
    expect(media.resolve(lib, { page, files: ["story2_n.jpg"], src: `${IMG}/story2_n.jpg?small` })).toEqual({ url: `${IMG}/story2_n.jpg`, kind: "image", filename: "nasa_3700000000000000002.jpg" });
  });

  it("a story video still showing its cover picture opens the video", () => {
    expect(media.resolve(lib, { page: story, files: ["story3_n.jpg"] })).toMatchObject({ url: `${VID}/story3.mp4`, kind: "video" });
  });

  it("a story video when the address has no story id, by its length", () => {
    const page = media.pageOf("https://www.instagram.com/stories/nasa/");
    expect(media.resolve(lib, { page, isVideo: true, duration: 5.03 })).toMatchObject({ url: `${VID}/story3.mp4` });
    expect(media.resolve(lib, { page, isVideo: true, duration: Number.NaN })).toEqual({ view: "nasa" });
  });

  it("the carousel slide named in the address", () => {
    const page = media.pageOf("https://www.instagram.com/p/DfdAEEIA6oP/?img_index=3");
    expect(media.resolve(lib, { page, isVideo: true })).toEqual({ url: `${VID}/slide3.mp4`, kind: "video", filename: "natgeo_DfdAEEIA6oP_3.mp4" });
  });

  it("a feed post's video, from the post's own link and the video's length", () => {
    const page = media.pageOf("https://www.instagram.com/");
    expect(media.resolve(lib, { page, isVideo: true, articleCode: "DfdAEEIA6oP", duration: 30.1 })).toMatchObject({ url: `${VID}/slide2.mp4` });
    // Two videos of similar length: no guessing; the website gets the post instead.
    expect(media.resolve(lib, { page, isVideo: true, articleCode: "DfdAEEIA6oP", duration: 19 })).toEqual({ view: "https://www.instagram.com/p/DfdAEEIA6oP/" });
  });

  it("a carousel photo, from its own file", () => {
    const page = media.pageOf("https://www.instagram.com/");
    expect(media.resolve(lib, { page, files: ["slide1_n.jpg"], articleCode: "DfdAEEIA6oP" })).toEqual({ url: `${IMG}/slide1_n.jpg`, kind: "image", filename: "natgeo_DfdAEEIA6oP_1.jpg" });
  });

  it("a video that plays from a real address", () => {
    const page = media.pageOf("https://www.instagram.com/reel/CoLdOldOne1/");
    expect(media.resolve(lib, { page, isVideo: true })).toEqual({ url: `${VID}/old.mp4`, kind: "video", filename: "nasa_CoLdOldOne1.mp4" });
    const unknown = media.pageOf("https://www.instagram.com/reel/UnknownCode1/");
    expect(media.resolve(lib, { page: unknown, isVideo: true, src: `${VID}/direct.mp4?x=1` })).toEqual({ url: `${VID}/direct.mp4?x=1`, kind: "video", filename: "instagram_UnknownCode1.mp4" });
  });

  it("a photo nothing is known about: the picture shown, at its biggest size", () => {
    const page = media.pageOf("https://www.instagram.com/");
    expect(media.resolve(lib, { page, files: ["new_n.jpg"], src: `${IMG}/new_n.jpg?s=1080`, articleCode: "NewPost123" })).toEqual({
      url: `${IMG}/new_n.jpg?s=1080`,
      kind: "image",
      filename: "instagram_NewPost123.jpg",
    });
  });

  it("a video nothing is known about opens the website with that story or post", () => {
    const blob = "blob:https://www.instagram.com/x";
    expect(media.resolve(lib, { page: media.pageOf("https://www.instagram.com/reel/UnknownCode1/"), isVideo: true, src: blob })).toEqual({ view: "https://www.instagram.com/p/UnknownCode1/" });
    expect(media.resolve(lib, { page: media.pageOf("https://www.instagram.com/stories/natgeo/1/"), isVideo: true, src: blob })).toEqual({ view: "natgeo" });
    expect(media.resolve(lib, { page: media.pageOf("https://www.instagram.com/stories/highlights/18023864549864045/"), isVideo: true })).toEqual({
      view: "https://www.instagram.com/stories/highlights/18023864549864045/",
    });
    expect(media.resolve(lib, { page: media.pageOf("https://www.instagram.com/"), isVideo: true, src: blob })).toBeNull();
  });

  it("never offers a file from anywhere but Instagram's servers", () => {
    const page = media.pageOf("https://www.instagram.com/");
    expect(media.resolve(lib, { page, src: "https://evil.example/a.jpg" })).toBeNull();
  });

  it("highlights, by their id", () => {
    const lib2 = library({ data: { reels_media: [{ id: "highlight:18023864549864045", user: { username: "nasa" }, items: STORIES.data.xdt_api__v1__feed__reels_media__connection.edges[0].node.items }] } });
    const page = media.pageOf("https://www.instagram.com/stories/highlights/18023864549864045/");
    expect(media.resolve(lib2, { page, isVideo: true, duration: 12.5 })).toMatchObject({ url: `${VID}/story1_hd.mp4?efg=2` });
  });
});

describe("the page script that passes on Instagram's responses", () => {
  const SAMPLE = JSON.stringify(CAROUSEL);

  function load(body: string) {
    const shared: string[] = [];
    const window = { fetch: vi.fn(async () => new Response(body)) as unknown as typeof fetch };
    const document = { dispatchEvent: (event: CustomEvent) => shared.push(event.detail) };
    class FakeXhr extends EventTarget {
      responseType = "";
      responseText = "";
      open() {}
      send() {
        this.responseText = body;
        this.dispatchEvent(new Event("load"));
      }
    }
    new Function("window", "document", "location", "XMLHttpRequest", read("src/media-capture.js"))(window, document, new URL("https://www.instagram.com/"), FakeXhr);
    return { window, shared, XHR: FakeXhr as unknown as typeof XMLHttpRequest };
  }

  const settle = () => new Promise((done) => setTimeout(done, 0));

  it("hands over a data response that describes media, and the page still gets all of it", async () => {
    const { window, shared } = load(SAMPLE);
    const reply = await window.fetch("/graphql/query", { method: "POST" });
    expect(await reply.text()).toBe(SAMPLE);
    await settle();
    expect(shared).toEqual([SAMPLE]);
    await window.fetch(new Request("https://www.instagram.com/api/v1/feed/reels_tray/"));
    await settle();
    expect(shared).toHaveLength(2);
  });

  it("leaves other requests and other responses alone", async () => {
    const { window, shared } = load(SAMPLE);
    await window.fetch("/static/app.js");
    await window.fetch("https://scontent.cdninstagram.com/v/a.jpg");
    const quiet = load('{"data":{"viewer":{}}}');
    await quiet.window.fetch("/graphql/query");
    await settle();
    expect([...shared, ...quiet.shared]).toEqual([]);
  });

  it("reads XMLHttpRequest responses too, once per request", () => {
    const { XHR, shared } = load(SAMPLE);
    const xhr = new XHR();
    xhr.open("POST", "/api/graphql");
    xhr.send();
    xhr.open("POST", "/api/graphql");
    xhr.send();
    const other = new XHR();
    other.open("GET", "/ajax/bz");
    other.send();
    expect(shared).toEqual([SAMPLE, SAMPLE]);
  });
});

describe("the background's part", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  type Listener = (message: unknown, sender: Record<string, unknown>, reply: (answer: unknown) => void) => boolean;

  async function load() {
    let onMessage: Listener = () => false;
    const tabs: { url: string; index?: number }[] = [];
    // No `downloads` here: the extension no longer has that permission, so touching it would throw.
    vi.stubGlobal("chrome", {
      runtime: { id: "ours", onInstalled: { addListener() {} }, onMessage: { addListener: (fn: Listener) => (onMessage = fn) } },
      contextMenus: { onClicked: { addListener() {} } },
      tabs: { create: (options: { url: string; index?: number }) => tabs.push(options) },
    });
    await import("../../../../extension/src/background.js");
    const ask = (message: unknown, sender: Record<string, unknown> = { id: "ours", url: "https://www.instagram.com/stories/nasa/", tab: { index: 4 } }) => {
      const answers: unknown[] = [];
      const async = onMessage(message, sender, (answer) => answers.push(answer));
      return { async, answers };
    };
    return { ask, tabs };
  }

  it("opens an Instagram file on the website's download page, next to Instagram's tab", async () => {
    const { ask, tabs } = await load();
    expect(ask({ type: "download", url: `${VID}/story1_hd.mp4?efg=2`, kind: "video", filename: "nasa_37.mp4" })).toEqual({ async: false, answers: [{ ok: true }] });
    expect(ask({ type: "download", url: `${IMG}/a_n.jpg`, kind: "image", filename: "../../evil name.exe" }).answers).toEqual([{ ok: true }]);
    expect(tabs).toEqual([
      { url: buildDownloadUrl(`${VID}/story1_hd.mp4?efg=2`, "video", "nasa_37.mp4"), index: 5 },
      { url: buildDownloadUrl(`${IMG}/a_n.jpg`, "image", "evil_name.exe.jpg"), index: 5 },
    ]);
    // What the download page reads back from those addresses.
    expect(tabs.map((tab) => readMediaLink(new URL(tab.url).hash))).toEqual([
      { url: `${VID}/story1_hd.mp4?efg=2`, kind: "video", name: "nasa_37" },
      { url: `${IMG}/a_n.jpg`, kind: "image", name: "evil_name.exe" },
    ]);
  });

  it("refuses files from elsewhere, and requests that aren't from our script on instagram.com", async () => {
    const { ask, tabs } = await load();
    expect(ask({ type: "download", url: "https://evil.example/a.mp4", kind: "video", filename: "a.mp4" }).answers).toEqual([{ ok: false }]);
    expect(ask({ type: "download", url: `${VID}/a.mp4` }, { id: "someone-else", url: "https://www.instagram.com/" }).answers).toEqual([]);
    expect(ask({ type: "download", url: `${VID}/a.mp4` }, { id: "ours", url: "https://evil.example/" }).answers).toEqual([]);
    expect(ask({ type: "view", query: "nasa" }, { id: "ours", url: "https://evil.example/" }).answers).toEqual([]);
    expect(ask({ type: "something-else" }).answers).toEqual([]);
    expect(tabs).toEqual([]);
  });

  it("opens the website with the story or post when the file wasn't found", async () => {
    const { ask, tabs } = await load();
    expect(ask({ type: "view", query: "https://www.instagram.com/p/UnknownCode1/" }).answers).toEqual([{ ok: true }]);
    expect(ask({ type: "view", query: "not a valid name!" }).answers).toEqual([{ ok: false }]);
    expect(tabs).toEqual([{ url: buildViewUrl("https://www.instagram.com/p/UnknownCode1/"), index: 5 }]);
  });
});

describe("address checks shared with the background", () => {
  it("mediaUrl accepts only https files on Instagram's servers", () => {
    expect(mediaUrl(`${VID}/a.mp4`)).toBe(`${VID}/a.mp4`);
    expect(mediaUrl("https://video.xx.fbcdn.net/v/a.mp4")).toBe("https://video.xx.fbcdn.net/v/a.mp4");
    for (const url of ["http://scontent.cdninstagram.com/a.jpg", "https://cdninstagram.com.evil.example/a.jpg", "https://evilcdninstagram.com/a.jpg", "javascript:alert(1)", "", undefined]) {
      expect(mediaUrl(url as string)).toBeNull();
    }
  });

  it("isInstagramPage", () => {
    expect(isInstagramPage("https://www.instagram.com/p/x/")).toBe(true);
    for (const url of ["http://www.instagram.com/", "https://instagram.com.evil.example/", "https://notinstagram.com/", undefined]) expect(isInstagramPage(url as string)).toBe(false);
  });

  it("buildDownloadUrl: the website's download page, with the file only after the #", () => {
    const url = new URL(buildDownloadUrl(`${VID}/a.mp4?efg=x&oh=1`, "video", "nasa_1.mp4")!);
    expect(`${url.origin}${url.pathname}`).toBe("https://instaviewstories.com/download/");
    expect(url.search).toBe("?utm_source=extension");
    expect([...new URLSearchParams(url.hash.slice(1))]).toEqual([
      ["media", `${VID}/a.mp4?efg=x&oh=1`],
      ["kind", "video"],
      ["name", "nasa_1.mp4"],
    ]);
    expect(buildDownloadUrl(`${IMG}/a.jpg`, "anything", "")).toContain("&kind=image&name=instagram.jpg");
    expect(buildDownloadUrl("https://evil.example/a.mp4", "video", "a.mp4")).toBeNull();
    expect(buildDownloadUrl(undefined as unknown as string, "video", "a.mp4")).toBeNull();
  });

  it("downloadName keeps names short, plain and typed", () => {
    expect(downloadName("nasa_123.mp4", `${VID}/a.mp4`)).toBe("nasa_123.mp4");
    expect(downloadName("..\\..\\a b/c.JPEG", `${IMG}/a.jpg`)).toBe("a_b_c.jpeg");
    expect(downloadName("", `${VID}/a.mp4?x=1`)).toBe("instagram.mp4");
    expect(downloadName("x".repeat(300) + ".webp", `${IMG}/a.jpg`)).toBe(`${"x".repeat(90)}.webp`);
  });
});
