import { readConfigItems } from "@/lib/config-store";
import { writeConfigItem } from "./provider-config";

/**
 * Real data for the homepage's featured-accounts carousel, captured once
 * (via a one-off admin-run population, not anything the app itself
 * triggers) and stored permanently in the same Redis config hash the
 * provider keys use. `getFeaturedProfiles()` reads this directly with no
 * TTL and no live-fetch fallback — this is a decorative carousel of
 * well-known accounts, not something worth spending HikerAPI credits on
 * every day or week just to keep warm.
 *
 * `logoUrl` is a permanently hosted copy of the logo, not the original Instagram
 * CDN URL: those are signed and expire, so the image is re-hosted once at
 * population time. Originally that was Vercel Blob; `scripts/rehost-featured-logos.mjs`
 * moves them to the Worker's own static assets (`/featured/<username>.<ext>`).
 */
export interface StoredFeaturedProfile {
  username: string;
  fullName: string | null;
  category: string | null;
  followers: number | null;
  isVerified: boolean;
  logoUrl: string | null;
  updatedAt: string;
}

const STORE_KEY = "featuredProfiles";

function isStoredProfile(value: unknown): value is StoredFeaturedProfile {
  return !!value && typeof value === "object" && typeof (value as StoredFeaturedProfile).username === "string";
}

export async function getStoredFeaturedProfiles(): Promise<StoredFeaturedProfile[]> {
  try {
    const value = (await readConfigItems([STORE_KEY]))[STORE_KEY];
    if (!Array.isArray(value)) return [];
    return value.filter(isStoredProfile);
  } catch (err) {
    console.error("[featured-profiles-store] config read failed:", err);
    return [];
  }
}

export async function writeStoredFeaturedProfiles(profiles: StoredFeaturedProfile[]): Promise<void> {
  await writeConfigItem(STORE_KEY, profiles);
}
