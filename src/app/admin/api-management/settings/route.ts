import { NextRequest, NextResponse } from "next/server";
import { ADMIN_SESSION_COOKIE, isValidSessionToken } from "@/lib/admin-auth";
import { keyValues, storedKeysFrom } from "@/lib/story/key-store";
import { propagationNotice, readConfigItemsFresh } from "@/lib/story/provider-config";
import {
  PROVIDER_IDS,
  ROUTE_PROVIDER_IDS,
  validateProviderSettings,
  writeProviderSettings,
  type ApiProviderSettings,
  type RouteProviderId,
} from "@/lib/story/provider-settings";

export const runtime = "nodejs";

/**
 * Saves the ranked provider chain: each provider's priority (1 = Primary,
 * 2 = Secondary, 3), how many providers one lookup may try (1 = no
 * failover), and per-provider enable switches. Priorities must be distinct
 * so the order is unambiguous.
 */
export async function POST(req: NextRequest) {
  const session = req.cookies.get(ADMIN_SESSION_COOKIE)?.value;
  if (!isValidSessionToken(session)) {
    return redirectTo(req, { error: "Your session expired. Please sign in again." });
  }

  const form = await req.formData();
  const total = ROUTE_PROVIDER_IDS.length;

  const ranked = ROUTE_PROVIDER_IDS.map((id) => ({ id, rank: Number(form.get(`priority_${id}`)) }));
  if (ranked.some((r) => !Number.isInteger(r.rank) || r.rank < 1 || r.rank > total)) {
    return redirectTo(req, { error: `Every provider needs a priority from 1 to ${total}.` });
  }
  if (new Set(ranked.map((r) => r.rank)).size !== total) {
    return redirectTo(req, { error: "Each provider needs its own priority — two providers can't share the same position." });
  }

  const maxProviders = Number(form.get("maxProviders"));
  if (!Number.isInteger(maxProviders) || maxProviders < 1 || maxProviders > total) {
    return redirectTo(req, { error: `Providers tried per lookup must be between 1 and ${total}.` });
  }

  const settings: ApiProviderSettings = {
    order: [...ranked].sort((a, b) => a.rank - b.rank).map((r) => r.id),
    maxProviders,
    enabled: Object.fromEntries(
      ROUTE_PROVIDER_IDS.map((id) => [id, form.get(`enabled_${id}`) === "on"]),
    ) as Record<RouteProviderId, boolean>,
  };

  try {
    // Validate against the keys as they are now, not a cached snapshot.
    const items = await readConfigItemsFresh();
    const configured = Object.fromEntries(
      PROVIDER_IDS.map((id) => [id, keyValues(storedKeysFrom(items, id)).length > 0]),
    ) as Record<RouteProviderId, boolean>;
    const problem = validateProviderSettings(settings, configured);
    if (problem) return redirectTo(req, { error: problem });

    await writeProviderSettings(settings);
  } catch (err) {
    return redirectTo(req, { error: err instanceof Error ? err.message : "Failed to save settings." });
  }

  return redirectTo(req, { notice: `Provider order saved. ${propagationNotice()}` });
}

function redirectTo(req: NextRequest, params: { error?: string; notice?: string }) {
  const url = new URL("/admin/api-management", req.url);
  if (params.error) url.searchParams.set("error", params.error);
  if (params.notice) url.searchParams.set("notice", params.notice);
  return NextResponse.redirect(url, 303);
}
