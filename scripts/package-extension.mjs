#!/usr/bin/env node
/**
 * Builds the browser extension for each store from the one source folder, `extension/`:
 *
 *   node scripts/package-extension.mjs            (or: npm run extension)
 *
 *   dist/extension/<browser>/                     unpacked, for loading in that browser while testing
 *   dist/instaview-stories-<browser>-<version>.zip   the file to upload to that browser's store
 *
 * Chrome and Edge take the manifest as written. Firefox gets a variant: an event page instead of a service worker,
 * an add-on id, a minimum version, and its declaration of the data that leaves the browser.
 *
 * The zip is written here (not with an OS tool) so paths always use "/" and the same input gives the same bytes.
 */
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

export const TARGETS = ["chrome", "edge", "firefox"];

/** Permanent once the add-on is first submitted to Mozilla: don't change it afterwards. */
export const FIREFOX_ID = "instaview-stories@instaviewstories.com";

/** What goes into a package. Everything else in extension/ (README, store text, artwork) stays out. */
const PACKAGED = ["manifest.json", "src", "popup", "icons", "_locales"];

export function manifestFor(target, base) {
  if (!TARGETS.includes(target)) throw new Error(`Unknown browser: ${target}`);
  if (target !== "firefox") return base;
  const manifest = { ...base };
  delete manifest.minimum_chrome_version;
  // Firefox has no extension service workers; the same file runs as a (non-persistent) background script.
  manifest.background = { scripts: [base.background.service_worker], type: base.background.type };
  manifest.browser_specific_settings = {
    gecko: {
      id: FIREFOX_ID,
      // The first desktop Firefox that shows the data-collection consent below by itself.
      strict_min_version: "140.0",
      // The Instagram address the visitor chooses (browsing activity) or the name they type (search term) is sent
      // to the website. Required: the extension does nothing else.
      data_collection_permissions: { required: ["browsingActivity", "searchTerms"] },
    },
  };
  return manifest;
}

function walk(root, relative) {
  const full = path.join(root, relative);
  if (!statSync(full).isDirectory()) return [relative.split(path.sep).join("/")];
  return readdirSync(full)
    .sort()
    .flatMap((name) => walk(root, path.join(relative, name)));
}

/** The package's files for one browser, as `{ name, data }` in a stable order. */
export function extensionFiles(source, target) {
  return PACKAGED.flatMap((entry) => walk(source, entry)).map((name) => {
    const data = readFileSync(path.join(source, name));
    if (name !== "manifest.json" || target !== "firefox") return { name, data };
    const manifest = manifestFor(target, JSON.parse(data.toString("utf8")));
    return { name, data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`) };
  });
}

/** A plain zip archive (deflate, UTF-8 names, fixed 1980-01-01 timestamps). */
export function zip(files) {
  const DATE = 0x21; // 1980-01-01 in DOS form
  const local = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of files) {
    const nameBytes = Buffer.from(name, "utf8");
    const packed = zlib.deflateRawSync(data, { level: 9 });
    const crc = zlib.crc32(data);

    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4); // version needed
    header.writeUInt16LE(0x0800, 6); // names are UTF-8
    header.writeUInt16LE(8, 8); // deflate
    header.writeUInt16LE(DATE, 12);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(packed.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(nameBytes.length, 26);
    local.push(header, nameBytes, packed);

    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4); // version made by
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(0x0800, 8);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt16LE(DATE, 14);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(packed.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, nameBytes);

    offset += header.length + nameBytes.length + packed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

export function build(source, dist) {
  return TARGETS.map((target) => {
    const files = extensionFiles(source, target);
    const folder = path.join(dist, "extension", target);
    rmSync(folder, { recursive: true, force: true });
    for (const { name, data } of files) {
      const file = path.join(folder, name);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, data);
    }
    const { version } = JSON.parse(files.find((f) => f.name === "manifest.json").data.toString("utf8"));
    const archive = path.join(dist, `instaview-stories-${target}-${version}.zip`);
    writeFileSync(archive, zip(files));
    return { target, folder, archive, files: files.length };
  });
}

const self = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === self.toLowerCase()) {
  const root = path.resolve(path.dirname(self), "..");
  for (const r of build(path.join(root, "extension"), path.join(root, "dist"))) {
    console.log(`${r.target.padEnd(8)} ${r.files} files  ${path.relative(root, r.archive)}`);
  }
}
