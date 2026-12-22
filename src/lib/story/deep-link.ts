/**
 * A search passed to the home page in the address: `https://instaviewstories.com/#q=<username or Instagram link>`.
 * The browser extension (see `extension/`) opens the site this way.
 *
 * The query travels in the fragment (`#…`) on purpose: browsers never send it to the server, so searched usernames
 * don't end up in request logs, and a crawler fetching the address can't trigger a lookup. Scripts on the page CAN
 * read it, though, and analytics scripts report the page address. So an inline script (`CAPTURE_DEEP_LINK_SCRIPT`,
 * rendered just above the analytics tags) takes it out of the address before any of them runs and holds it for the
 * search box.
 *
 * The download page's `#media=` link (media-link.ts) is captured the same way, for the same reason.
 */
const PREFIX = "#q=";
const MAX_LENGTH = 300;

/** Where the inline script leaves the captured fragment. */
export const DEEP_LINK_STORE = "__ivDeepLink";

/** The fragments the inline script takes out of the address: a search (`#q=`) or a file for the download page. */
const CAPTURED = /^#(?:q|media)=/;

/**
 * Plain ES5, no imports: it is written into the HTML as is and runs while the browser parses the page. It must stay
 * above every analytics script.
 */
export const CAPTURE_DEEP_LINK_SCRIPT = `try{if(${CAPTURED}.test(location.hash)){window.${DEEP_LINK_STORE}=location.hash;history.replaceState(history.state,"",location.pathname+location.search)}}catch(e){}`;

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

export interface DeepLinkWindow {
  [DEEP_LINK_STORE]?: string;
  location: { hash: string; pathname: string; search: string };
  history: { state: unknown; replaceState(data: unknown, unused: string, url: string): void };
}

/**
 * The fragment starting with `prefix` that this page was opened with, handed out once: the one in the address now
 * (reached without a page load), or else the one the inline script captured. Either way it is removed, so a reload or
 * a shared link doesn't repeat it.
 */
export function takeLinkFragment(win: DeepLinkWindow, prefix: string): string | null {
  const captured = win[DEEP_LINK_STORE];
  delete win[DEEP_LINK_STORE];
  const current = win.location.hash;
  const inAddress = current.startsWith(prefix);
  if (inAddress) win.history.replaceState(win.history.state, "", win.location.pathname + win.location.search);
  const fragment = inAddress ? current : (captured ?? "");
  return fragment.startsWith(prefix) ? fragment : null;
}

/** The search this page was opened with, handed out once (see `takeLinkFragment`). */
export function takeDeepLinkQuery(win: DeepLinkWindow): string | null {
  return readDeepLinkQuery(takeLinkFragment(win, PREFIX) ?? "");
}
