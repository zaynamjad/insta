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
import { retireExhaustedKey } from "./key-retirement";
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

/**
 * RocketAPI reports key problems as an ordinary HTTP 200 whose body is
 * `{"status":"error","message":"..."}` (an invalid token is exactly that), and its docs don't list the
 * messages. These word lists are only used to label a key problem more precisely; whether to try the
 * next key never depends on them — any failing answer moves to the next key (see `request`).
 */
const RATE_LIMIT_WORDS = /rate.?limit|too many requests|per second/i;
const CREDIT_WORDS = /insufficient|not enough|balance|credit|quota|top.?up|payment|funds|subscription|plan.{0,12}expired|limit (reached|exceeded)|out of (requests|funds)/i;
const AUTH_WORDS = /access token|api.?key|unauthori[sz]ed|forbidden|authenticat/i;

/** One line, short, with any API key text removed — this reaches the admin request log, never visitors. */
function clean(text: string, keys: string[]): string {
  let out = text.replace(/\s+/g, " ").trim();
  for (const key of keys) if (key) out = out.split(key).join("***");
  return out.slice(0, 140);
}

const suffix = (message: string) => (message ? `: ${message}` : "");

type Failure = { kind: "out_of_credits" | "rejected" | "rate_limited" | "unknown"; message: string };

