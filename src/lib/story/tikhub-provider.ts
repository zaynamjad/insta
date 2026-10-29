import type { StoryProvider, RequestHints } from "./provider";
import { ProviderError } from "./provider";
import type { Profile } from "@/types/profile";
import type { Story } from "@/types/story";
import type { Post } from "@/types/post";
import type { HighlightMeta } from "@/types/highlight";
import { validateUsername } from "./validation";
import { checkOutboundRateLimit } from "./rate-limit";
import { getAllApiKeys } from "./key-store";
import { CallBudget } from "./call-budget";
import { recordPaidCall } from "./usage";
import {
  findList,
  findSinglePost,
  findStoryItems,
  malformed,
  normalizeHighlightDetail,
  normalizeHighlightTray,
  normalizePost,
  normalizePosts,
  normalizeProfile,
  normalizeStories,
} from "./instagram-normalize";

const TIKHUB_BASE = "https://api.tikhub.io";
const FETCH_TIMEOUT_MS = 15_000;

const PATH = {
  profile: "/api/v1/instagram/v1/fetch_user_info_by_username_v2",
  stories: "/api/v1/instagram/v2/fetch_user_stories",
  posts: "/api/v1/instagram/v2/fetch_user_posts",
  highlights: "/api/v1/instagram/v2/fetch_user_highlights",
  highlightStories: "/api/v1/instagram/v2/fetch_highlight_stories",
  post: "/api/v1/instagram/v2/fetch_post_info",
} as const;

type Outcome = { kind: "ok"; body: unknown } | { kind: "notFound" };

/**
 * Story provider backed by TikHub (tikhub.io), a pay-per-request data API
 * that proxies public Instagram data. Every call is a GET with a Bearer
 * token and costs a fixed USD amount (0.001 for the profile, 0.002 for each
 * V2 endpoint used here), so a search is profile + Stories = 0.003 USD.
 * Stories, posts and highlights accept the username directly, so unlike
 * HikerAPI no username → id lookup is needed first; a user id from a cached
 * profile is still preferred when we have one.
 *
 * Posts and Reels share one list: Instagram's own user feed includes Reels
 * (flagged `product_type: "clips"`), so one call fills both tabs.
 *
 * Failures are all reported as retryable `ProviderError`s so the router can
 * move down the admin-ranked chain; only invalid input is not.
 */
export class TikHubStoryProvider implements StoryProvider {
  /** `budget` caps this client's HTTP calls; a fresh client (and budget) is created per visitor request. */
  constructor(private readonly budget: CallBudget = new CallBudget(Number.MAX_SAFE_INTEGER, "TikHub")) {}

  async getProfile(usernameInput: string): Promise<Profile | null> {
    const profile = await this.getBasicProfile(usernameInput);
    if (!profile) return null;
    const stories = profile.isPublic ? await this.getStories(usernameInput, { userId: profile.userId }) : [];
    return { ...profile, stories };
  }

  async getBasicProfile(usernameInput: string): Promise<Profile | null> {
    const username = await this.preflight(usernameInput);
    const res = await this.request(PATH.profile, { username });
    return res.kind === "notFound" ? null : normalizeProfile(res.body, username);
  }

  async getStories(usernameInput: string, hints?: RequestHints): Promise<Story[]> {
    const username = await this.preflight(usernameInput);
    const res = await this.request(PATH.stories, this.who(username, hints));
    if (res.kind === "notFound") return [];

    const { found, items } = findStoryItems(res.body);
    if (!found) throw malformed("stories");
    const stories = normalizeStories(items);
    // Every real story has media; items that all fail to parse mean we misread the response, not "no stories".
    if (items.length > 0 && stories.length === 0) throw malformed("stories");
    return stories;
  }

  async getPosts(usernameInput: string, hints?: RequestHints): Promise<Post[]> {
    const username = await this.preflight(usernameInput);
    const res = await this.request(PATH.posts, this.who(username, hints));
    // The profile lookup already established the account exists and is public, so a 404 here is the
    // provider failing, not "no posts" — an empty list would be cached as the truth.
    if (res.kind === "notFound") throw new ProviderError("TikHub could not list posts.", "UPSTREAM_ERROR", "status=404", true);

    const { found, items } = findList(res.body, ["items", "posts", "edges"]);
    if (!found) throw malformed("posts");
    const posts = normalizePosts(items);
    if (items.length > 0 && posts.length === 0) throw malformed("posts");
    return posts;
  }

  async getPostByShortcode(shortcode: string): Promise<Post | null> {
    if (!/^[A-Za-z0-9_-]{2,20}$/.test(shortcode)) {
      throw new ProviderError("Invalid post URL.", "UPSTREAM_ERROR");
    }
    await this.preflight();
    const res = await this.request(PATH.post, { code_or_url: shortcode });
    if (res.kind === "notFound") return null;

    const post = normalizePost(findSinglePost(res.body));
    if (!post) throw malformed("post");
    return post;
  }

