import { getStoredFeaturedProfiles } from "./featured-profiles-store";
import type { Profile } from "@/types/profile";

export interface FeaturedProfileMeta {
  username: string;
  displayName: string;
  category: string;
  country: string | null;
  /** Shown until (or unless) the permanent store has real data for this account. */
  fallbackFollowers: string;
}

export interface FeaturedProfile {
  meta: FeaturedProfileMeta;
  /** null when the permanent store has no entry yet — callers fall back to `meta`. */
  profile: Profile | null;
}

/**
 * The built-in list, used when Cloudflare D1 has no featured accounts (or isn't reachable, e.g. plain `next dev`), and
 * the source of the seed rows in migrations/0001_featured_profiles.sql (a test keeps the two in step). Once the
 * migration has run, D1 is the list that counts: add, remove or reorder accounts there.
 */
const FEATURED_META: FeaturedProfileMeta[] = [
  { username: "natgeo", displayName: "National Geographic", category: "Magazine and media brand", country: "United States", fallbackFollowers: "270M" },
  { username: "nike", displayName: "Nike", category: "Sportswear multinational", country: "United States", fallbackFollowers: "305M" },
  { username: "youtube", displayName: "YouTube", category: "Video platform", country: "United States", fallbackFollowers: "85M" },
  { username: "nba", displayName: "NBA", category: "Basketball league", country: "United States", fallbackFollowers: "85M" },
  { username: "nasa", displayName: "NASA", category: "Space agency", country: "United States", fallbackFollowers: "120M" },
  { username: "netflix", displayName: "Netflix", category: "Streaming entertainment", country: "United States", fallbackFollowers: "40M" },
  { username: "samsung", displayName: "Samsung", category: "Electronics multinational", country: "South Korea", fallbackFollowers: "35M" },
  { username: "espn", displayName: "ESPN", category: "Sports media network", country: "United States", fallbackFollowers: "50M" },
  { username: "marvel", displayName: "Marvel", category: "Entertainment and comics brand", country: "United States", fallbackFollowers: "60M" },
  { username: "cnn", displayName: "CNN", category: "News network", country: "United States", fallbackFollowers: "18M" },
  { username: "disney", displayName: "Disney", category: "Entertainment and media conglomerate", country: "United States", fallbackFollowers: "65M" },
  { username: "victoriassecret", displayName: "Victoria's Secret", category: "Lingerie and fashion brand", country: "United States", fallbackFollowers: "70M" },
  { username: "cocacola", displayName: "Coca-Cola", category: "Beverage multinational", country: "United States", fallbackFollowers: "110M" },
  { username: "ufc", displayName: "UFC", category: "Mixed martial arts promotion", country: "United States", fallbackFollowers: "55M" },
  { username: "playstation", displayName: "PlayStation", category: "Gaming brand", country: "Japan", fallbackFollowers: "40M" },
  { username: "zara", displayName: "ZARA", category: "Fashion retailer", country: "Spain", fallbackFollowers: "60M" },
  { username: "louisvuitton", displayName: "Louis Vuitton", category: "Luxury fashion house", country: "France", fallbackFollowers: "65M" },
  { username: "sportscenter", displayName: "SportsCenter", category: "Sports news show", country: "United States", fallbackFollowers: "35M" },
  { username: "nfl", displayName: "NFL", category: "American football league", country: "United States", fallbackFollowers: "40M" },
  { username: "chanelofficial", displayName: "Chanel", category: "Luxury fashion house", country: "France", fallbackFollowers: "60M" },
];

export { FEATURED_META };

/** Where an account's logo is served from (the image itself lives in D1, see `featured-profiles-store`). */
export function featuredLogoPath(username: string): string {
  return `/api/featured-logo/${encodeURIComponent(username)}/`;
}

/**
 * The carousel's accounts, in order, from Cloudflare D1. An account with real data stored (name, follower count, a
 * logo) comes back with a `profile`; one without just shows its `meta` (name, rounded follower count, initials in
 * place of a logo) until the next deliberate population run (`scripts/populate-featured-profiles.mjs`). Never
 * triggers a provider request on a page view, and falls back to the built-in list when D1 can't be read.
 */
export async function getFeaturedProfiles(): Promise<FeaturedProfile[]> {
  const stored = await getStoredFeaturedProfiles();
  if (stored.length === 0) return FEATURED_META.map((meta) => ({ meta, profile: null }));

  return stored.map((s) => {
    const meta: FeaturedProfileMeta = {
      username: s.username,
      displayName: s.displayName,
      category: s.category,
      country: s.country,
      fallbackFollowers: s.fallbackFollowers,
    };
    if (s.fullName === null && s.followers === null && !s.hasLogo) return { meta, profile: null };

    const logo = s.hasLogo ? featuredLogoPath(s.username) : null;
    const profile: Profile = {
      username: s.username,
      profileImage: logo,
      profileImageHd: logo,
      fullName: s.fullName,
      bio: null,
      followers: s.followers,
      following: null,
      posts: null,
      isVerified: s.isVerified,
      isPublic: true,
      stories: [],
      category: s.profileCategory ?? s.category,
      externalUrl: null,
    };
    return { meta, profile };
  });
}
