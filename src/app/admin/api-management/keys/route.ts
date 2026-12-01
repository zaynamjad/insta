import { NextRequest, NextResponse } from "next/server";
import crypto from "node:crypto";
import { ADMIN_SESSION_COOKIE, isValidSessionToken } from "@/lib/admin-auth";
import { getStoredKeysFresh, writeStoredKeys, type StoredApiKey } from "@/lib/story/key-store";
import { propagationNotice } from "@/lib/story/provider-config";
import { isProviderId } from "@/lib/story/provider-settings";

export const runtime = "nodejs";

export async function POST(req: NextRequest) {
  const session = req.cookies.get(ADMIN_SESSION_COOKIE)?.value;
  if (!isValidSessionToken(session)) {
    return redirectWithError(req, "Your session expired. Please sign in again.");
  }

  const form = await req.formData();
  const intent = String(form.get("intent") ?? "");

  // Absent field = HikerAPI, so forms posted by the pre-existing dashboard keep working.
  const rawProvider = form.get("provider");
  const provider = rawProvider === null ? "hikerapi" : rawProvider;
  if (!isProviderId(provider)) return redirectWithError(req, "Unknown provider.");

  try {
    // Fresh, uncached read that throws on failure: editing a stale or failed read could drop or resurrect keys.
    const current = await getStoredKeysFresh(provider);

    if (intent === "add") {
      const label = String(form.get("label") ?? "").trim();
      const key = String(form.get("key") ?? "").trim();
      if (!key) return redirectWithError(req, "Key value is required.");

      const next: StoredApiKey[] = [
        ...current,
        {
          id: crypto.randomUUID(),
          label: label || `Key ${current.length + 1}`,
          key,
          addedAt: new Date().toISOString(),
        },
      ];
      await writeStoredKeys(next, provider);
    } else if (intent === "replace") {
      const id = String(form.get("id") ?? "");
      const label = String(form.get("label") ?? "").trim();
      const key = String(form.get("key") ?? "").trim();
      if (!key) return redirectWithError(req, "Key value is required.");

      const next = current.map((k) => (k.id === id ? { ...k, label: label || k.label, key } : k));
      await writeStoredKeys(next, provider);
    } else if (intent === "move_up" || intent === "move_down") {
      // Keys are used in list order, so this is how the dashboard decides which one answers first.
      const id = String(form.get("id") ?? "");
      const from = current.findIndex((k) => k.id === id);
      const to = intent === "move_up" ? from - 1 : from + 1;
      if (from === -1) return redirectWithError(req, "That key no longer exists.");
      if (to < 0 || to >= current.length) return redirectWithError(req, "That key is already at the end of the list.");
      const next = [...current];
      [next[from], next[to]] = [next[to], next[from]];
      await writeStoredKeys(next, provider);
      const done = new URL("/admin/api-management", req.url);
      done.searchParams.set("notice", `Key order saved: "${current[from].label}" is now #${to + 1}. ${propagationNotice()}`);
      return NextResponse.redirect(done, 303);
    } else if (intent === "remove") {
      const id = String(form.get("id") ?? "");
      const next = current.filter((k) => k.id !== id);
      await writeStoredKeys(next, provider);
    } else {
      return redirectWithError(req, "Unknown action.");
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to update the key store.";
    return redirectWithError(req, message);
  }

  const done = new URL("/admin/api-management", req.url);
  done.searchParams.set("notice", `Keys saved. ${propagationNotice()}`);
  return NextResponse.redirect(done, 303);
}

function redirectWithError(req: NextRequest, message: string) {
  const url = new URL("/admin/api-management", req.url);
  url.searchParams.set("error", message);
  return NextResponse.redirect(url, 303);
}
