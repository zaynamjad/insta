import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SITE_URL as EXTENSION_SITE_URL, buildViewUrl, parseInput, parseInstagramUrl } from "../../../../extension/src/lib.js";
import { readDeepLinkQuery } from "../deep-link";
import { extractHighlightUrl, extractPostShortcode } from "../post-url";
import { validateUsername } from "../validation";
import { SITE_URL } from "@/lib/site";

const ROOT = path.resolve(__dirname, "../../../../extension");
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");

describe("what the extension understands", () => {
  it.each([
    ["nasa", "nasa"],
    ["  @NatGeo ", "natgeo"],
    ["instagram.com/nasa", "nasa"],
    ["https://www.instagram.com/nasa/?hl=en", "nasa"],
    ["https://instagram.com/nasa/reels/", "nasa"],
    ["https://www.instagram.com/stories/nasa/3712345678901234567/", "nasa"],
  ])("a profile: %s", (input, name) => {
    expect(parseInput(input)).toMatchObject({ type: "profile", query: name, label: `@${name}` });
  });

  it.each([
    ["https://www.instagram.com/p/DfdAEEIA6oP/?igsh=x", "https://www.instagram.com/p/DfdAEEIA6oP/"],
    ["https://www.instagram.com/reel/DfdAEEIA6oP/", "https://www.instagram.com/reel/DfdAEEIA6oP/"],
    ["https://www.instagram.com/reels/DfdAEEIA6oP/", "https://www.instagram.com/reel/DfdAEEIA6oP/"],
    ["https://www.instagram.com/tv/DfdAEEIA6oP/", "https://www.instagram.com/reel/DfdAEEIA6oP/"],
    ["https://www.instagram.com/nasa/p/DfdAEEIA6oP/", "https://www.instagram.com/p/DfdAEEIA6oP/"],
    ["instagram.com/nasa/reel/DfdAEEIA6oP", "https://www.instagram.com/reel/DfdAEEIA6oP/"],
  ])("a post or reel: %s", (input, url) => {
    expect(parseInput(input)).toMatchObject({ type: "post", query: url });
  });

  it("a highlight", () => {
    expect(parseInput("https://www.instagram.com/stories/highlights/18023864549864045/?x=1")).toMatchObject({
      type: "highlight",
      query: "https://www.instagram.com/stories/highlights/18023864549864045/",
    });
  });

  it.each([
    "",
    "   ",
    "two words",
    "a..b",
    "x".repeat(31),
    "explore",
    "https://www.instagram.com/",
    "https://www.instagram.com/explore/",
    "https://www.instagram.com/accounts/login/",
    "https://www.instagram.com/direct/inbox/",
    "https://www.instagram.com/stories/highlights/abc/",
    "https://evil.example/nasa",
    "https://instagram.com.evil.example/nasa",
    "https://notinstagram.com/nasa",
    "javascript:alert(1)//instagram.com/nasa",
  ])("rejects %j", (input) => {
    expect(parseInput(input)).toBeNull();
  });

  it("parseInstagramUrl only reads web addresses on instagram.com", () => {
    expect(parseInstagramUrl("not a url")).toBeNull();
    expect(parseInstagramUrl(undefined as unknown as string)).toBeNull();
    expect(parseInstagramUrl("ftp://instagram.com/nasa")).toBeNull();
    expect(parseInstagramUrl("https://www.instagram.com/nasa/")).toMatchObject({ query: "nasa" });
  });
});

describe("the extension and the website agree", () => {
  it("both point at the same site", () => {
    expect(EXTENSION_SITE_URL).toBe(`${SITE_URL}/`);
  });

  it.each(["nasa", "https://www.instagram.com/p/DfdAEEIA6oP/", "https://www.instagram.com/reel/DfdAEEIA6oP/", "https://www.instagram.com/stories/highlights/18023864549864045/"])(
    "a search for %s survives the trip through the address and is understood by the site",
    (input) => {
      const target = parseInput(input)!;
      const url = new URL(buildViewUrl(target.query));
      expect(url.origin).toBe(SITE_URL);
      // The search is in the fragment only: nothing the server would log.
      expect(url.search).toBe("?utm_source=extension");
      const query = readDeepLinkQuery(url.hash)!;
      expect(query).toBe(target.query);
      // The same checks the search box runs, in the same order.
      const highlight = extractHighlightUrl(query);
      const shortcode = highlight ? null : extractPostShortcode(query);
      if (target.type === "highlight") expect(highlight).toBe(target.query);
      else if (target.type === "post") expect(shortcode).toBe("DfdAEEIA6oP");
      else expect(validateUsername(query)).toMatchObject({ valid: true, normalized: "nasa" });
    },
  );
});

