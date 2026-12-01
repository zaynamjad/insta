import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import { FIREFOX_ID, TARGETS, build, manifestFor, zip } from "../../../../scripts/package-extension.mjs";

const SOURCE = path.resolve(__dirname, "../../../../extension");
const base = JSON.parse(readFileSync(path.join(SOURCE, "manifest.json"), "utf8"));
const out = mkdtempSync(path.join(tmpdir(), "ext-pkg-"));
afterAll(() => rmSync(out, { recursive: true, force: true }));

/** Reads a zip back through its central directory, checking every checksum. */
function unzip(archive: Buffer): Map<string, Buffer> {
  const end = archive.length - 22;
  expect(archive.readUInt32LE(end)).toBe(0x06054b50);
  let at = archive.readUInt32LE(end + 16);
  const files = new Map<string, Buffer>();
  for (let i = 0; i < archive.readUInt16LE(end + 10); i++) {
    expect(archive.readUInt32LE(at)).toBe(0x02014b50);
    const crc = archive.readUInt32LE(at + 16);
    const packedSize = archive.readUInt32LE(at + 20);
    const nameLength = archive.readUInt16LE(at + 28);
    const local = archive.readUInt32LE(at + 42);
    const name = archive.subarray(at + 46, at + 46 + nameLength).toString("utf8");
    expect(archive.readUInt32LE(local)).toBe(0x04034b50);
    const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
    const data = zlib.inflateRawSync(archive.subarray(start, start + packedSize));
    expect(zlib.crc32(data), name).toBe(crc);
    files.set(name, data);
    at += 46 + nameLength + archive.readUInt16LE(at + 30) + archive.readUInt16LE(at + 32);
  }
  return files;
}

describe("manifestFor", () => {
  it("leaves Chrome and Edge exactly as written", () => {
    expect(manifestFor("chrome", base)).toEqual(base);
    expect(manifestFor("edge", base)).toEqual(base);
    expect(() => manifestFor("safari", base)).toThrow(/Unknown browser/);
  });

  it("gives Firefox a background script instead of a service worker, an id, a minimum version and its data declaration", () => {
    const firefox = manifestFor("firefox", base);
    expect(firefox.background).toEqual({ scripts: ["src/background.js"], type: "module" });
    expect(firefox).not.toHaveProperty("minimum_chrome_version");
    expect(firefox.browser_specific_settings.gecko).toEqual({
      id: FIREFOX_ID,
      strict_min_version: "140.0",
      data_collection_permissions: { required: ["browsingActivity", "searchTerms"] },
    });
    // Nothing else changes: same permissions, same popup, and the shared manifest isn't modified.
    expect(firefox.permissions).toEqual(["activeTab", "contextMenus", "downloads", "storage"]);
    expect(firefox.content_scripts).toEqual(base.content_scripts);
    expect(firefox.action).toEqual(base.action);
    expect(base.background).toHaveProperty("service_worker");
    expect(base).not.toHaveProperty("browser_specific_settings");
  });

  it("keeps the Firefox add-on id in the form Mozilla accepts", () => {
    expect(FIREFOX_ID).toMatch(/^[a-zA-Z0-9-._]*@[a-zA-Z0-9-._]+$/);
    expect(FIREFOX_ID.length).toBeLessThanOrEqual(80);
  });
});

describe("the packages", () => {
  const results = build(SOURCE, out);

  it("builds one zip per browser, named after it and the version", () => {
    expect(results.map((r) => r.target)).toEqual(TARGETS);
    for (const r of results) expect(path.basename(r.archive)).toBe(`instaview-stories-${r.target}-${base.version}.zip`);
  });

  it.each(TARGETS)("%s: forward-slash paths, only extension files, intact contents matching the unpacked folder", (target) => {
    const r = results.find((x) => x.target === target)!;
    const files = unzip(readFileSync(r.archive));
    const names = [...files.keys()];
    expect(names).toContain("manifest.json");
    expect(names).toContain("_locales/en/messages.json");
    expect(names).toContain("src/background.js");
    for (const name of names) {
      expect(name).not.toContain("\\");
      expect(name).toMatch(/^(manifest\.json|(src|popup|icons|_locales)\/)/);
      expect(name).not.toMatch(/\.md$/);
      expect(files.get(name)!.equals(readFileSync(path.join(r.folder, name))), name).toBe(true);
      if (name !== "manifest.json") expect(files.get(name)!.equals(readFileSync(path.join(SOURCE, name))), name).toBe(true);
    }
    expect(JSON.parse(files.get("manifest.json")!.toString("utf8"))).toEqual(manifestFor(target, base));
  });

  it("is reproducible: the same source gives the same bytes", () => {
    const sample = [{ name: "a/b.txt", data: Buffer.from("hello") }];
    expect(zip(sample).equals(zip(sample))).toBe(true);
  });
});

describe("the popup works in every browser", () => {
  it("calls the promise-returning namespace, never `chrome` directly", () => {
    const popup = readFileSync(path.join(SOURCE, "popup/popup.js"), "utf8");
    expect(popup).toContain("globalThis.browser ?? globalThis.chrome");
    expect(popup).not.toMatch(/(?<!globalThis\.)\bchrome\.(tabs|i18n|runtime|storage)\b/);
  });
});
