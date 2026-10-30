import type { StoryProvider, RequestHints } from "./provider";
import { ProviderError } from "./provider";
import type { Profile } from "@/types/profile";
import type { Story } from "@/types/story";
import type { Post } from "@/types/post";
import type { HighlightMeta } from "@/types/highlight";
import { validateUsername } from "./validation";
import { checkOutboundRateLimit } from "./rate-limit";
import { getAllApiKeys } from "./key-store";
import { markKeyUnavailable, usableKeys, type KeyIssue } from "./key-health";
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

const ROCKETAPI_BASE = "https://v1.rocketapi.io/";
const FETCH_TIMEOUT_MS = 20_000;
const POSTS_PAGE_SIZE = 12;

const METHOD = {
  profile: "instagram/user/get_web_profile_info",
  stories: "instagram/user/get_stories",
  posts: "instagram/user/get_media_by_username",
  highlights: "instagram/user/get_highlights",
  highlightStories: "instagram/highlight/get_stories",
  post: "instagram/media/get_info_by_shortcode",
} as const;

type Outcome = { kind: "ok"; body: unknown } | { kind: "notFound" };

/** Wording of an out-of-credits answer. RocketAPI doesn't document its exact error, so this is deliberately broad. */
const CREDIT_WORDS = /insufficient|balance|credit|quota|top.?up|payment|out of (requests|funds)/i;

interface RocketEnvelope {
  status?: string;
  response?: { status_code?: number; content_type?: string; body?: unknown };
}

/** RocketAPI takes Instagram ids as JSON numbers; fall back to the string if one is ever too large. */
const idValue = (id: string): number | string => (Number.isSafeInteger(Number(id)) ? Number(id) : id);

/**
 * Story provider backed by RocketAPI (rocketapi.io). Every call is a POST to
 * `https://v1.rocketapi.io/<method>` with `Authorization: Token <key>`, and
 * RocketAPI wraps Instagram's own answer: `{ status: "done", response:
 * { status_code, body } }`. The inner `status_code` is Instagram's (404 = no
 * such resource), and RocketAPI states it never charges for failed requests.
 *
 * Stories and Highlights take a numeric user id, so unless a cached profile
 * already supplied one this client first fetches the profile (one extra
 * call). Posts and Reels share one list: Instagram's user feed includes
 * Reels (flagged `product_type: "clips"`), so one call fills both tabs.
 *
 * Failures are reported as retryable `ProviderError`s so the router can move
 * down the admin-ranked chain; only invalid input is not.
 */
export class RocketApiStoryProvider implements StoryProvider {
  /** `budget` caps this client's HTTP calls; a fresh client (and budget) is created per visitor request. */
  constructor(private readonly budget: CallBudget = new CallBudget(Number.MAX_SAFE_INTEGER, "RocketAPI")) {}

  async getProfile(usernameInput: string): Promise<Profile | null> {
    const profile = await this.getBasicProfile(usernameInput);
    if (!profile) return null;
    const stories = profile.isPublic ? await this.getStories(usernameInput, { userId: profile.userId }) : [];
    return { ...profile, stories };
  }

  async getBasicProfile(usernameInput: string): Promise<Profile | null> {
    const username = await this.preflight(usernameInput);
    const res = await this.request(METHOD.profile, { username });
    return res.kind === "notFound" ? null : normalizeProfile(res.body, username);
  }

  async getStories(usernameInput: string, hints?: RequestHints): Promise<Story[]> {
    const username = await this.preflight(usernameInput);
    const userId = await this.resolveUserId(username, hints);
    if (userId === null) return [];

    const res = await this.request(METHOD.stories, { ids: [idValue(userId)] });
    if (res.kind === "notFound") return [];

    const { found, items } = findStoryItems(res.body);
    if (!found) throw malformed("stories");
    const stories = normalizeStories(items);
    // Every real story has media; items that all fail to parse mean we misread the response, not "no stories".
    if (items.length > 0 && stories.length === 0) throw malformed("stories");
    return stories;
  }

