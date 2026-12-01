import type { StoryProvider, RequestHints } from "./provider";
import { ProviderError } from "./provider";
import type { Profile } from "@/types/profile";
import type { Story } from "@/types/story";
import type { Post } from "@/types/post";
import type { HighlightMeta } from "@/types/highlight";
import { validateUsername } from "./validation";
import { checkOutboundRateLimit } from "./rate-limit";
import { getAllApiKeys } from "./key-store";
import { markKeyUnavailable, usableKeys } from "./key-health";
import { CallBudget } from "./call-budget";
import {
  findSinglePost,
  findStoryItems,
  malformed,
  normalizeHighlightTray,
  normalizePost,
  normalizePosts,
  normalizeProfile,
  normalizeStories,
} from "./instagram-normalize";
import { herascrapeHighlightTitle, herascrapePostEntries } from "./herascrape-normalize";

export const HERASCRAPE_BASE = "https://api.herascrape.com";
const FETCH_TIMEOUT_MS = 20_000;

type Outcome = { kind: "ok"; body: unknown } | { kind: "notFound" };

/**
 * Herascrape's answers (checked against the live API): success is `{status:"success", data}`; a failure is an HTTP
 * error with `{status:"client_error", error_code, detail}` — 401 `unauthorized` for a missing/bad key, 404
 * `profile_not_found` / `not_found` (not charged) for something that doesn't exist. The wording for an empty
 * balance and for rate limiting isn't documented, so those are recognised by status (402 / 429) and by words, and
 * anything else is reported as a retryable failure without blaming the key.
 */
const RATE_LIMIT_WORDS = /rate.?limit|too many requests|per second/i;
const CREDIT_WORDS = /insufficient|not enough|balance|credit|funds|top.?up|payment|quota/i;
const AUTH_WORDS = /unauthori[sz]ed|api.?key|forbidden|authenticat|invalid.?key/i;

type Failure = { kind: "out_of_credits" | "rejected" | "rate_limited" | "other"; message: string };

/** One line, short, with any API key text removed — this reaches the admin request log, never visitors. */
function clean(text: string, keys: string[]): string {
  let out = text.replace(/\s+/g, " ").trim();
  for (const key of keys) if (key) out = out.split(key).join("***");
  return out.slice(0, 140);
}

function classify(status: number, errorCode: string, detail: string): Failure {
  const message = [errorCode, detail].filter(Boolean).join(": ");
  const words = `${errorCode} ${detail}`;
  if (status === 429 || RATE_LIMIT_WORDS.test(words)) return { kind: "rate_limited", message };
  if (status === 402 || CREDIT_WORDS.test(words)) return { kind: "out_of_credits", message };
  if (status === 401 || status === 403 || AUTH_WORDS.test(words)) return { kind: "rejected", message };
  return { kind: "other", message };
}

const suffix = (message: string) => (message ? `: ${message}` : "");

/**
 * Story provider backed by Herascrape (api.herascrape.com): `GET <path>` with an `x-api-key` header, billed in USD
 * per request (about $0.0004, reported in the `x-request-cost` response header; unknown or missing things are free).
 * Everything comes back as Instagram's own mobile-app JSON, so the shared readers in `instagram-normalize.ts` do the
 * work; `herascrape-normalize.ts` covers the two shapes that need joining first (posts, highlight title).
 *
 * Profile, stories, highlights, posts and highlight items are all addressed by the numeric user id, so unless a cached
 * profile already supplied it this client first fetches the profile (one extra call). Posts and Reels share one list:
 * the profile grid includes Reels (`product_type: "clips"`).
 *
 * Failures are reported as retryable `ProviderError`s so the router can move down the admin-ranked chain; only invalid
 * input is not.
 */
export class HerascrapeStoryProvider implements StoryProvider {
  /** `budget` caps this client's HTTP calls; a fresh client (and budget) is created per visitor request. */
  constructor(private readonly budget: CallBudget = new CallBudget(Number.MAX_SAFE_INTEGER, "Herascrape")) {}

