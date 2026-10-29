import type { Metadata } from "next";
import { cookies } from "next/headers";
import { ADMIN_SESSION_COOKIE, isValidSessionToken } from "@/lib/admin-auth";
import { getStoredKeys, type ApiProviderId, type StoredApiKey } from "@/lib/story/key-store";
import { getKeyBalance, type KeyBalanceResult } from "@/lib/story/hikerapi-balance";
import { getScrapeCreatorsBalance, type ScrapeCreatorsBalanceResult } from "@/lib/story/scrapecreators-balance";
import { getTikHubBalance, type TikHubBalanceResult } from "@/lib/story/tikhub-balance";
import { getRocketBalance, type RocketBalanceResult } from "@/lib/story/rocketapi-balance";
import {
  getProviderSettings,
  PROVIDER_LABELS,
  RANK_LABELS,
  ROUTE_PROVIDER_IDS,
  providerLabel,
  type ApiProviderSettings,
  type RouteProviderId,
} from "@/lib/story/provider-settings";
import { getProviderStats, getRecentLog, type ProviderStats } from "@/lib/story/provider-stats";
import { getHybridConfig } from "@/lib/story/hybrid-config";
import { isSharedCacheAvailable } from "@/lib/story/shared-cache";
import { isCircuitOpen } from "@/lib/story/circuit-breaker";
import { getMonthlyUsage, type MonthlyUsage } from "@/lib/story/usage";

// Belt and suspenders alongside the robots.txt disallow and the proxy's
// i18n-middleware exclusion: this page lists and edits paid API
// credentials, so it must never be indexed even if something links to it.
export const metadata: Metadata = {
  title: "API Management",
  robots: { index: false, follow: false, nocache: true },
};

function maskKey(key: string): string {
  if (key.length <= 10) return "•".repeat(Math.max(4, key.length));
  return `${key.slice(0, 6)}${"•".repeat(key.length - 10)}${key.slice(-4)}`;
}

function formatBalance(result: KeyBalanceResult): string {
  if (result.status === "ok") {
    const { amount, currency, requests, rate } = result.balance;
    return `${amount.toFixed(2)} ${currency} · ${requests.toLocaleString()} requests left · ${rate}/s rate limit`;
  }
  if (result.status === "invalid") return "Key rejected by HikerAPI (invalid or revoked)";
  return `Couldn't check balance (${result.message})`;
}

function balanceTone(result: KeyBalanceResult): string {
  if (result.status === "ok") {
    return result.balance.requests <= 0 ? "text-red-500" : "text-foreground/70";
  }
  return "text-amber-500";
}

/** What a key card shows for a balance, whichever provider it came from. */
interface BalanceLabel {
  text: string;
  tone: string;
}

const hikerLabel = (r: KeyBalanceResult): BalanceLabel => ({ text: formatBalance(r), tone: balanceTone(r) });

function scrapeCreatorsLabel(r: ScrapeCreatorsBalanceResult): BalanceLabel {
  if (r.status === "ok") {
    return {
      text: `${r.credits.toLocaleString()} credits left`,
      tone: r.credits <= 0 ? "text-red-500" : "text-foreground/70",
    };
  }
  if (r.status === "invalid") return { text: "Key rejected by Scrape Creators (invalid or revoked)", tone: "text-amber-500" };
  return { text: `Couldn't check credits (${r.message})`, tone: "text-amber-500" };
}

function tikhubLabel(r: TikHubBalanceResult): BalanceLabel {
  if (r.status === "ok") {
    const total = r.balanceUsd + r.freeCreditUsd;
    return {
      text: `$${r.balanceUsd.toFixed(2)} balance + $${r.freeCreditUsd.toFixed(2)} free credit`,
      tone: total <= 0 ? "text-red-500" : "text-foreground/70",
    };
  }
  if (r.status === "invalid") return { text: "Token rejected by TikHub (invalid or revoked)", tone: "text-amber-500" };
  return { text: `Couldn't check balance (${r.message})`, tone: "text-amber-500" };
}

function rocketLabel(r: RocketBalanceResult): BalanceLabel {
  if (r.status === "ok") {
    return { text: r.summary, tone: r.remaining !== null && r.remaining <= 0 ? "text-red-500" : "text-foreground/70" };
  }
  if (r.status === "invalid") return { text: "Key rejected by RocketAPI (invalid or revoked)", tone: "text-amber-500" };
  return { text: `Couldn't check usage (${r.message})`, tone: "text-amber-500" };
}