function classify(httpStatus: number, message: string): Failure {
  if (httpStatus === 429 || RATE_LIMIT_WORDS.test(message)) return { kind: "rate_limited", message };
  if (httpStatus === 402 || CREDIT_WORDS.test(message)) return { kind: "out_of_credits", message };
  if (httpStatus === 401 || httpStatus === 403 || AUTH_WORDS.test(message)) return { kind: "rejected", message };
  return { kind: "unknown", message };
}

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
   * Works through the account's RocketAPI keys in order and returns the first success (or genuine
   * "not found"). The router only moves on to another provider once EVERY usable RocketAPI key has
   * failed — so when one account runs out of credits, the next account answers the same lookup.
   *
   * RocketAPI's own error answers aren't documented (an invalid token comes back as an HTTP 200 with
   * `{"status":"error","message":...}`), so this never depends on recognising the wording: any failing
   * answer that could be about the key — an error envelope, or a non-5xx HTTP error — moves to the next key.
   * RocketAPI says it never charges failed requests, so the extra attempts cost nothing.
   *
   * What gets remembered (so later lookups skip a dead key without spending a call):
   *  - a key RocketAPI says is out of credits / rejected is marked at once;
   *  - a key that failed in an unclassifiable way is marked only if a LATER key then succeeded on the
   *    same lookup (proving the failure was that key's, not a general outage), and only briefly;
   *  - rate limits (429 / "rate limit" wording) move on without marking anything, and if every key
   *    fails there is no marking at all.
   * Only a timeout / network failure or an Instagram-side refusal (a "done" answer carrying Instagram's
   * own error) says nothing about the key, so those throw at once.
   *
   * A key that looks out of credits (RocketAPI said so, or it failed where the next key worked) is then
   * removed from the admin list — but only once RocketAPI's /usage confirms 0 left (see key-retirement).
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
    const retire: { key: string; why: string }[] = []; // keys that look out of credits: removed once /usage confirms it
    try {
      return await this.walkKeys(method, payload, all, keys, retire);
    } finally {
      // After the lookup has its answer, so the visitor never waits on the clean-up.
      await this.retireKeys(retire);
    }
  }

  private async walkKeys(
    method: string,
    payload: Record<string, unknown>,
    all: string[],
    keys: string[],
    retire: { key: string; why: string }[],
  ): Promise<Outcome> {
    let lastError: ProviderError | null = null;
    const suspects: { key: string; message: string }[] = []; // keys that failed in an unclassifiable way

    for (let i = 0; i < keys.length; i++) {
      const res = await this.attempt(method, payload, keys[i]);
      const position = `key ${i + 1}/${keys.length}`;

      let failure: Failure | null = null;
      let envelope: RocketEnvelope | null = null;

      if (!res.ok) {
        const text = await this.readText(res, all);
        failure = classify(res.status, text);
      } else {
        try {
          envelope = (await res.json()) as RocketEnvelope;
        } catch {
          throw malformed("envelope");
        }
        if (envelope.status !== "done" || !envelope.response) {
          failure = classify(res.status, this.messageOf(envelope, all));
        }
      }

      if (failure) {
        lastError = await this.skipKey(keys[i], failure, res.status, position);
        if (failure.kind === "unknown") suspects.push({ key: keys[i], message: failure.message || `HTTP ${res.status}` });
        if (failure.kind === "out_of_credits") retire.push({ key: keys[i], why: failure.message || `HTTP ${res.status}` });
        continue;
      }

      // This key was served. Any earlier key that failed unclassifiably failed because of itself.
      await this.markSuspects(suspects);
      for (const { key } of suspects) retire.push({ key, why: "failed where the next key worked" });

      const inner = envelope!.response!.status_code;
      if (inner === 404) return { kind: "notFound" };
      if (inner === 200 && envelope!.response!.body !== undefined && envelope!.response!.body !== null) {
        return { kind: "ok", body: envelope!.response!.body };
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

  /** Records why a key can't be used (hard problems are remembered) and returns the error to report if no key works. */
  private async skipKey(key: string, failure: Failure, status: number, position: string): Promise<ProviderError> {
    if (failure.kind === "out_of_credits" || failure.kind === "rejected") {
      await markKeyUnavailable("rocketapi", key, failure.kind, failure.message || `HTTP ${status}`);
      console.warn(
        `[rocketapi] ${position} is ${failure.kind === "out_of_credits" ? "out of credits" : "rejected"} (${failure.message || `HTTP ${status}`}); trying the next RocketAPI key`,
      );
    } else if (failure.kind === "unknown") {
      console.warn(`[rocketapi] ${position} failed (${failure.message || `HTTP ${status}`}); trying the next RocketAPI key`);
    }
    const reason =
      failure.kind === "rate_limited"
        ? "Rate limited by RocketAPI"
        : failure.kind === "out_of_credits"
          ? "RocketAPI balance is empty"
          : failure.kind === "rejected"
            ? "RocketAPI rejected the API key"
            : "RocketAPI could not complete the request";
    return new ProviderError(
      `${reason}${suffix(failure.message)}.`,
      failure.kind === "rate_limited" ? "RATE_LIMITED" : "UPSTREAM_ERROR",
      `status=${status}, ${position}`,
      true,
    );
  }

  /**
   * Removes keys whose account has run out of credits from the admin list. `retireExhaustedKey` only
   * does so when RocketAPI's own /usage confirms 0 left, and never throws.
   */
  private async retireKeys(retire: { key: string; why: string }[]): Promise<void> {
    for (const { key, why } of retire) {
      try {
        await retireExhaustedKey("rocketapi", key, why);
      } catch (err) {
        console.error("[rocketapi] clean-up of an exhausted key failed:", err instanceof Error ? err.message : err);
      }
    }
  }

  private async markSuspects(suspects: { key: string; message: string }[]): Promise<void> {
    for (const { key, message } of suspects) {
      await markKeyUnavailable("rocketapi", key, "failing", message);
      console.warn("[rocketapi] a key failed where the next key worked; skipping it for a short while");
    }
  }

  /** The start of an error response, for classification and the admin log — with any key text removed. */
  private async readText(res: Response, keys: string[]): Promise<string> {
    let text = "";
    try {
      text = await res.text();
    } catch {
      return "";
    }
    try {
      const parsed = JSON.parse(text) as RocketEnvelope & { message?: unknown };
      if (typeof parsed.message === "string") text = parsed.message;
    } catch {
      // Not JSON: use the raw start of the body.
    }
    return clean(text, keys);
  }

  private messageOf(envelope: RocketEnvelope & { message?: unknown }, keys: string[]): string {
    return clean(typeof envelope.message === "string" ? envelope.message : "", keys);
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