describe("readDeepLinkQuery", () => {
  it("reads only a `#q=` fragment", () => {
    expect(readDeepLinkQuery("#q=nasa")).toBe("nasa");
    expect(readDeepLinkQuery("#q=%20nasa%20")).toBe("nasa");
    for (const hash of ["", "#", "#search", "#q", "#qq=nasa", "q=nasa"]) expect(readDeepLinkQuery(hash)).toBeNull();
  });

  it("ignores an empty, oversized or badly encoded query", () => {
    expect(readDeepLinkQuery("#q=")).toBeNull();
    expect(readDeepLinkQuery("#q=%20%20")).toBeNull();
    expect(readDeepLinkQuery(`#q=${"a".repeat(301)}`)).toBeNull();
    expect(readDeepLinkQuery("#q=%E0%A4%A")).toBeNull();
  });
});

describe("the package Chrome will load", () => {
  const manifest = JSON.parse(read("manifest.json"));
  const messages = JSON.parse(read("_locales/en/messages.json"));

  it("is Manifest V3 with only the permissions it needs, and scripts on instagram.com only", () => {
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.permissions).toEqual(["activeTab", "contextMenus", "storage"]);
    for (const key of ["host_permissions", "optional_host_permissions", "externally_connectable", "web_accessible_resources"]) {
      expect(manifest).not.toHaveProperty(key);
    }
    expect(manifest.content_scripts).toEqual([
      { matches: ["*://*.instagram.com/*"], js: ["src/seen-blocker.js", "src/media-capture.js"], run_at: "document_start", world: "MAIN" },
      { matches: ["*://*.instagram.com/*"], js: ["src/seen-setting.js", "src/media.js", "src/favicon.js", "src/download-buttons.js"], run_at: "document_start" },
    ]);
  });

  it("every file it names exists, and each icon has the size it claims", () => {
    const icons: [string, string][] = [...Object.entries<string>(manifest.icons), ...Object.entries<string>(manifest.action.default_icon)];
    for (const [size, file] of icons) {
      const png = readFileSync(path.join(ROOT, file));
      expect(png.subarray(1, 4).toString()).toBe("PNG");
      expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([Number(size), Number(size)]);
    }
    const scripts: string[] = manifest.content_scripts.flatMap((entry: { js: string[] }) => entry.js);
    for (const file of [manifest.action.default_popup, manifest.background.service_worker, "popup/popup.js", "popup/popup.css", "src/lib.js", ...scripts]) {
      expect(existsSync(path.join(ROOT, file))).toBe(true);
    }
  });

  it("every translated string it asks for exists, and the store limits are respected", () => {
    const sources = ["manifest.json", "popup/popup.html", "popup/popup.js", "src/background.js", "src/download-buttons.js"].map(read).join("\n");
    const used = new Set([
      ...[...sources.matchAll(/__MSG_(\w+)__/g)].map((m) => m[1]),
      ...[...sources.matchAll(/data-i18n="(\w+)"/g)].map((m) => m[1]),
      ...[...sources.matchAll(/getMessage\("(\w+)"/g)].map((m) => m[1]),
      ...[...sources.matchAll(/\btext\("(\w+)"/g)].map((m) => m[1]),
    ]);
    expect(used).toContain("downloadOpened");
    expect(used.size).toBeGreaterThan(5);
    for (const key of used) expect(messages, key).toHaveProperty(key);
    expect(messages.name.message.length).toBeLessThanOrEqual(75);
    expect(messages.description.message.length).toBeLessThanOrEqual(132);
    // Chrome recommends at most 12 characters for the short name.
    expect(messages.brand.message).toBe("Insta View Stories");
    expect(messages.name.message.startsWith(messages.brand.message)).toBe(true);
    // The extension carries the website's name on purpose (see the README, "The name"), so "Insta" is allowed; the other
    // names Instagram asks apps to keep out of theirs ("Instagram", "IG", "Gram") are not. "Instagram" may appear in the
    // description ("for Instagram").
    for (const key of ["name", "shortName", "brand"]) expect(messages[key].message, key).not.toMatch(/instagram|\bIG\b|gram/i);
    expect(messages.shortName.message.length).toBeLessThanOrEqual(12);
  });

  it("runs no remote code and talks to no server of its own", () => {
    const code = ["popup/popup.html", "popup/popup.js", "src/background.js", "src/lib.js"].map(read).join("\n");
    expect(code).not.toMatch(/\beval\(|new Function|<script[^>]+src="https?:|fetch\(|XMLHttpRequest|sendBeacon/);
    // The instagram.com scripts wrap the page's own requests, so they name fetch, but have no address to call. The
    // only address they write is instagram.com's, as a search for the website.
    const injected = ["src/seen-blocker.js", "src/seen-setting.js", "src/media-capture.js", "src/media.js", "src/favicon.js", "src/download-buttons.js"]
      .map(read)
      .join("\n")
      .replaceAll("https://www.instagram.com/", "");
    expect(injected).not.toMatch(/\beval\(|new Function|https?:\/\/|sendBeacon|WebSocket|new XMLHttpRequest/);
    expect(read("src/download-buttons.js")).not.toMatch(/\bfetch\(/);
  });
});

describe("the favicon in the Download button", () => {
  const manifest = JSON.parse(read("manifest.json"));
  const scope: { InstaViewFavicon?: string } = {};
  new Function("globalThis", read("src/favicon.js"))(scope);
  const png = Buffer.from(scope.InstaViewFavicon ?? "", "base64");

  it("is a small 64 x 64 PNG with transparency, loaded before the script that draws it", () => {
    expect(png.subarray(1, 4).toString()).toBe("PNG");
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([64, 64]);
    expect(png.includes("tRNS") || png[25] === 6).toBe(true);
    expect(png.length).toBeLessThan(20_000);
    const scripts: string[] = manifest.content_scripts.flatMap((entry: { js: string[] }) => entry.js);
    expect(scripts.indexOf("src/favicon.js")).toBeGreaterThan(-1);
    expect(scripts.indexOf("src/favicon.js")).toBeLessThan(scripts.indexOf("src/download-buttons.js"));
  });

  it("is drawn on a canvas, not loaded as a picture, so the page's content security policy can't stop it", () => {
    const buttons = read("src/download-buttons.js");
    expect(buttons).toContain("createImageBitmap");
    expect(buttons).toContain("InstaViewFavicon");
    expect(buttons).not.toMatch(/data:image|chrome\.runtime\.getURL|new Image\(|<img/);
  });
});

describe("the right-click menu", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("creates one item for Instagram links and one for Instagram pages, and opens the matching search", async () => {
    const created: Record<string, unknown>[] = [];
    const opened: string[] = [];
    let onInstalled: () => void = () => {};
    let onClicked: (info: Record<string, string>) => void = () => {};
    vi.stubGlobal("chrome", {
      runtime: { onInstalled: { addListener: (fn: () => void) => (onInstalled = fn) }, onMessage: { addListener() {} } },
      i18n: { getMessage: (key: string) => key },
      contextMenus: {
        removeAll: (done: () => void) => done(),
        create: (item: Record<string, unknown>) => created.push(item),
        onClicked: { addListener: (fn: typeof onClicked) => (onClicked = fn) },
      },
      tabs: { create: ({ url }: { url: string }) => opened.push(url) },
    });
    await import("../../../../extension/src/background.js");

    onInstalled();
    expect(created.map((c) => [c.id, c.contexts])).toEqual([["view-link", ["link"]], ["view-page", ["page"]]]);
    expect(created[0].targetUrlPatterns).toEqual(["*://*.instagram.com/*"]);
    expect(created[1].documentUrlPatterns).toEqual(["*://*.instagram.com/*"]);

    onClicked({ menuItemId: "view-link", linkUrl: "https://www.instagram.com/nasa/", pageUrl: "https://www.instagram.com/" });
    onClicked({ menuItemId: "view-page", pageUrl: "https://www.instagram.com/natgeo/" });
    onClicked({ menuItemId: "view-page", pageUrl: "https://www.instagram.com/" });
    expect(opened).toEqual([buildViewUrl("nasa"), buildViewUrl("natgeo"), EXTENSION_SITE_URL]);
  });
});
