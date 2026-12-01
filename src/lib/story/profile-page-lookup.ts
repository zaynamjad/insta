import { lookupStory } from "./lookup";
import { getClientIp } from "./request-guards";
import { checkVisitorLimit } from "./visitor-limit";
import type { StoryLookupResult } from "@/types/story";

/**
 * The lookup behind `/profile/<username>/`. Opening that page can spend provider credits, so it is limited per visitor
 * like the search routes: over the limit, the page shows its "couldn't retrieve" state and no provider is called.
 */
export async function lookupProfileForPage(username: string, requestHeaders: { get(name: string): string | null }): Promise<StoryLookupResult> {
  const limit = await checkVisitorLimit(getClientIp({ headers: requestHeaders }));
  if (!limit.allowed) {
    return { status: "error", code: "RATE_LIMITED", message: "Too many requests. Please wait a moment and try again." };
  }
  return lookupStory(username);
}