  async getPosts(usernameInput: string): Promise<Post[]> {
    const username = await this.preflight(usernameInput);
    const res = await this.request(METHOD.posts, { username, count: POSTS_PAGE_SIZE });
    // The profile lookup already established the account exists and is public, so a 404 here is the
    // provider failing, not "no posts" — an empty list would be cached as the truth.
    if (res.kind === "notFound") throw new ProviderError("RocketAPI could not list posts.", "UPSTREAM_ERROR", "status=404", true);

    const { found, items } = findList(res.body, ["items", "edges"]);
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
    const res = await this.request(METHOD.post, { shortcode });
    if (res.kind === "notFound") return null;

    const post = normalizePost(findSinglePost(res.body));
    if (!post) throw malformed("post");
    return post;
  }

  async getHighlights(usernameInput: string, hints?: RequestHints): Promise<HighlightMeta[]> {
    const username = await this.preflight(usernameInput);
    const userId = await this.resolveUserId(username, hints);
    if (userId === null) return [];

    const res = await this.request(METHOD.highlights, { id: idValue(userId) });
    return res.kind === "notFound" ? [] : normalizeHighlightTray(res.body);
  }

  async getHighlightItems(
    highlightUrl: string,
  ): Promise<{ title: string; coverImageUrl: string | null; items: Story[] } | null> {
    const match = /^https:\/\/(www\.)?instagram\.com\/stories\/highlights\/(\d+)\/?$/i.exec(highlightUrl);
    if (!match) throw new ProviderError("Invalid highlight URL.", "UPSTREAM_ERROR");
    await this.preflight();

    const res = await this.request(METHOD.highlightStories, { ids: [idValue(match[2])] });
    return res.kind === "notFound" ? null : normalizeHighlightDetail(res.body);
  }

  // ---- transport ---------------------------------------------------------

  /** The numeric user id for a public profile; null when the profile is missing or private. */
  private async resolveUserId(username: string, hints?: RequestHints): Promise<string | null> {
    if (hints?.userId) return hints.userId;
    const res = await this.request(METHOD.profile, { username });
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
    if ((await getAllApiKeys("rocketapi")).length === 0) {
      throw new ProviderError("No RocketAPI key is configured in the admin panel.", "UPSTREAM_ERROR");
    }
    return username;
  }

