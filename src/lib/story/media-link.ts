import { takeLinkFragment, type DeepLinkWindow } from "./deep-link";
import { fileStem, instagramMediaUrl } from "./media-proxy";

/**
 * One photo or video handed to the download page in the address:
 * `https://instaviewstories.com/download/#media=<Instagram file address>&kind=video|image&name=<file name>`.
 * The extension's Download button on instagram.com opens it (`buildDownloadUrl` in extension/src/lib.js writes it).
 *
 * Like the `#q=` search (deep-link.ts), it travels in the fragment, so the file's address isn't sent to the server
 * with the page request, and the inline capture script takes it out of the address before analytics can read it.
 */
const PREFIX = "#media=";
// Instagram's file addresses run to several hundred characters; anything far longer isn't one.
const MAX_LENGTH = 4000;

export interface MediaLink {
  /** The file on Instagram's servers. */
  url: string;
  kind: "video" | "image";
  /** The name to save it under, without its type; null for the download route's default. */
  name: string | null;
}

const VIDEO_FILE = /\.(mp4|mov|m4v)$/i;

/** The file a location hash hands over, or null when it isn't one or the file isn't on Instagram's servers. */
export function readMediaLink(hash: string): MediaLink | null {
  if (!hash.startsWith(PREFIX) || hash.length > MAX_LENGTH) return null;
  const params = new URLSearchParams(hash.slice(1));
  const url = instagramMediaUrl(params.get("media"));
  if (!url) return null;
  const kind = params.get("kind");
  const name = params.get("name");
  return {
    url: url.href,
    kind: kind === "video" || kind === "image" ? kind : VIDEO_FILE.test(url.pathname) || VIDEO_FILE.test(name ?? "") ? "video" : "image",
    name: fileStem(name),
  };
}

/** The fragment for a file, in the form `readMediaLink` reads. */
export function mediaLinkFragment(link: MediaLink): string {
  const params = new URLSearchParams({ media: link.url, kind: link.kind });
  if (link.name) params.set("name", link.name);
  return `#${params}`;
}

/** The file this page was opened with, handed out once (see `takeLinkFragment`). */
export function takeMediaLink(win: DeepLinkWindow): MediaLink | null {
  return readMediaLink(takeLinkFragment(win, PREFIX) ?? "");
}