  async getProfile(usernameInput: string): Promise<Profile | null> {
    const profile = await this.getBasicProfile(usernameInput);
    if (!profile) return null;
    const stories = profile.isPublic ? await this.getStories(usernameInput, { userId: profile.userId }) : [];
    return { ...profile, stories };
  }

  async getBasicProfile(usernameInput: string): Promise<Profile | null> {
    const username = await this.preflight(usernameInput);
    const res = await this.request(`/users/username/${encodeURIComponent(username)}`);
    return res.kind === "notFound" ? null : normalizeProfile(res.body, username);
  }

  async getStories(usernameInput: string, hints?: RequestHints): Promise<Story[]> {
    const username = await this.preflight(usernameInput);
    const userId = await this.resolveUserId(username, hints);
    if (userId === null) return [];

    const res = await this.request(`/users/${userId}/stories`);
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
    const userId = await this.resolveUserId(username, hints);
    if (userId === null) return [];

    const res = await this.request(`/users/${userId}/posts`);
    // The profile lookup already established the account exists and is public, so a 404 here is the
    // provider failing, not "no posts" — an empty list would be cached as the truth.
    if (res.kind === "notFound") throw new ProviderError("Herascrape could not list posts.", "UPSTREAM_ERROR", "status=404", true);

    const entries = herascrapePostEntries(res.body);
    if (!entries) throw malformed("posts");
    const posts = normalizePosts(entries);
    if (entries.length > 0 && posts.length === 0) throw malformed("posts");
    return posts;
  }

  async getPostByShortcode(shortcode: string): Promise<Post | null> {
    if (!/^[A-Za-z0-9_-]{2,20}$/.test(shortcode)) {
      throw new ProviderError("Invalid post URL.", "UPSTREAM_ERROR");
    }
    await this.preflight();
    const res = await this.request(`/posts/${shortcode}`);
    if (res.kind === "notFound") return null;

    const post = normalizePost(findSinglePost(res.body));
    if (!post) throw malformed("post");
    return post;
  }

  async getHighlights(usernameInput: string, hints?: RequestHints): Promise<HighlightMeta[]> {
    const username = await this.preflight(usernameInput);
    const userId = await this.resolveUserId(username, hints);
    if (userId === null) return [];

    const res = await this.request(`/users/${userId}/highlights`);
    return res.kind === "notFound" ? [] : normalizeHighlightTray(res.body);
  }

  async getHighlightItems(
    highlightUrl: string,
  ): Promise<{ title: string; coverImageUrl: string | null; items: Story[] } | null> {
    const match = /^https:\/\/(www\.)?instagram\.com\/stories\/highlights\/(\d+)\/?$/i.exec(highlightUrl);
    if (!match) throw new ProviderError("Invalid highlight URL.", "UPSTREAM_ERROR");
    await this.preflight();

    const id = match[2];
    const res = await this.request(`/highlights/${id}`);
    if (res.kind === "notFound") return null;

    const { found, items } = findStoryItems(res.body);
    if (!found) throw malformed("highlight");
    // Herascrape answers an id that doesn't exist with an empty list, not a 404; a real highlight always has items.
    if (items.length === 0) return null;
    const stories = normalizeStories(items);
    if (stories.length === 0) throw malformed("highlight");
    // The reel's cover isn't part of this answer (the tray has it), so none is returned here.
    return { title: herascrapeHighlightTitle(items, id), coverImageUrl: null, items: stories };
  }

  // ---- transport ---------------------------------------------------------

  /** The numeric user id for a public profile; null when the profile is missing or private. */
  private async resolveUserId(username: string, hints?: RequestHints): Promise<string | null> {
    if (hints?.userId) return hints.userId;
    const res = await this.request(`/users/username/${encodeURIComponent(username)}`);
    if (res.kind === "notFound") return null;
    const profile = normalizeProfile(res.body, username);
    if (!profile.isPublic) return null;
    if (!profile.userId) throw malformed("profile");
    return profile.userId;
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
    if ((await getAllApiKeys("herascrape")).length === 0) {
      throw new ProviderError("No Herascrape key is configured in the admin panel.", "UPSTREAM_ERROR");
    }
    return username;
  }

