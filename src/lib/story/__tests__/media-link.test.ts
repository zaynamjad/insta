import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { SITE_URL as EXTENSION_SITE_URL, buildDownloadUrl } from "../../../../extension/src/lib.js";
import { CAPTURE_DEEP_LINK_SCRIPT, DEEP_LINK_STORE, takeDeepLinkQuery } from "../deep-link";
import { mediaLinkFragment, readMediaLink, takeMediaLink } from "../media-link";

const ROOT = path.resolve(__dirname, "../../../..");
const VIDEO = "https://scontent-lhr8-1.cdninstagram.com/o1/v/t16/f2/m69/AQN_story.mp4?efg=eyJ2&_nc_ht=x&oh=00_AY&oe=6A1B2C3D";
const PHOTO = "https://instagram.flhr8-1.fna.fbcdn.net/v/t51.2885-15/123_n.jpg?stp=dst-jpg_e35&_nc_sid=1";

const hashOf = (address: string) => new URL(address).hash;

function fakeWindow(hash: string) {
  const location = { pathname: "/download/", search: "?utm_source=extension", hash };
  const replaceState = vi.fn((_state: unknown, _unused: string, url: string) => {
    location.hash = url.includes("#") ? url.slice(url.indexOf("#")) : "";
  });
  return { location, history: { state: null as unknown, replaceState } } as {
    [DEEP_LINK_STORE]?: string;
    location: typeof location;
    history: { state: unknown; replaceState: typeof replaceState };
  };
}
const runCapture = (win: ReturnType<typeof fakeWindow>) =>
  new Function("window", "location", "history", CAPTURE_DEEP_LINK_SCRIPT)(win, win.location, win.history);

describe("the link from the extension's Download button", () => {
  it("is read back exactly as the extension wrote it", () => {
    expect(readMediaLink(hashOf(buildDownloadUrl(VIDEO, "video", "nasa_3700000000000000001.mp4")!))).toEqual({
      url: VIDEO,
      kind: "video",
      name: "nasa_3700000000000000001",
    });
    expect(readMediaLink(hashOf(buildDownloadUrl(PHOTO, "image", "natgeo_DfdAEEIA6oP_2.jpg")!))).toEqual({
      url: PHOTO,
      kind: "image",
      name: "natgeo_DfdAEEIA6oP_2",
    });
  });

  it("points at a page that exists, on the site the extension knows", () => {
    expect(new URL(buildDownloadUrl(PHOTO, "image", "a.jpg")!).pathname).toBe("/download/");
    expect(EXTENSION_SITE_URL).toBe("https://instaviewstories.com/");
    expect(existsSync(path.join(ROOT, "src/app/[locale]/download/page.tsx"))).toBe(true);
  });

  it("works out a missing kind from the file's type", () => {
    expect(readMediaLink(`#media=${encodeURIComponent(VIDEO)}`)).toMatchObject({ kind: "video", name: null });
    expect(readMediaLink(`#media=${encodeURIComponent(PHOTO)}&kind=weird`)).toMatchObject({ kind: "image" });
    expect(readMediaLink(`#media=${encodeURIComponent(PHOTO.replace("_n.jpg", ""))}&name=a.mp4`)).toMatchObject({ kind: "video" });
  });

  it("cleans the file name", () => {
    expect(readMediaLink(`#media=${encodeURIComponent(PHOTO)}&name=${encodeURIComponent('../"evil" name;.exe.jpg')}`)?.name).toBe("evil_name_.exe");
  });

  it.each([
    ["no link", ""],
    ["a search", "#q=nasa"],
    ["no file", "#media="],
    ["a file on another site", `#media=${encodeURIComponent("https://evil.example/a.mp4")}`],
    ["a look-alike host", `#media=${encodeURIComponent("https://cdninstagram.com.evil.example/a.mp4")}`],
    ["plain http", `#media=${encodeURIComponent(PHOTO.replace("https:", "http:"))}`],
    ["a script", `#media=${encodeURIComponent("javascript:alert(1)//cdninstagram.com")}`],
    ["an oversized link", `#media=${encodeURIComponent(`${PHOTO}&x=${"a".repeat(4000)}`)}`],
  ])("refuses %s", (_name, hash) => {
    expect(readMediaLink(hash)).toBeNull();
  });

  it("mediaLinkFragment writes what readMediaLink reads (the page keeps it this way across a reload)", () => {
    for (const link of [
      { url: VIDEO, kind: "video" as const, name: "nasa_1" },
      { url: PHOTO, kind: "image" as const, name: null },
    ]) {
      expect(readMediaLink(mediaLinkFragment(link))).toEqual(link);
    }
  });
});

describe("keeping the file's address away from analytics", () => {
  it("the inline script takes a file link out of the address too, and leaves the rest", () => {
    const win = fakeWindow(hashOf(buildDownloadUrl(VIDEO, "video", "nasa_1.mp4")!));
    runCapture(win);
    expect(win.location.hash).toBe("");
    expect(win.history.replaceState).toHaveBeenCalledWith(null, "", "/download/?utm_source=extension");
    expect(readMediaLink(win[DEEP_LINK_STORE]!)).toMatchObject({ url: VIDEO });
    for (const hash of ["#mediax=1", "#med=1", "#top"]) {
      const other = fakeWindow(hash);
      runCapture(other);
      expect(other.history.replaceState).not.toHaveBeenCalled();
    }
  });

  it("the page takes the captured link once", () => {
    const win = fakeWindow(hashOf(buildDownloadUrl(PHOTO, "image", "a.jpg")!));
    runCapture(win);
    expect(takeMediaLink(win)).toMatchObject({ url: PHOTO, kind: "image", name: "a" });
    expect(takeMediaLink(win)).toBeNull();
  });

  it("reads a link that arrives without a page load, and removes it from the address", () => {
    const win = fakeWindow(`#media=${encodeURIComponent(PHOTO)}`);
    expect(takeMediaLink(win)).toMatchObject({ url: PHOTO });
    expect(win.location.hash).toBe("");
  });

  it("a search and a file link never stand in for each other", () => {
    const search = fakeWindow("#q=nasa");
    runCapture(search);
    expect(takeMediaLink(search)).toBeNull();
    const file = fakeWindow(`#media=${encodeURIComponent(PHOTO)}`);
    runCapture(file);
    expect(takeDeepLinkQuery(file)).toBeNull();
  });

  it("the download page uses the shared capture, which renders above the analytics tags", () => {
    const page = readFileSync(path.join(ROOT, "src/components/story-tool/MediaDownload.tsx"), "utf8");
    expect(page).toContain("takeMediaLink(window)");
    const layout = readFileSync(path.join(ROOT, "src/app/[locale]/layout.tsx"), "utf8");
    expect(layout.indexOf("__html: CAPTURE_DEEP_LINK_SCRIPT")).toBeLessThan(layout.indexOf("googletagmanager.com"));
  });
});