  async getHighlights(usernameInput: string, hints?: RequestHints): Promise<HighlightMeta[]> {
    const username = await this.preflight(usernameInput);
    const res = await this.request(PATH.highlights, this.who(username, hints));
    return res.kind === "notFound" ? [] : normalizeHighlightTray(res.body);
  }

  async getHighlightItems(
    highlightUrl: string,
  ): Promise<{ title: string; coverImageUrl: string | null; items: Story[] } | null> {
    const match = /^https:\/\/(www\.)?instagram\.com\/stories\/highlights\/(\d+)\/?$/i.exec(highlightUrl);
    if (!match) throw new ProviderError("Invalid highlight URL.", "UPSTREAM_ERROR");
    await this.preflight();

    const res = await this.request(PATH.highlightStories, { highlight_id: match[2] });
    return res.kind === "notFound" ? null : normalizeHighlightDetail(res.body);
  }

  // ---- transport ---------------------------------------------------------

  /** Prefer the stable numeric id when a cached profile gave us one; otherwise the username. */
  private who(username: string, hints?: RequestHints): Record<string, string> {
    return hints?.userId ? { user_id: hints.userId } : { username };
  }

  /** Validates the input and local preconditions; returns the normalized username when one was given. */
  private async preflight(usernameInput?: string): Promise<string> {
    let username = "";
    if (usernameInput !== undefined) {
      const { valid, normalized } = validateUsername(usernameInput);
      if (!valid) throw new ProviderError("Invalid username.", "UPSTREAM_ERROR");
      username = normalized;
    }
    if (!checkOutboundRateLimit().allowed) {
      throw new ProviderError("Upstream request budget exceeded for this window.", "RATE_LIMITED");
    }
    if ((await getAllApiKeys("tikhub")).length === 0) {
      throw new ProviderError("No TikHub key is configured in the admin panel.", "UPSTREAM_ERROR");
    }
    return username;
  }

  /**
   * Tries each configured token for problems that are specific to a token —
   * 401 (rejected), 403 (no permission), 402 (balance empty), 429 (rate
   * limited) — and returns the first success or a genuine 404. Anything else
   * (5xx, 400/422, timeouts, network errors) is not something another token
   * would change, so it throws at once and the router moves to the next
   * provider instead of burning the call budget on the same failure.
   */
  private async request(path: string, params: Record<string, string>): Promise<Outcome> {
    const keys = await getAllApiKeys("tikhub");
    const fullPath = `${path}?${new URLSearchParams(params)}`;
    let lastError: ProviderError | null = null;

    for (let i = 0; i < keys.length; i++) {
      const res = await this.attempt(fullPath, keys[i]);

      let body: unknown = null;
      try {
        body = await res.json();
      } catch {
        // A non-JSON body is handled by the status below.
      }
      // TikHub echoes a numeric `code` in the envelope; a 200 carrying another code is that error.
      const envelopeCode = (body as { code?: unknown } | null)?.code;
      const status = res.ok && typeof envelopeCode === "number" && envelopeCode !== 200 ? envelopeCode : res.status;

      if (status >= 200 && status < 300) return { kind: "ok", body };
      if (status === 404) return { kind: "notFound" };

      if (status === 401 || status === 403 || status === 402 || status === 429) {
        lastError = new ProviderError(
          status === 429
            ? "Rate limited by TikHub."
            : status === 402
              ? "TikHub balance is empty."
              : "TikHub rejected the API token.",
          status === 429 ? "RATE_LIMITED" : "UPSTREAM_ERROR",
          `status=${status}, key ${i + 1}/${keys.length}`,
          true,
        );
        continue;
      }
      throw new ProviderError("TikHub returned an unexpected status.", "UPSTREAM_ERROR", `status=${status}`, true);
    }

    throw lastError ?? new ProviderError("TikHub is unavailable.", "UPSTREAM_ERROR", undefined, true);
  }

  private async attempt(path: string, key: string): Promise<Response> {
    this.budget.take();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(`${TIKHUB_BASE}${path}`, {
        signal: controller.signal,
        cache: "no-store",
        headers: { accept: "application/json", authorization: `Bearer ${key}` },
      });
      await recordPaidCall({ provider: "tikhub", path, status: res.status });
      return res;
    } catch (err) {
      await recordPaidCall({ provider: "tikhub", path, status: null });
      const isTimeout = err instanceof Error && err.name === "AbortError";
      throw new ProviderError(
        isTimeout ? "TikHub request timed out." : "Failed to reach TikHub.",
        isTimeout ? "UPSTREAM_TIMEOUT" : "UPSTREAM_ERROR",
        undefined,
        true,
      );
    } finally {
      clearTimeout(timer);
    }
  }
}
