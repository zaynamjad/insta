import { defineCloudflareConfig } from "@opennextjs/cloudflare";

/**
 * OpenNext configuration for the Cloudflare Workers build (`npm run deploy`).
 *
 * No incremental cache is configured: every page is rendered per request and
 * results are cached in Upstash Redis by the app itself (src/lib/story), so no
 * R2 bucket or KV namespace is needed. If ISR / `revalidate` is ever used, add
 * an incremental cache here (see https://opennext.js.org/cloudflare/caching).
 */
export default defineCloudflareConfig();
