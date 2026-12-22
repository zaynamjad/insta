/**
 * Instagram's photo and video servers. `/api/download` fetches only from these: the allowlist is that route's entire
 * SSRF boundary, so it must never grow into a general-purpose URL fetcher.
 */
const INSTAGRAM_MEDIA_HOST = /^([a-z0-9-]+\.)+(cdninstagram\.com|fbcdn\.net)$/i;

/** The address as a URL when it is an https file on Instagram's servers; otherwise null. */
export function instagramMediaUrl(value: string | null | undefined): URL | null {
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  return url.protocol === "https:" && INSTAGRAM_MEDIA_HOST.test(url.hostname) ? url : null;
}

/**
 * A file name without its type, cut down to letters, digits, dots, dashes and underscores so it is safe in a
 * Content-Disposition header and in any downloads folder; null when nothing usable is left.
 */
export function fileStem(value: string | null | undefined): string | null {
  const stem = String(value ?? "")
    .replace(/\.[A-Za-z0-9]{1,5}$/, "")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/\.{2,}/g, ".")
    .replace(/^[._-]+/, "")
    .slice(0, 90);
  return stem || null;
}

/** Our download route for an Instagram file: the browser saves it (named `name`, when given) instead of opening it. */
export function downloadUrl(cdnUrl: string, name?: string | null): string {
  const stem = fileStem(name);
  return `/api/download?url=${encodeURIComponent(cdnUrl)}${stem ? `&name=${encodeURIComponent(stem)}` : ""}`;
}

/**
 * URL of our own proxy for showing an Instagram CDN image or video.
 *
 * Instagram's CDN marks some files (about one in eight profile pictures, for
 * instance) `Cross-Origin-Resource-Policy: same-origin`, which makes browsers
 * refuse to show them on any other site even though the URL itself is valid and
 * fetches fine from a server. `/api/download?inline=1` fetches the file
 * server-side (Instagram hosts only — see that route) and serves it from our
 * own origin.
 */
export function inlineMediaUrl(cdnUrl: string): string {
  return `/api/download?url=${encodeURIComponent(cdnUrl)}&inline=1`;
}
