/**
 * URL of our own image proxy for an Instagram CDN image.
 *
 * Instagram's CDN marks some images (about one in eight profile pictures)
 * `Cross-Origin-Resource-Policy: same-origin`, which makes browsers refuse to
 * show them on any other site even though the URL itself is valid and fetches
 * fine from a server. `/api/download?inline=1` fetches the image server-side
 * (Instagram hosts only — see that route) and serves it from our own origin.
 */
export function inlineImageUrl(cdnUrl: string): string {
  return `/api/download?url=${encodeURIComponent(cdnUrl)}&inline=1`;
}