  /**
   * Works through the account's RocketAPI keys in order and returns the first
   * success (or genuine "not found"). A key that has run out of credits or was
   * rejected is marked unusable for a while and the NEXT KEY of the same
   * account is tried straight away — the router only moves on to another
   * provider once every usable RocketAPI key has failed. Keys already known to
   * be dead are skipped without spending a call.
   *
   * How a key is judged: HTTP 402 means out of credits; 401/403 means the key
   * is rejected; 429 means rate-limited (try the next key, but don't mark this
   * one — it recovers on its own); and any other failing answer, or a "done"-less
   * envelope, whose text talks about balance / credits / quota is treated as out
   * of credits. Anything else (a 5xx, an Instagram-side refusal, a timeout) is
   * not something another key would change, so it throws at once.
   */
  private async request(method: string, payload: Record<string, unknown>): Promise<Outcome> {
    const all = await getAllApiKeys("rocketapi");
    const keys = await usableKeys("rocketapi", all);
    if (keys.length === 0) {
      throw new ProviderError(
        "Every RocketAPI key is out of credits or was rejected.",
        "UPSTREAM_ERROR",
        `keys=${all.length}`,
        true,
      );
    }
    let lastError: ProviderError | null = null;

    for (let i = 0; i < keys.length; i++) {
      const res = await this.attempt(method, payload, keys[i]);
      const position = `key ${i + 1}/${keys.length}`;

      if (!res.ok) {
        const text = await this.readText(res);
        const issue: KeyIssue | "rate_limited" | null =
          // Only a client-side (4xx) answer can say "out of credits"; a 5xx is an outage, not a balance problem.
          res.status === 402 || (res.status < 500 && CREDIT_WORDS.test(text))
            ? "out_of_credits"
            : res.status === 401 || res.status === 403
              ? "rejected"
              : res.status === 429
                ? "rate_limited"
                : null;
        if (!issue) {
          throw new ProviderError("RocketAPI returned an unexpected status.", "UPSTREAM_ERROR", `status=${res.status}`, true);
        }
        lastError = await this.skipKey(keys[i], issue, res.status, position);
        continue;
      }

      let envelope: RocketEnvelope;
      try {
        envelope = (await res.json()) as RocketEnvelope;
      } catch {
        throw malformed("envelope");
      }
      if (envelope.status !== "done" || !envelope.response) {
        // A balance problem can arrive as a 200 whose envelope isn't "done"; that is a key problem, not a generic failure.
        if (CREDIT_WORDS.test(JSON.stringify(envelope))) {
          lastError = await this.skipKey(keys[i], "out_of_credits", res.status, position);
          continue;
        }
        throw new ProviderError("RocketAPI could not complete the request.", "UPSTREAM_ERROR", `status=${envelope.status}`, true);
      }

      const inner = envelope.response.status_code;
      if (inner === 404) return { kind: "notFound" };
      if (inner === 200 && envelope.response.body !== undefined && envelope.response.body !== null) {
        return { kind: "ok", body: envelope.response.body };
      }
      throw new ProviderError(
        inner === 429 ? "Instagram rate-limited RocketAPI." : "Instagram refused the request.",
        inner === 429 ? "RATE_LIMITED" : "UPSTREAM_ERROR",
        `instagram status=${inner}`,
        true,
      );
    }

    throw lastError ?? new ProviderError("RocketAPI is unavailable.", "UPSTREAM_ERROR", undefined, true);
  }

  /** Records why a key can't be used (dead keys are skipped for a while) and returns the error to report if no key works. */
  private async skipKey(
    key: string,
    issue: KeyIssue | "rate_limited",
    status: number,
    position: string,
  ): Promise<ProviderError> {
    if (issue !== "rate_limited") {
      await markKeyUnavailable("rocketapi", key, issue);
      console.warn(
        `[rocketapi] ${position} is ${issue === "out_of_credits" ? "out of credits" : "rejected"}; trying the next RocketAPI key and skipping this one for a while`,
      );
    }
    return new ProviderError(
      issue === "rate_limited"
        ? "Rate limited by RocketAPI."
        : issue === "out_of_credits"
          ? "RocketAPI balance is empty."
          : "RocketAPI rejected the API key.",
      issue === "rate_limited" ? "RATE_LIMITED" : "UPSTREAM_ERROR",
      `status=${status}, ${position}`,
      true,
    );
  }

  /** The start of an error response, for classification only — never logged or shown. */
  private async readText(res: Response): Promise<string> {
    try {
      return (await res.text()).slice(0, 500);
    } catch {
      return "";
    }
  }

  private async attempt(method: string, payload: Record<string, unknown>, key: string): Promise<Response> {
    this.budget.take();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(`${ROCKETAPI_BASE}${method}`, {
        method: "POST",
        signal: controller.signal,
        cache: "no-store",
        headers: { accept: "application/json", "content-type": "application/json", authorization: `Token ${key}` },
        body: JSON.stringify(payload),
      });
      await recordPaidCall({ provider: "rocketapi", path: `/${method}`, status: res.status });
      return res;
    } catch (err) {
      await recordPaidCall({ provider: "rocketapi", path: `/${method}`, status: null });
      const isTimeout = err instanceof Error && err.name === "AbortError";
      throw new ProviderError(
        isTimeout ? "RocketAPI request timed out." : "Failed to reach RocketAPI.",
        isTimeout ? "UPSTREAM_TIMEOUT" : "UPSTREAM_ERROR",
        undefined,
        true,
      );
    } finally {
      clearTimeout(timer);
    }
  }
}
