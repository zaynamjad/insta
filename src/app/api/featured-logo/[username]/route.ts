import { getFeaturedLogo } from "@/lib/story/featured-profiles-store";

export const runtime = "nodejs";

/**
 * Instagram usernames: lower-case letters, digits, dots and underscores, at most 30, with no leading, trailing or
 * doubled dot. Anything else can't be a stored logo, so it never reaches the database.
 */
const USERNAME = /^(?!\.)(?!.*\.\.)(?!.*\.$)[a-z0-9._]{1,30}$/;

/** Only real image types are ever sent back, whatever was stored. */
const IMAGE_TYPE = /^image\/(png|jpeg|webp|gif|avif)$/;

/**
 * Serves a featured account's logo from D1. The image is tiny and never changes between populate runs, so browsers
 * keep it for a day (and may show a stale copy for a week while revalidating) instead of asking again on every visit.
 */
export async function GET(_req: Request, ctx: { params: Promise<{ username: string }> }) {
  const { username } = await ctx.params;
  if (!USERNAME.test(username)) return notFound();

  const logo = await getFeaturedLogo(username);
  if (!logo || !IMAGE_TYPE.test(logo.contentType)) return notFound();

  return new Response(logo.data, {
    headers: {
      "Content-Type": logo.contentType,
      "Content-Length": String(logo.data.byteLength),
      "Cache-Control": "public, max-age=86400, stale-while-revalidate=604800",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function notFound() {
  return new Response("Not found", { status: 404, headers: { "Cache-Control": "public, max-age=60" } });
}
