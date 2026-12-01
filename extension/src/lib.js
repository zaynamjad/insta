// Turns what the visitor gave us (a username, a profile / post / highlight link) into a search on the website.
// Shared by the popup and the background worker. No browser APIs here, so it can be unit tested.

export const SITE_URL = "https://instaviewstories.com/";

// Instagram's handle rules: 1-30 letters, numbers, dots, underscores; no doubled dot.
const USERNAME = /^(?!.*\.\.)[a-z0-9._]{1,30}$/;

// First path segments that are Instagram's own pages, not accounts.
const NOT_ACCOUNTS = new Set([
  "p", "reel", "reels", "tv", "stories", "explore", "direct", "accounts", "developer", "about", "legal", "api",
  "web", "emails", "session", "challenge", "oauth", "graphql", "static", "your_activity", "archive", "privacy",
]);

const POST_KINDS = new Set(["p", "reel", "reels", "tv"]);
const SHORTCODE = /^[A-Za-z0-9_-]{2,}$/;

function username(value) {
  const name = String(value ?? "").trim().replace(/^@+/, "").toLowerCase();
  if (!USERNAME.test(name) || NOT_ACCOUNTS.has(name)) return null;
  return { type: "profile", query: name, label: `@${name}` };
}

function post(kind, code) {
  if (!SHORTCODE.test(code ?? "")) return null;
  const path = kind === "p" ? "p" : "reel";
  return { type: "post", query: `https://www.instagram.com/${path}/${code}/`, label: kind === "p" ? "post" : "reel" };
}

/** What an instagram.com address points at, or null when it isn't a profile, post, reel, story or highlight. */
export function parseInstagramUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase();
  if (host !== "instagram.com" && !host.endsWith(".instagram.com")) return null;

  const [first, second, third] = url.pathname.split("/").filter(Boolean);
  if (!first) return null;
  const head = first.toLowerCase();

  if (head === "stories") {
    if (second?.toLowerCase() === "highlights") {
      return /^\d+$/.test(third ?? "")
        ? { type: "highlight", query: `https://www.instagram.com/stories/highlights/${third}/`, label: "highlight" }
        : null;
    }
    return username(second);
  }
  if (POST_KINDS.has(head)) return post(head, second);
  // Newer links carry the account first: /<username>/p/<code>/ or /<username>/reel/<code>/
  if (second && POST_KINDS.has(second.toLowerCase()) && third && username(first)) return post(second.toLowerCase(), third);
  return username(first);
}

/** The popup's text box: a username (with or without @) or any Instagram link, with or without "https://". */
export function parseInput(value) {
  const text = String(value ?? "").trim();
  if (!text) return null;
  if (/instagram\.com/i.test(text)) return parseInstagramUrl(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  return username(text);
}

// Instagram's photo and video servers: the only files the Download button hands to the website.
const MEDIA_HOSTS = ["cdninstagram.com", "fbcdn.net"];
const MEDIA_TYPE = /\.(mp4|mov|jpe?g|png|webp|heic|gif)$/i;

function httpsHost(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? { url, host: url.hostname.toLowerCase() } : null;
  } catch {
    return null;
  }
}

/** The address, if it is an https file on Instagram's photo and video servers; otherwise null. */
export function mediaUrl(value) {
  const parsed = httpsHost(value);
  return parsed && MEDIA_HOSTS.some((h) => parsed.host === h || parsed.host.endsWith(`.${h}`)) ? parsed.url.href : null;
}

/** True for an https page on instagram.com, the only place the download button runs. */
export function isInstagramPage(value) {
  const parsed = httpsHost(value);
  return Boolean(parsed && (parsed.host === "instagram.com" || parsed.host.endsWith(".instagram.com")));
}

/** A file name the downloads folder accepts: letters, digits, dots, dashes and underscores, with a media type. */
export function downloadName(name, url) {
  const clean = String(name ?? "")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/\.{2,}/g, ".")
    .replace(/^[._-]+/, "");
  const type = MEDIA_TYPE.exec(clean);
  const stem = (type ? clean.slice(0, -type[0].length) : clean).slice(0, 90) || "instagram";
  const fallback = MEDIA_TYPE.exec(httpsHost(url)?.url.pathname ?? "")?.[0] ?? ".jpg";
  return `${stem}${(type?.[0] ?? fallback).toLowerCase()}`;
}

/**
 * The website address that runs this search. The query goes after "#", which the browser never sends to the server,
 * so it stays out of server logs; the utm tag only says the visit came from the extension.
 */
export function buildViewUrl(query) {
  return `${SITE_URL}?utm_source=extension#q=${encodeURIComponent(query)}`;
}

/**
 * The website's download page for one photo or video, or null when the file isn't on Instagram's servers. Like a
 * search, the file's address and name go after "#", so they never reach the server with the page request; the page
 * reads them in the browser (see the website's src/lib/story/media-link.ts, which reads this format).
 */
export function buildDownloadUrl(url, kind, filename) {
  const media = mediaUrl(url);
  if (!media) return null;
  const fragment = new URLSearchParams({ media, kind: kind === "video" ? "video" : "image", name: downloadName(filename, media) });
  return `${SITE_URL}download/?utm_source=extension#${fragment}`;
}
