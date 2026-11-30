/**
 * A search passed to the home page in the address: `https://instaviewstories.com/#q=<username or Instagram link>`.
 * The browser extension (see `extension/`) opens the site this way.
 *
 * The query travels in the fragment (`#…`) on purpose: browsers never send it to the server, so searched usernames
 * don't end up in request logs or analytics URLs, and a crawler fetching the address can't trigger a lookup.
 */
const PREFIX = "#q=";
const MAX_LENGTH = 300;

/** The search asked for by a location hash, or null when it isn't one (or is empty, oversized or badly encoded). */
export function readDeepLinkQuery(hash: string): string | null {
  if (!hash.startsWith(PREFIX)) return null;
  let value: string;
  try {
    value = decodeURIComponent(hash.slice(PREFIX.length));
  } catch {
    return null;
  }
  value = value.trim();
  return value && value.length <= MAX_LENGTH ? value : null;
}
