import { NextRequest, NextResponse } from "next/server";
import { checkClientRateLimit } from "@/lib/story/rate-limit";
import { getClientIp } from "@/lib/story/request-guards";
import { fileStem, instagramMediaUrl } from "@/lib/story/media-proxy";

export const runtime = "nodejs";

const FETCH_TIMEOUT_MS = 20_000;
const MAX_DOWNLOAD_BYTES = 60_000_000; // generous headroom for a short story/reel video
const ONE_BYTE_RANGE = /^bytes=(\d+-\d*|-\d+)$/;

/** The saved file's type, from what Instagram says it sent. */
function extensionFor(contentType: string): string {
  if (contentType.includes("video")) return "mp4";
  return /^image\/(png|webp|gif|heic|avif)\b/i.exec(contentType)?.[1].toLowerCase() ?? "jpg";
}

/**
 * A video for a player on our pages: passed on as it arrives, never held in memory, including the single part asked
 * for with `Range`, which players use to seek (and Safari requires).
 */
function videoPreview(upstream: Response, contentType: string): Response {
  const length = upstream.headers.get("content-length");
  const range = upstream.headers.get("content-range");
  // The size of the whole file: after the slash in "bytes 0-99/1234" for a part, otherwise the length.
  const total = Number(range ? range.split("/")[1] : length);
  if (!(total > 0 && total <= MAX_DOWNLOAD_BYTES)) {
    void upstream.body?.cancel();
    return NextResponse.json({ error: "File exceeded the download size limit." }, { status: 502 });
  }

  return new Response(upstream.body, {
    status: upstream.status,
    headers: {
      "Content-Type": contentType,
      "Accept-Ranges": "bytes",
      ...(length ? { "Content-Length": length } : {}),
      ...(range ? { "Content-Range": range } : {}),
      // Only our own pages may play it, and only the visitor's browser may keep a copy.
      "Cross-Origin-Resource-Policy": "same-origin",
      "Cache-Control": "private, max-age=3600",
    },
  });
}

/**
 * Instagram CDN files only (`instagramMediaUrl`). Two uses: (1) downloads — add a
 * Content-Disposition header so the browser saves a file instead of
 * navigating to it, since the `download` attribute isn't honored
 * cross-origin; `name` sets the saved file's name; (2) `inline=1` — serve an
 * image or video back for display when the CDN won't let the browser load it directly
 * (see the `inline` comment below). It must never become a general-purpose
 * URL fetcher: the host allowlist is this route's entire SSRF boundary.
 */
export async function GET(req: NextRequest) {
  const ip = getClientIp(req);
  const inline = req.nextUrl.searchParams.get("inline") === "1";
  // Showing an image on the page is not a search: it gets its own, larger allowance so avatars can't use up the
  // visitor's search/download quota (and vice versa).
  const rateLimit = inline ? checkClientRateLimit(`inline:${ip}`, 90) : checkClientRateLimit(ip);
  if (!rateLimit.allowed) {
    return NextResponse.json({ error: "Too many requests. Please wait a moment and try again." }, { status: 429 });
  }

  // "inline" is for displaying an image or video in the page (e.g. the HD
  // profile picture, which Instagram's CDN blocks from loading directly
  // cross-origin via <img src> even though the exact same URL fetches fine
  // server-side) — same allowlist/size/timeout guards as a download, just
  // without forcing a file save and with caching instead of no-store.
  const rawUrl = req.nextUrl.searchParams.get("url");
  if (!rawUrl) {
    return NextResponse.json({ error: "Missing url parameter." }, { status: 400 });
  }

  const target = instagramMediaUrl(rawUrl);
  if (!target) {
    return NextResponse.json({ error: "Only Instagram media URLs can be downloaded." }, { status: 400 });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  // A player asks for a video in parts. Downloads always fetch the whole file.
  const range = inline ? req.headers.get("range") : null;

  let upstream: Response;
  try {
    upstream = await fetch(target, {
      signal: controller.signal,
      cache: "no-store",
      ...(range && ONE_BYTE_RANGE.test(range) ? { headers: { Range: range } } : {}),
    });
  } catch {
    clearTimeout(timer);
    return NextResponse.json({ error: "Failed to reach media source." }, { status: 502 });
  } finally {
    clearTimeout(timer);
  }

  if (!upstream.ok || !upstream.body) {
    return NextResponse.json({ error: "Media source returned an unexpected status." }, { status: 502 });
  }

  const contentType = upstream.headers.get("content-type") ?? "application/octet-stream";
  const name = fileStem(req.nextUrl.searchParams.get("name")) ?? `instagram-${Date.now()}`;
  const filename = `${name}.${extensionFor(contentType)}`;

  if (inline && contentType.startsWith("video/")) return videoPreview(upstream, contentType);

  if (inline && !contentType.startsWith("image/")) {
    return NextResponse.json({ error: "inline mode only supports image and video responses." }, { status: 400 });
  }

  // Only a video may be served in parts: a partial image must never be sent, or cached, as the whole one.
  if (upstream.status === 206) {
    await upstream.body.cancel();
    return NextResponse.json({ error: "Media source returned an unexpected status." }, { status: 502 });
  }

  const reader = upstream.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > MAX_DOWNLOAD_BYTES) {
      await reader.cancel();
      return NextResponse.json({ error: "File exceeded the download size limit." }, { status: 502 });
    }
    chunks.push(value);
  }

  const body = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new NextResponse(body, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Content-Length": String(received),
      ...(inline
        ? // The response depends only on the URL, so the CDN may share it between visitors.
          { "Cache-Control": "public, max-age=3600, s-maxage=43200", "Cross-Origin-Resource-Policy": "cross-origin" }
        : {
            "Content-Disposition": `attachment; filename="${filename}"`,
            "Cache-Control": "no-store",
          }),
    },
  });
}
