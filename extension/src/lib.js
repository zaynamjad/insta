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

/**
 * The website address that runs this search. The query goes after "#", which the browser never sends to the server,
 * so it stays out of server logs; the utm tag only says the visit came from the extension.
 */
export function buildViewUrl(query) {
  return `${SITE_URL}?utm_source=extension#q=${encodeURIComponent(query)}`;
}