  /**
   * Works through the account's Herascrape keys in order and returns the first success (or a genuine "not found").
   * A key Herascrape says is out of funds or rejected is remembered (key-health) and the next key answers the same
   * lookup; a rate limit moves on without marking anything. Anything else — a 5xx, an unrecognised error, a timeout —
   * says nothing about the key, so it is thrown at once for the router to try the next provider.
   */
  private async request(path: string): Promise<Outcome> {
    const all = await getAllApiKeys("herascrape");
    const keys = await usableKeys("herascrape", all);
    if (keys.length === 0) {
      throw new ProviderError("Every Herascrape key is out of funds or was rejected.", "UPSTREAM_ERROR", `keys=${all.length}`, true);
    }

    let lastError: ProviderError | null = null;
    for (let i = 0; i < keys.length; i++) {
      const res = await this.attempt(path, keys[i]);
      const position = `key ${i + 1}/${keys.length}`;

      if (res.ok) {
        let body: { status?: unknown; data?: unknown };
        try {
          body = (await res.json()) as { status?: unknown; data?: unknown };
        } catch {
          throw malformed("envelope");
        }
        if (body.status !== "success" || body.data === undefined || body.data === null) throw malformed("envelope");
        return { kind: "ok", body };
      }

      const { errorCode, detail } = await this.readError(res, all);
      if (res.status === 404 && /not_found/i.test(errorCode)) return { kind: "notFound" };

      const failure = classify(res.status, errorCode, detail);
      if (failure.kind === "other") {
        throw new ProviderError(
          `Herascrape could not complete the request${suffix(failure.message)}.`,
          "UPSTREAM_ERROR",
          `status=${res.status}, ${position}`,
          true,
        );
      }

      if (failure.kind !== "rate_limited") {
        await markKeyUnavailable("herascrape", keys[i], failure.kind, failure.message || `HTTP ${res.status}`);
      }
      console.warn(
        `[herascrape] ${position} is ${failure.kind === "out_of_credits" ? "out of funds" : failure.kind === "rejected" ? "rejected" : "rate limited"} (${failure.message || `HTTP ${res.status}`}); trying the next Herascrape key`,
      );
      lastError = new ProviderError(
        `${failure.kind === "rate_limited" ? "Rate limited by Herascrape" : failure.kind === "out_of_credits" ? "Herascrape balance is empty" : "Herascrape rejected the API key"}${suffix(failure.message)}.`,
        failure.kind === "rate_limited" ? "RATE_LIMITED" : "UPSTREAM_ERROR",
        `status=${res.status}, ${position}`,
        true,
      );
    }

    throw lastError ?? new ProviderError("Herascrape is unavailable.", "UPSTREAM_ERROR", undefined, true);
  }

  /** Herascrape's `{error_code, detail}` from an error response, cleaned and with any key text removed. */
  private async readError(res: Response, keys: string[]): Promise<{ errorCode: string; detail: string }> {
    let text = "";
    try {
      text = await res.text();
    } catch {
      return { errorCode: "", detail: "" };
    }
    try {
      const parsed = JSON.parse(text) as { error_code?: unknown; detail?: unknown };
      return {
        errorCode: typeof parsed.error_code === "string" ? clean(parsed.error_code, keys) : "",
        detail: typeof parsed.detail === "string" ? clean(parsed.detail, keys) : "",
      };
    } catch {
      return { errorCode: "", detail: clean(text, keys) };
    }
  }

  private async attempt(path: string, key: string): Promise<Response> {
    this.budget.take();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      return await fetch(`${HERASCRAPE_BASE}${path}`, {
        signal: controller.signal,
        cache: "no-store",
        headers: { accept: "application/json", "x-api-key": key },
      });
    } catch (err) {
      const isTimeout = err instanceof Error && err.name === "AbortError";
      throw new ProviderError(
        isTimeout ? "Herascrape request timed out." : "Failed to reach Herascrape.",
        isTimeout ? "UPSTREAM_TIMEOUT" : "UPSTREAM_ERROR",
        undefined,
        true,
      );
    } finally {
      clearTimeout(timer);
    }
  }
}
