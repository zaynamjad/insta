import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CAPTURE_DEEP_LINK_SCRIPT, DEEP_LINK_STORE, takeDeepLinkQuery } from "../deep-link";

const ROOT = path.resolve(__dirname, "../../../..");
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");

/** Just enough of `window` for the deep link: the address, and replaceState changing it. */
function fakeWindow(hash: string, search = "?utm_source=extension") {
  const location = { pathname: "/", search, hash };
  const replaceState = vi.fn((_state: unknown, _unused: string, url: string) => {
    location.hash = url.includes("#") ? url.slice(url.indexOf("#")) : "";
  });
  return { location, history: { state: { key: 1 } as unknown, replaceState } } as {
    [DEEP_LINK_STORE]?: string;
    location: typeof location;
    history: { state: unknown; replaceState: typeof replaceState };
  };
}

/** Runs the inline script exactly as the browser would, against the fake window. */
const runCapture = (win: ReturnType<typeof fakeWindow>) =>
  new Function("window", "location", "history", CAPTURE_DEEP_LINK_SCRIPT)(win, win.location, win.history);

describe("the inline script that runs before analytics", () => {
  it("takes the search out of the address, keeping the rest, so later scripts can't read the name", () => {
    const win = fakeWindow("#q=nasa");
    runCapture(win);
    expect(win.location.hash).toBe("");
    expect(win.history.replaceState).toHaveBeenCalledWith({ key: 1 }, "", "/?utm_source=extension");
    expect(win[DEEP_LINK_STORE]).toBe("#q=nasa");
  });

  it("leaves every other address alone", () => {
    for (const hash of ["", "#search", "#qq=nasa"]) {
      const win = fakeWindow(hash);
      runCapture(win);
      expect(win.history.replaceState).not.toHaveBeenCalled();
      expect(win[DEEP_LINK_STORE]).toBeUndefined();
    }
  });

  it("never breaks the page if the browser refuses", () => {
    const win = fakeWindow("#q=nasa");
    win.history.replaceState.mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(() => runCapture(win)).not.toThrow();
  });

  it("is rendered above every analytics script", () => {
    const layout = read("src/app/[locale]/layout.tsx");
    const capture = layout.indexOf("__html: CAPTURE_DEEP_LINK_SCRIPT");
    expect(capture).toBeGreaterThan(0);
    for (const analytics of ["analytics.ahrefs.com", "googletagmanager.com"]) {
      expect(layout.indexOf(analytics), analytics).toBeGreaterThan(capture);
    }
    // No analytics tag may be added to the root layout, which renders before this one.
    expect(read("src/app/layout.tsx")).not.toMatch(/ahrefs\.com\/analytics|googletagmanager/);
  });
});

describe("takeDeepLinkQuery", () => {
  it("hands the captured search to the search box once", () => {
    const win = fakeWindow("#q=https%3A%2F%2Fwww.instagram.com%2Fp%2FDfdAEEIA6oP%2F");
    runCapture(win);
    expect(takeDeepLinkQuery(win)).toBe("https://www.instagram.com/p/DfdAEEIA6oP/");
    expect(takeDeepLinkQuery(win)).toBeNull();
    expect(win[DEEP_LINK_STORE]).toBeUndefined();
  });

  it("also reads a search that arrives in the address without a page load, which wins over an older one", () => {
    const win = fakeWindow("#q=natgeo");
    win[DEEP_LINK_STORE] = "#q=nasa";
    expect(takeDeepLinkQuery(win)).toBe("natgeo");
    expect(win.location.hash).toBe("");
  });

  it("is null with nothing to do, and clears a search it can't use", () => {
    const plain = fakeWindow("#search");
    expect(takeDeepLinkQuery(plain)).toBeNull();
    expect(plain.history.replaceState).not.toHaveBeenCalled();
    const bad = fakeWindow(`#q=${"a".repeat(400)}`);
    expect(takeDeepLinkQuery(bad)).toBeNull();
    expect(bad.location.hash).toBe("");
  });
});

describe("the privacy policy page", () => {
  const page = read("src/app/[locale]/privacy-policy/page.tsx");
  const strings = JSON.parse(read("messages/en.json")).PrivacyPolicyPage as Record<string, string>;

  it("has an English string for everything it shows", () => {
    const keys = [...page.matchAll(/\bt(?:\.rich)?\(\s*"(\w+)"/g)].map((m) => m[1]);
    expect(keys.length).toBeGreaterThan(50);
    for (const key of keys) expect(strings, key).toHaveProperty(key);
  });

  it("covers searches and the browser extension, with the Limited Use statement the Web Store requires", () => {
    expect(page).toContain('t("searchTitle")');
    expect(page).toContain('id="browser-extension"');
    expect(strings.extensionText5).toContain("Chrome Web Store User Data Policy, including the Limited Use requirements");
  });

  it("names every browser the extension is built for", () => {
    for (const browser of ["Chrome", "Microsoft Edge", "Firefox"]) expect(strings.extensionText1).toContain(browser);
  });

  it("names every analytics service the site loads", () => {
    const layout = read("src/app/[locale]/layout.tsx");
    const shown = Object.entries(strings)
      .filter(([key]) => key.startsWith("services"))
      .map(([, value]) => value)
      .join(" ");
    if (layout.includes("googletagmanager")) expect(shown).toContain("Google Analytics");
    if (layout.includes("ahrefs.com")) expect(shown).toContain("Ahrefs");
    for (const name of ["Cloudflare", "Upstash", "FlagCDN"]) expect(shown).toContain(name);
  });

  it("says what the extension may do, matching its permissions", () => {
    const manifest = JSON.parse(read("extension/manifest.json"));
    expect(manifest.permissions).toEqual(["activeTab", "contextMenus", "storage"]);
    expect(strings.extensionText4).toMatch(/does not ask for your Instagram login.*stores only your on\/off choice/);
    // It runs scripts on instagram.com, so the policy has to say what they look at.
    expect(manifest.content_scripts.flatMap((entry: { matches: string[] }) => entry.matches)).toEqual(["*://*.instagram.com/*", "*://*.instagram.com/*"]);
    expect(strings.extensionText2).toMatch(/On instagram\.com.*inside your browser.*requests/);
    // And what the Download button reads, what it sends to the website, and how the file then reaches the visitor.
    expect(strings.extensionText1).toContain("Download button");
    expect(strings.extensionText2).toMatch(/photo and video details.*until you press the button.*download page with the address of that one file/);
    expect(strings.extensionText3).toMatch(/file address is placed after the # sign.*passes through our servers/);
  });
});