export default async function ApiManagementPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; notice?: string }>;
}) {
  const { error, notice } = await searchParams;
  const cookieStore = await cookies();
  const authed = isValidSessionToken(cookieStore.get(ADMIN_SESSION_COOKIE)?.value);

  if (!authed) {
    return <LoginView error={error} />;
  }

  const [settings, hikerStored, scStored, tikStored, rocketStored, hikerStats, scStats, tikStats, rocketStats, log] =
    await Promise.all([
      getProviderSettings(),
      getStoredKeys("hikerapi"),
      getStoredKeys("scrapecreators"),
      getStoredKeys("tikhub"),
      getStoredKeys("rocketapi"),
      getProviderStats("hikerapi"),
      getProviderStats("scrapecreators"),
      getProviderStats("tikhub"),
      getProviderStats("rocketapi"),
      getRecentLog(20),
    ]);
  const [usage, ...circuits] = await Promise.all([
    getMonthlyUsage(),
    ...ROUTE_PROVIDER_IDS.map((id) => isCircuitOpen(id)),
  ]);
  const circuitOpen = Object.fromEntries(ROUTE_PROVIDER_IDS.map((id, i) => [id, circuits[i]])) as Record<
    RouteProviderId,
    boolean
  >;
  const [hikerBalances, scBalances, tikBalances, rocketBalances] = await Promise.all([
    Promise.all(hikerStored.map((k) => getKeyBalance(k.key))),
    Promise.all(scStored.map((k) => getScrapeCreatorsBalance(k.key))),
    Promise.all(tikStored.map((k) => getTikHubBalance(k.key))),
    Promise.all(rocketStored.map((k) => getRocketBalance(k.key))),
  ]);

  const configured: Record<RouteProviderId, boolean> = {
    hikerapi: hikerStored.length > 0,
    scrapecreators: scStored.length > 0,
    tikhub: tikStored.length > 0,
    rocketapi: rocketStored.length > 0,
    instaloader: getHybridConfig().instaloader.state === "ready",
  };

  return (
    <div className="mx-auto w-full max-w-[1600px] px-4 py-8 sm:px-8">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">API Management</h1>
          <p className="mt-1 max-w-3xl text-sm text-foreground/60">
            Manage API providers, credentials, priorities, fallback settings, and usage. Keys within a
            provider are tried in order — the first one still working wins. Keys are managed only here;
            environment variables are not used.
          </p>
        </div>
        <form action="/admin/api-management/logout" method="POST">
          <button
            type="submit"
            className="rounded-full border border-border px-4 py-1.5 text-sm font-medium text-foreground/70 hover:text-foreground"
          >
            Sign out
          </button>
        </form>
      </div>

      {error && (
        <p className="mt-4 rounded-xl border border-red-500/30 bg-red-500/5 px-4 py-2.5 text-sm text-red-500">
          {error}
        </p>
      )}
      {notice && (
        <p className="mt-4 rounded-xl border border-emerald-500/30 bg-emerald-500/5 px-4 py-2.5 text-sm text-emerald-600">
          {notice}
        </p>
      )}

      <RoutingSection settings={settings} configured={configured} />

      <HybridSection usage={usage} circuitOpen={circuitOpen} />

      <div className="mt-6 grid gap-6 xl:grid-cols-2">
        <ProviderSection
          provider="hikerapi"
          settings={settings}
          stats={hikerStats}
          stored={hikerStored}
          balances={hikerBalances.map(hikerLabel)}
          balanceNote="HikerAPI balances are free to check (/sys/balance) and refresh every time you load this page."
        />
        <ProviderSection
          provider="scrapecreators"
          settings={settings}
          stats={scStats}
          stored={scStored}
          balances={scBalances.map(scrapeCreatorsLabel)}
          balanceNote="Credits left are fetched from Scrape Creators' /v1/account/credit-balance each time you load this page."
        />
        <ProviderSection
          provider="tikhub"
          settings={settings}
          stats={tikStats}
          stored={tikStored}
          balances={tikBalances.map(tikhubLabel)}
          balanceNote="Balance and free credit (USD) come from TikHub's get_user_info each time you load this page. Instagram calls cost $0.001–$0.002 each."
        />
        <ProviderSection
          provider="rocketapi"
          settings={settings}
          stats={rocketStats}
          stored={rocketStored}
          balances={rocketBalances.map(rocketLabel)}
          balanceNote="Usage and requests left come from RocketAPI's /usage each time you load this page. Failed requests are not charged."
        />
      </div>

      <section className="mt-6 rounded-2xl border border-border bg-surface p-5">
        <h2 className="text-sm font-semibold text-foreground/80">Recent requests &amp; fallback history</h2>
        {log.length === 0 ? (
          <p className="mt-2 text-sm text-foreground/50">
            Nothing recorded yet (activity is stored in Redis; none is kept if Redis isn&apos;t configured).
          </p>
        ) : (
          <ul className="mt-3 grid gap-1.5 lg:grid-cols-2">
            {log.map((e, i) => (
              <li
                key={`${e.at}-${i}`}
                className="flex flex-col gap-0.5 rounded-xl border border-border bg-surface-muted px-4 py-2 text-xs sm:flex-row sm:items-center sm:justify-between"
              >
                <span className={e.ok ? "text-foreground/80" : "text-red-500"}>
                  {e.ok ? "OK" : "Failed"} · {providerLabel(e.provider)}
                  {e.isFallback ? " (fallback)" : ""} · {e.operation} · {e.durationMs}ms
                  {e.error ? ` · ${e.error}` : ""}
                </span>
                <span className="shrink-0 text-foreground/40">{new Date(e.at).toLocaleString()}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function HybridSection({
  usage,
  circuitOpen,
}: {
  usage: MonthlyUsage | null;
  circuitOpen: Record<RouteProviderId, boolean>;
}) {
  const instaloaderOpen = circuitOpen.instaloader;
  const hikerOpen = circuitOpen.hikerapi;
  const config = getHybridConfig();
  const il = config.instaloader;
  const limit = config.hiker.monthlyUnitLimit;
  const units = usage?.hiker.unitsTotal ?? 0;
  const pct = limit > 0 ? Math.round((units / limit) * 100) : null;
  const instaloaderStatus =
    il.state === "disabled"
      ? "Disabled (INSTALOADER_ENABLED is not true)"
      : il.state === "misconfigured"
        ? `Misconfigured — ${il.problem}`
        : instaloaderOpen
          ? "Circuit open — skipped for now after repeated failures"
          : "Ready (used for profile and posts at its position in the order above)";

  return (
    <section className="mt-6 rounded-2xl border border-border bg-surface p-5">
      <h2 className="text-sm font-semibold text-foreground/80">Hybrid backend &amp; provider usage</h2>
      <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-3 text-xs sm:grid-cols-3 lg:grid-cols-4">
        <Stat label="Instaloader" value={instaloaderStatus} />
        <Stat label="HikerAPI circuit" value={hikerOpen ? "Open — calls paused" : "Closed (normal)"} />
        <Stat
          label="Shared cache"
          value={isSharedCacheAvailable() ? "Redis (shared across instances)" : "Not configured — per-instance only"}
        />
        <Stat
          label="Calls per visitor request (max per provider)"
          value={`HikerAPI ${config.hiker.maxCallsPerRequest} · TikHub / RocketAPI ${config.maxCallsPerRequest}`}
        />
        <Stat
          label="Circuits"
          value={(["scrapecreators", "tikhub", "rocketapi"] as const)
            .map((id) => `${PROVIDER_LABELS[id]}: ${circuitOpen[id] ? "OPEN" : "closed"}`)
            .join(" · ")}
        />
        {usage?.paid.map((u) => (
          <Stat
            key={u.provider}
            label={`${PROVIDER_LABELS[u.provider]} ${usage.month} (estimated)`}
            value={
              u.estimatedUsd !== null
                ? `${u.callsTotal.toLocaleString()} calls · ~$${u.estimatedUsd.toFixed(3)}`
                : `${u.callsTotal.toLocaleString()} calls (no published per-request price)`
            }
          />
        ))}
        <Stat
          label={`HikerAPI units ${usage?.month ?? "this month"} (estimated)`}
          value={
            usage === null
              ? "n/a (needs Redis)"
              : `${units.toLocaleString()}${limit > 0 ? ` / ${limit.toLocaleString()} (${pct}%)` : " (no limit set)"}`
          }
        />
        <Stat label="HikerAPI HTTP calls" value={usage ? usage.hiker.callsTotal.toLocaleString() : "n/a"} />
        <Stat
          label="Threshold alerts"
          value={usage?.hiker.alerts.length ? usage.hiker.alerts.map((a) => `${a.pct}% at ${new Date(a.at).toLocaleString()}`).join("; ") : "none"}
        />
      </dl>

      {usage && usage.hiker.perEndpoint.length > 0 && (
        <div className="mt-4 overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="text-foreground/40">
              <tr>
                <th className="py-1 pr-4 font-medium">HikerAPI endpoint</th>
                <th className="py-1 pr-4 font-medium">Calls</th>
                <th className="py-1 font-medium">Billed units</th>
              </tr>
            </thead>
            <tbody className="text-foreground/80">
              {usage.hiker.perEndpoint.map((e) => (
                <tr key={e.endpoint}>
                  <td className="py-0.5 pr-4">
                    {e.endpoint}
                    {e.assumed ? " (price assumed: 1)" : ""}
                  </td>
                  <td className="py-0.5 pr-4">{e.calls.toLocaleString()}</td>
                  <td className="py-0.5">{e.units.toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {usage && usage.cache.length > 0 && (
        <p className="mt-4 text-xs text-foreground/60">
          Cache hit rate this month:{" "}
          {usage.cache
            .map((c) => {
              const total = c.hits + c.misses;
              return `${c.feature} ${total > 0 ? Math.round((c.hits / total) * 100) : 0}% (${c.hits}/${total})`;
            })
            .join(" · ")}
        </p>
      )}
    </section>
  );
}

function RoutingSection({
  settings,
  configured,
}: {
  settings: ApiProviderSettings;
  configured: Record<RouteProviderId, boolean>;
}) {
  const inputCls = "rounded-xl border border-border bg-surface-muted px-3 py-2 text-sm outline-none";
  const total = ROUTE_PROVIDER_IDS.length;
  const active = settings.order.filter((id) => settings.enabled[id] && configured[id]);
  const rowStatus = (id: RouteProviderId): string => {
    if (id === "instaloader") {
      const state = getHybridConfig().instaloader.state;
      return state === "ready" ? "Ready" : state === "disabled" ? "Off (INSTALOADER_ENABLED)" : "Misconfigured";
    }
    return configured[id] ? "Key added" : "No key";
  };

  return (
    <section className="mt-6 rounded-2xl border border-border bg-surface p-5">
      <h2 className="text-sm font-semibold text-foreground/80">Provider priority &amp; failover</h2>
      <p className="mt-1 text-sm text-foreground/60">
        Every lookup tries providers in this order and moves to the next only if one fails (timeout, rate
        limit, empty balance, error). Currently active, in order:{" "}
        <strong>{active.length > 0 ? active.map((id) => PROVIDER_LABELS[id]).join(" → ") : "none"}</strong>
      </p>
      <form action="/admin/api-management/settings" method="POST" className="mt-4 flex flex-col gap-4">
        <ul className="grid gap-2 lg:grid-cols-2">
          {ROUTE_PROVIDER_IDS.map((id) => (
            <li
              key={id}
              className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border border-border bg-surface-muted/50 px-4 py-3"
            >
              <select
                name={`priority_${id}`}
                defaultValue={String(settings.order.indexOf(id) + 1)}
                className={inputCls}
                aria-label={`${PROVIDER_LABELS[id]} priority`}
              >
                {RANK_LABELS.slice(0, total).map((label, i) => (
                  <option key={label} value={i + 1}>
                    {label}
                  </option>
                ))}
              </select>
              <span className="min-w-28 text-sm font-semibold">{PROVIDER_LABELS[id]}</span>
              <span className="text-xs text-foreground/50">{rowStatus(id)}</span>
              <label className="ml-auto flex items-center gap-2 text-sm">
                <input type="checkbox" name={`enabled_${id}`} defaultChecked={settings.enabled[id]} />
                Enabled
              </label>
            </li>
          ))}
        </ul>
        <label className="flex max-w-md flex-col gap-1 text-xs font-medium text-foreground/60">
          Providers tried per lookup (1 = no failover)
          <select name="maxProviders" defaultValue={String(settings.maxProviders)} className={inputCls}>
            {Array.from({ length: total }, (_, i) => i + 1).map((n) => (
              <option key={n} value={n}>
                {n === 1 ? "1 — Primary only, no failover" : `${n} — Primary + ${n - 1} backup${n > 2 ? "s" : ""}`}
              </option>
            ))}
          </select>
        </label>
        <p className="text-xs text-foreground/50">
          A disabled or key-less provider is skipped, and each position must be used by exactly one provider.
          Scrape Creators has no Stories endpoint, and Instaloader can only do profile and posts, so they are
          skipped for the lookups they can&apos;t serve and the next provider in the order takes over. At
          least one keyed provider must stay enabled.
        </p>
        <button
          type="submit"
          className="brand-gradient w-fit rounded-xl px-4 py-2 text-sm font-semibold text-white"
        >
          Save configuration
        </button>
      </form>
    </section>
  );
}

function roleOf(settings: ApiProviderSettings, id: RouteProviderId): string {
  if (!settings.enabled[id]) return "Disabled";
  const rank = settings.order.indexOf(id);
  const label = RANK_LABELS[rank] ?? `${rank + 1}th`;
  return rank < settings.maxProviders ? label : `${label} (beyond failover depth)`;
}

function ProviderSection({
  provider,
  settings,
  stats,
  stored,
  balances,
  balanceNote,
}: {
  provider: ApiProviderId;
  settings: ApiProviderSettings;
  stats: ProviderStats | null;
  stored: StoredApiKey[];
  balances?: BalanceLabel[];
  balanceNote: string;
}) {
  const label = PROVIDER_LABELS[provider];
  const hasKeys = stored.length > 0;
  const lastFailed =
    !!stats?.lastErrorAt && (!stats.lastSuccessAt || stats.lastErrorAt > stats.lastSuccessAt);
  const status = !hasKeys
    ? "Not configured"
    : !settings.enabled[provider]
      ? "Disabled"
      : lastFailed
        ? "Degraded (last request failed)"
        : "Active";
  const when = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString() : "never");

  return (
    <section className="rounded-2xl border border-border bg-surface-muted/40 p-5 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-bold tracking-tight">
          {label} <span className="ml-1 text-xs font-semibold text-accent">{roleOf(settings, provider)}</span>
        </h2>
        <form action="/admin/api-management/test" method="POST">
          <input type="hidden" name="provider" value={provider} />
          <button
            type="submit"
            className="rounded-xl border border-border px-3 py-1.5 text-sm font-medium hover:bg-surface-muted"
          >
            Test connection
          </button>
        </form>
      </div>
      <p className="mt-1 text-xs text-foreground/50">{balanceNote}</p>

      <dl className="mt-4 grid grid-cols-2 gap-x-4 gap-y-3 rounded-xl border border-border bg-surface p-4 text-xs sm:grid-cols-3">
        <Stat label="Status" value={status} />
        <Stat label="Last request" value={when(stats?.lastRequestAt)} />
        <Stat label="Last success" value={when(stats?.lastSuccessAt)} />
        <Stat
          label="Requests (ok / failed)"
          value={stats ? `${stats.requests} (${stats.successes} / ${stats.failures})` : "n/a"}
        />
        <Stat
          label="Fallback attempts / recoveries"
          value={stats ? `${stats.fallbackAttempts} / ${stats.fallbackRecoveries}` : "n/a"}
        />
        {provider === "tikhub" && (
          <Stat label="Pricing" value="$0.001 profile · $0.002 stories/posts/highlights" />
        )}
        {provider === "scrapecreators" && (
          <>
            <Stat
              label="Credits remaining"
              value={stats?.creditsRemaining != null ? stats.creditsRemaining.toLocaleString() : "unknown"}
            />
            <Stat
              label="Credits consumed"
              value={stats?.creditsCharged != null ? stats.creditsCharged.toLocaleString() : "unknown"}
            />
          </>
        )}
        <Stat
          label="Last error"
          value={stats?.lastError ? `${stats.lastError} (${when(stats.lastErrorAt)})` : "none"}
        />
      </dl>
      {!stats && (
        <p className="mt-1 text-xs text-foreground/40">
          Usage statistics need Redis, which isn&apos;t configured.
        </p>
      )}

      <div className="mt-5 rounded-2xl border border-border bg-surface p-5">
        <h3 className="text-sm font-semibold text-foreground/80">Add a key</h3>
        <form action="/admin/api-management/keys" method="POST" className="mt-3 flex flex-col gap-3 sm:flex-row">
          <input type="hidden" name="intent" value="add" />
          <input type="hidden" name="provider" value={provider} />
          <input
            type="text"
            name="label"
            placeholder="Label (optional — e.g. Primary)"
            className="rounded-xl border border-border bg-surface-muted px-3 py-2 text-sm outline-none sm:w-48"
          />
          <input
            type="text"
            name="key"
            required
            placeholder={provider === "tikhub" ? "TikHub API token" : `${label} API key`}
            className="min-w-0 flex-1 rounded-xl border border-border bg-surface-muted px-3 py-2 text-sm outline-none"
            autoComplete="off"
            spellCheck={false}
          />
          <button
            type="submit"
            className="brand-gradient shrink-0 rounded-xl px-4 py-2 text-sm font-semibold text-white"
          >
            Add key
          </button>
        </form>
      </div>

      <div className="mt-6">
        <h3 className="text-sm font-semibold text-foreground/80">Keys ({stored.length})</h3>
        {stored.length === 0 ? (
          <p className="mt-2 text-sm text-foreground/50">No keys added yet — add one above to enable {label}.</p>
        ) : (
          <ul className="mt-3 space-y-3">
            {stored.map((k, i) => (
              <KeyCard key={k.id} provider={provider} index={i + 1} entry={k} balance={balances?.[i]} />
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-foreground/40">{label}</dt>
      <dd className="break-words text-foreground/80">{value}</dd>
    </div>
  );
}

function KeyCard({
  provider,
  index,
  entry,
  balance,
}: {
  provider: ApiProviderId;
  index: number;
  entry: StoredApiKey;
  balance?: BalanceLabel;
}) {
  return (
    <li className="rounded-xl border border-border bg-surface p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <span className="text-xs font-semibold text-foreground/40">#{index}</span>{" "}
          <span className="text-sm font-semibold">{entry.label}</span>
          <code className="ml-2 text-xs text-foreground/50">{maskKey(entry.key)}</code>
        </div>
        {balance && <span className={`text-xs ${balance.tone}`}>{balance.text}</span>}
      </div>

      <details className="mt-3">
        <summary className="cursor-pointer text-xs font-medium text-accent">Replace this key</summary>
        <form action="/admin/api-management/keys" method="POST" className="mt-2 flex flex-col gap-2 sm:flex-row">
          <input type="hidden" name="intent" value="replace" />
          <input type="hidden" name="provider" value={provider} />
          <input type="hidden" name="id" value={entry.id} />
          <input
            type="text"
            name="label"
            defaultValue={entry.label}
            className="rounded-xl border border-border bg-surface-muted px-3 py-2 text-sm outline-none sm:w-40"
          />
          <input
            type="text"
            name="key"
            required
            placeholder="New key value"
            className="min-w-0 flex-1 rounded-xl border border-border bg-surface-muted px-3 py-2 text-sm outline-none"
            autoComplete="off"
            spellCheck={false}
          />
          <button
            type="submit"
            className="shrink-0 rounded-xl border border-border px-3 py-2 text-sm font-medium hover:bg-surface-muted"
          >
            Save
          </button>
        </form>
      </details>

      <form action="/admin/api-management/keys" method="POST" className="mt-2">
        <input type="hidden" name="intent" value="remove" />
        <input type="hidden" name="provider" value={provider} />
        <input type="hidden" name="id" value={entry.id} />
        <button type="submit" className="text-xs font-medium text-red-500 hover:underline">
          Remove
        </button>
      </form>
    </li>
  );
}

function LoginView({ error }: { error?: string }) {
  return (
    <div className="mx-auto flex min-h-[60vh] max-w-sm flex-col justify-center px-4">
      <h1 className="text-xl font-bold tracking-tight">API Management</h1>
      <p className="mt-1 text-sm text-foreground/60">Sign in to manage API providers, keys and usage.</p>
      <form action="/admin/api-management/login" method="POST" className="mt-6 flex flex-col gap-3">
        {error && (
          <p className="rounded-xl border border-red-500/30 bg-red-500/5 px-4 py-2.5 text-sm text-red-500">
            {error}
          </p>
        )}
        <input
          type="password"
          name="password"
          required
          autoFocus
          placeholder="Admin password"
          className="rounded-xl border border-border bg-surface-muted px-3 py-2.5 text-sm outline-none"
        />
        <button type="submit" className="brand-gradient rounded-xl px-4 py-2.5 text-sm font-semibold text-white">
          Sign in
        </button>
      </form>
    </div>
  );
}
