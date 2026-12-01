import { getDb } from "@/lib/cloudflare";

/**
 * The home page's featured-accounts carousel, kept in Cloudflare D1 (migrations/0001_featured_profiles.sql):
 *
 *  - `featured_profiles`: one row per account — the static facts (display name, category, a rounded follower count to
 *    show until real data exists, the carousel position) plus the real data (full name, follower count, verified)
 *    filled in by `scripts/populate-featured-profiles.mjs`;
 *  - `featured_logos`: the logo image itself, as a BLOB, in a table of its own so listing the carousel never reads
 *    image bytes. Instagram's own image links are signed and expire, so the picture is copied here once.
 *
 * Nothing here is refreshed by a page view: this is a decorative carousel of well-known accounts, not worth a
 * provider call (or a credit) per visit. Every function degrades to "no data" when D1 isn't available.
 */
export interface StoredFeaturedProfile {
  username: string;
  displayName: string;
  category: string;
  country: string | null;
  /** A rounded figure ("270M") shown until `followers` is known. */
  fallbackFollowers: string;
  fullName: string | null;
  followers: number | null;
  isVerified: boolean;
  profileCategory: string | null;
  hasLogo: boolean;
  updatedAt: string | null;
}

interface ProfileRow {
  username: string;
  display_name: string;
  category: string;
  country: string | null;
  fallback_followers: string;
  full_name: string | null;
  followers: number | null;
  is_verified: number | null;
  profile_category: string | null;
  has_logo: number | null;
  updated_at: string | null;
}

/** The active accounts in carousel order; empty when D1 is unavailable or the query fails. */
export async function getStoredFeaturedProfiles(): Promise<StoredFeaturedProfile[]> {
  const db = getDb();
  if (!db) return [];
  try {
    const { results } = await db
      .prepare(
        `SELECT p.username, p.display_name, p.category, p.country, p.fallback_followers,
                p.full_name, p.followers, p.is_verified, p.profile_category, p.updated_at,
                (l.username IS NOT NULL) AS has_logo
           FROM featured_profiles p
           LEFT JOIN featured_logos l ON l.username = p.username
          WHERE p.active = 1
          ORDER BY p.position`,
      )
      .all<ProfileRow>();
    return (results ?? []).map((r) => ({
      username: r.username,
      displayName: r.display_name,
      category: r.category,
      country: r.country,
      fallbackFollowers: r.fallback_followers,
      fullName: r.full_name,
      followers: typeof r.followers === "number" ? r.followers : null,
      isVerified: r.is_verified === 1,
      profileCategory: r.profile_category,
      hasLogo: r.has_logo === 1,
      updatedAt: r.updated_at,
    }));
  } catch (err) {
    console.error("[featured-profiles-store] D1 read failed:", err instanceof Error ? err.message : err);
    return [];
  }
}

export interface FeaturedLogo {
  contentType: string;
  data: Uint8Array<ArrayBuffer>;
}

/** What D1 hands back for a BLOB column depends on the path (an ArrayBuffer, a typed array, or a plain number array). */
function toBytes(value: unknown): Uint8Array<ArrayBuffer> | null {
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer);
  if (Array.isArray(value) && value.every((n) => typeof n === "number")) return Uint8Array.from(value as number[]);
  return null;
}

/** The stored logo for an account, or null when there is none (or D1 is unavailable). */
export async function getFeaturedLogo(username: string): Promise<FeaturedLogo | null> {
  const db = getDb();
  if (!db) return null;
  try {
    const row = await db
      .prepare("SELECT content_type, data FROM featured_logos WHERE username = ?")
      .bind(username)
      .first<{ content_type: string; data: unknown }>();
    if (!row) return null;
    const data = toBytes(row.data);
    return data && data.byteLength > 0 ? { contentType: row.content_type, data } : null;
  } catch (err) {
    console.error("[featured-profiles-store] D1 logo read failed:", err instanceof Error ? err.message : err);
    return null;
  }
}
