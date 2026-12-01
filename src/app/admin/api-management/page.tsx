import type { Metadata } from "next";
import { cookies } from "next/headers";
import { ADMIN_SESSION_COOKIE, isValidSessionToken } from "@/lib/admin-auth";
import { storedKeysFrom, type ApiProviderId, type StoredApiKey } from "@/lib/story/key-store";
import { getKeyBalance, type KeyBalanceResult } from "@/lib/story/hikerapi-balance";
import { getScrapeCreatorsBalance, type ScrapeCreatorsBalanceResult } from "@/lib/story/scrapecreators-balance";
import { getRocketBalance, type RocketBalanceResult } from "@/lib/story/rocketapi-balance";
import { getHerascrapeBalance, type HerascrapeBalanceResult } from "@/lib/story/herascrape-balance";
import { getConfigItems, readConfigItemsFresh, type ConfigItems } from "@/lib/story/provider-config";
import {
  providerSettingsFrom,
  PROVIDER_IDS,
  PROVIDER_LABELS,
  providerLabel,
  ROUTE_PROVIDER_IDS,
  type ApiProviderSettings,
  type RouteProviderId,
} from "@/lib/story/provider-settings";
import { getProviderStats, getRecentLog, type ProviderStats } from "@/lib/story/provider-stats";
import { getHybridConfig } from "@/lib/story/hybrid-config";
import { isSharedCacheAvailable } from "@/lib/story/shared-cache";
import { isCircuitOpen } from "@/lib/story/circuit-breaker";
import { getKeyIssue, type KeyIssue } from "@/lib/story/key-health";
import { getRetiredKeys, type RetiredKey } from "@/lib/story/key-retirement";
import { getMonthlyUsage, type MonthlyUsage } from "@/lib/story/usage";
import { describeRoles } from "@/lib/story/provider-order";
import { creditTone, fractionOf, keyRoles, percentOf, rateTone, trafficShare, type KeyRole } from "@/lib/story/dashboard-math";
import { notePeak } from "@/lib/story/key-peak";
import { ProviderOrder, type ProviderRow } from "./ProviderOrder";
import { Bar, Kpi, PROVIDER_FILL, StackedBar } from "./ui";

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

/** What a key shows for its credits, whichever provider it came from. */
interface BalanceLabel {
  text: string;
  tone: "ok" | "warn" | "bad";
  /** What is left on the key, as a number (requests, credits or dollars), when the provider reported it. */
  value?: number | null;
  /** The key's total allowance when the provider reports one (RocketAPI); otherwise the highest amount seen is used. */
  total?: number | null;
}

/** How full a key's bar is, and what it is measured against. */
interface Meter {
  fraction: number;
  basis: "limit" | "peak";
}

async function meterFor(provider: ApiProviderId, key: string, label: BalanceLabel): Promise<Meter | null> {
  if (label.value == null) return null;
  const hasLimit = label.total != null && label.total > 0;
  const total = hasLimit ? (label.total as number) : await notePeak(provider, key, label.value);
  const fraction = label.value <= 0 ? 0 : fractionOf(label.value, total);
  return fraction === null ? null : { fraction, basis: hasLimit ? "limit" : "peak" };
}

const TEXT_TONE_KEY = { ok: "text-foreground/70", warn: "text-amber-500", bad: "text-red-500" } as const;

function hikerLabel(r: KeyBalanceResult): BalanceLabel {
  if (r.status === "ok") {
    const { amount, currency, requests, rate } = r.balance;
    return {
      text: `${amount.toFixed(2)} ${currency} · ${requests.toLocaleString()} requests left · ${rate}/s`,
      tone: requests <= 0 ? "bad" : "ok",
      value: requests,
    };
  }
  if (r.status === "invalid") return { text: "Key rejected (invalid or revoked)", tone: "warn" };
  return { text: `Couldn't check balance (${r.message})`, tone: "warn" };
}

function scrapeCreatorsLabel(r: ScrapeCreatorsBalanceResult): BalanceLabel {
  if (r.status === "ok") return { text: `${r.credits.toLocaleString()} credits left`, tone: r.credits <= 0 ? "bad" : "ok", value: r.credits };
  if (r.status === "invalid") return { text: "Key rejected (invalid or revoked)", tone: "warn" };
  return { text: `Couldn't check credits (${r.message})`, tone: "warn" };
}

function rocketLabel(r: RocketBalanceResult): BalanceLabel {
  if (r.status === "ok") return { text: r.summary, tone: r.remaining !== null && r.remaining <= 0 ? "bad" : "ok", value: r.remaining, total: r.limit ?? null };
  if (r.status === "invalid") return { text: "Key rejected (invalid or revoked)", tone: "warn" };
  return { text: `Couldn't check usage (${r.message})`, tone: "warn" };
}

function herascrapeLabel(r: HerascrapeBalanceResult): BalanceLabel {
  if (r.status === "ok") return { text: r.summary, tone: r.remaining !== null && r.remaining <= 0 ? "bad" : "ok", value: r.remaining };
  if (r.status === "invalid") return { text: "Key rejected (invalid or revoked)", tone: "warn" };
  return { text: `Couldn't check balance (${r.message})`, tone: "warn" };
}

async function balanceLabels(id: ApiProviderId, keys: StoredApiKey[]): Promise<BalanceLabel[]> {
  switch (id) {
    case "hikerapi":
      return Promise.all(keys.map(async (k) => hikerLabel(await getKeyBalance(k.key))));
    case "scrapecreators":
      return Promise.all(keys.map(async (k) => scrapeCreatorsLabel(await getScrapeCreatorsBalance(k.key))));
    case "rocketapi":
      return Promise.all(keys.map(async (k) => rocketLabel(await getRocketBalance(k.key))));
    case "herascrape":
      return Promise.all(keys.map(async (k) => herascrapeLabel(await getHerascrapeBalance(k.key))));
  }
}

type KeyIssueInfo = { issue: KeyIssue; retryInS: number; detail?: string } | null;

interface Status {
  text: string;
  tone: ProviderRow["tone"];
}

function keyedStatus(hasKeys: boolean, enabled: boolean, circuitOpen: boolean, stats: ProviderStats | null): Status {
  if (!hasKeys) return { text: "No key", tone: "warn" };
  if (!enabled) return { text: "Disabled", tone: "off" };
  if (circuitOpen) return { text: "Paused (too many failures)", tone: "bad" };
  const lastFailed = !!stats?.lastErrorAt && (!stats.lastSuccessAt || stats.lastErrorAt > stats.lastSuccessAt);
  return lastFailed ? { text: "Last request failed", tone: "warn" } : { text: "Active", tone: "ok" };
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

  // One fresh config read (every key list + the routing settings) so the admin sees the
  // current values; if it fails, show the cached snapshot and say so rather than an empty page.
  let configWarning: string | null = null;
  let configItems: ConfigItems;
  try {
    configItems = await readConfigItemsFresh();
  } catch (err) {
    configWarning = `Couldn't read the latest configuration from the config store (${
      err instanceof Error ? err.message : "unknown error"
    }); showing the last known values.`;
    configItems = await getConfigItems();
  }
  const settings = providerSettingsFrom(configItems);
  const storedLists = PROVIDER_IDS.map((id) => storedKeysFrom(configItems, id));

  const [usage, log, statsList, circuitList] = await Promise.all([
    getMonthlyUsage(),
    getRecentLog(20),
    Promise.all(PROVIDER_IDS.map((id) => getProviderStats(id))),
    Promise.all(ROUTE_PROVIDER_IDS.map((id) => isCircuitOpen(id))),
  ]);
  const balanceList = await Promise.all(PROVIDER_IDS.map((id, i) => balanceLabels(id, storedLists[i])));
  // How full each key's bar is (needs the balance above).
  const meterList = await Promise.all(
    PROVIDER_IDS.map((id, i) => Promise.all(storedLists[i].map((k, j) => meterFor(id, k.key, balanceList[i][j])))),
  );
  // Keys the router is currently skipping (out of credits / rejected), so the admin can see why a key isn't being used.
  const issueList = await Promise.all(
    PROVIDER_IDS.map((id, i) => Promise.all(storedLists[i].map((k) => getKeyIssue(id, k.key)))),
  );

  const stored = Object.fromEntries(PROVIDER_IDS.map((id, i) => [id, storedLists[i]])) as Record<ApiProviderId, StoredApiKey[]>;
  const stats = Object.fromEntries(PROVIDER_IDS.map((id, i) => [id, statsList[i]])) as Record<ApiProviderId, ProviderStats | null>;
  const balances = Object.fromEntries(PROVIDER_IDS.map((id, i) => [id, balanceList[i]])) as Record<ApiProviderId, BalanceLabel[]>;
  // Keys the app removed by itself because their account ran out of credits (RocketAPI only).
  const retiredRocket = await getRetiredKeys("rocketapi");
  const keyIssues = Object.fromEntries(PROVIDER_IDS.map((id, i) => [id, issueList[i]])) as Record<ApiProviderId, KeyIssueInfo[]>;
  const circuitOpen = Object.fromEntries(ROUTE_PROVIDER_IDS.map((id, i) => [id, circuitList[i]])) as Record<RouteProviderId, boolean>;
  const meters = Object.fromEntries(PROVIDER_IDS.map((id, i) => [id, meterList[i]])) as Record<ApiProviderId, (Meter | null)[]>;
  // Keys are used in list order, so which one is answering is decided by order and health. A key the router is
  // skipping, or whose balance is already 0, can't answer.
  const keyRoleMap = Object.fromEntries(
    PROVIDER_IDS.map((id) => [id, keyRoles(keyIssues[id].map((issue, i) => issue ?? (balances[id][i]?.value === 0 ? "no credits" : null)))]),
  ) as Record<ApiProviderId, KeyRole[]>;

  const hits = usage?.cache.reduce((n, c) => n + c.hits, 0) ?? 0;
  const lookups = usage?.cache.reduce((n, c) => n + c.hits + c.misses, 0) ?? 0;
  const keysTotal = PROVIDER_IDS.reduce((n, id) => n + stored[id].length, 0);
  const keysInRotation = PROVIDER_IDS.reduce((n, id) => n + keyRoleMap[id].filter((r) => r !== "skipped").length, 0);
  const readyProviders = PROVIDER_IDS.filter((id) => stored[id].length > 0 && settings.enabled[id]).length;
  const traffic = trafficShare(
    PROVIDER_IDS.map((id) => ({ id, label: PROVIDER_LABELS[id], requests: stats[id]?.requests ?? 0 })),
  );

  // One status per provider, shared by the order list and the provider cards.
  const statusOf = (id: RouteProviderId): Status =>
    keyedStatus(stored[id].length > 0, settings.enabled[id], circuitOpen[id], stats[id]);

  const creditOf = (id: RouteProviderId): string => {
    const first = balances[id][0];
    if (!first) return "Add a key below";
    const more = stored[id].length - 1;
    return more > 0 ? `${first.text} (+${more} more key${more > 1 ? "s" : ""})` : first.text;
  };

  const totalRequests = PROVIDER_IDS.reduce((n, id) => n + (stats[id]?.requests ?? 0), 0);
  const totalSuccesses = PROVIDER_IDS.reduce((n, id) => n + (stats[id]?.successes ?? 0), 0);

  const rows: ProviderRow[] = settings.order.map((id) => {
    const status = statusOf(id);
    return {
      id,
      label: PROVIDER_LABELS[id],
      enabled: settings.enabled[id],
      ready: stored[id].length > 0,
      status: status.text,
      tone: status.tone,
      credit: creditOf(id),
    };
  });
  const roles = describeRoles(rows, settings.maxProviders);
  const roleOf = (id: RouteProviderId): string => {
    const r = roles[settings.order.indexOf(id)];
    return r.kind === "tried" ? (r.position === 1 ? "Primary" : `Backup ${r.position - 1}`) : "";
  };

  return (
    <div className="mx-auto w-full max-w-5xl px-4 py-8 sm:px-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">API Management</h1>
          <p className="mt-1 text-sm text-foreground/60">
            Choose which providers serve visitors, in what order, and manage their keys.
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
        <p className="mt-4 rounded-xl border border-red-500/30 bg-red-500/5 px-4 py-2.5 text-sm text-red-500">{error}</p>
      )}
      {configWarning && (
        <p className="mt-4 rounded-xl border border-amber-500/30 bg-amber-500/5 px-4 py-2.5 text-sm text-amber-600">
          {configWarning}
        </p>
      )}
      {notice && (
        <p className="mt-4 rounded-xl border border-emerald-500/30 bg-emerald-500/5 px-4 py-2.5 text-sm text-emerald-600">
          {notice}
        </p>
      )}

      <Overview
        readyProviders={readyProviders}
        providerCount={PROVIDER_IDS.length}
        keysInRotation={keysInRotation}
        keysTotal={keysTotal}
        successes={totalSuccesses}
        requests={totalRequests}
        hits={hits}
        lookups={usage ? lookups : null}
        traffic={traffic}
      />

      <section className="mt-6 rounded-2xl border border-border bg-surface-muted/40 p-5">
        <h2 className="text-lg font-bold tracking-tight">Provider order</h2>
        <p className="mb-4 mt-1 text-sm text-foreground/60">
          Drag the rows (or use ▲ ▼) to set the order. Each lookup starts at the top and moves down only if a
          provider fails. Scrape Creators has no Stories, so Stories skip it automatically.
        </p>
        <ProviderOrder rows={rows} maxProviders={settings.maxProviders} />
      </section>

      <h2 className="mt-8 text-lg font-bold tracking-tight">Providers &amp; keys</h2>
      <div className="mt-3 grid gap-4 md:grid-cols-2">
        {PROVIDER_IDS.map((id) => (
          <ProviderCard
            key={id}
            provider={id}
            role={roleOf(id)}
            status={statusOf(id)}
            stats={stats[id]}
            stored={stored[id]}
            balances={balances[id]}
            meters={meters[id]}
            roles={keyRoleMap[id]}
            keyIssues={keyIssues[id]}
            retired={id === "rocketapi" ? retiredRocket : []}
          />
        ))}
      </div>

      <UsageSection usage={usage} circuitOpen={circuitOpen} settings={settings} />

      <details className="mt-6 rounded-2xl border border-border bg-surface p-5">
        <summary className="cursor-pointer text-sm font-semibold text-foreground/80">
          Recent requests &amp; fallback history
        </summary>
        {log.length === 0 ? (
          <p className="mt-3 text-sm text-foreground/50">
            Nothing recorded yet (activity is stored in Redis; none is kept if Redis isn&apos;t configured).
          </p>
        ) : (
          <ul className="mt-3 grid gap-1.5">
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
      </details>
    </div>
  );
}

function Overview({
  readyProviders,
  providerCount,
  keysInRotation,
  keysTotal,
  successes,
  requests,
  hits,
  lookups,
  traffic,
}: {
  readyProviders: number;
  providerCount: number;
  keysInRotation: number;
  keysTotal: number;
  successes: number;
  requests: number;
  hits: number;
  lookups: number | null;
  traffic: { id: RouteProviderId; label: string; requests: number; share: number }[];
}) {
  const providerFraction = fractionOf(readyProviders, providerCount);
  const keyFraction = fractionOf(keysInRotation, keysTotal);
  const successRate = fractionOf(successes, requests);
  const hitRate = lookups !== null ? fractionOf(hits, lookups) : null;
  const skipped = keysTotal - keysInRotation;

  return (
    <section className="mt-6" aria-label="Overview">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Kpi
          label="Providers live"
          value={`${readyProviders} / ${providerCount}`}
          caption={readyProviders === 0 ? "No provider has a key and is switched on." : "Have a key and are switched on."}
        >
          <Bar fraction={providerFraction} tone={readyProviders >= 2 ? "ok" : readyProviders === 1 ? "warn" : "bad"} label="Providers live" />
        </Kpi>
        <Kpi
          label="Keys in rotation"
          value={`${keysInRotation} / ${keysTotal}`}
          caption={skipped > 0 ? `${skipped} key${skipped > 1 ? "s are" : " is"} being skipped.` : "Every key is usable."}
        >
          <Bar fraction={keyFraction} tone={keyFraction === null ? "muted" : creditTone(keyFraction)} label="Keys in rotation" />
        </Kpi>
        <Kpi
          label="Success rate"
          value={successRate === null ? "—" : `${percentOf(successRate)}%`}
          caption={requests > 0 ? `${successes.toLocaleString()} of ${requests.toLocaleString()} provider requests.` : "No requests yet."}
        >
          <Bar fraction={successRate} tone={successRate === null ? "muted" : rateTone(successRate)} label="Success rate" />
        </Kpi>
        <Kpi
          label="Cache hit rate"
          value={hitRate === null ? "—" : `${percentOf(hitRate)}%`}
          caption={
            lookups === null
              ? "Needs Redis."
              : lookups > 0
                ? `${hits.toLocaleString()} of ${lookups.toLocaleString()} lookups served from cache.`
                : "No lookups yet."
          }
        >
          <Bar fraction={hitRate} tone="accent" label="Cache hit rate" />
        </Kpi>
      </div>

      <div className="mt-3 rounded-2xl border border-border bg-surface p-4">
        <h2 className="mb-3 text-[11px] font-semibold uppercase tracking-wide text-foreground/40">Traffic by provider</h2>
        <StackedBar
          label="Traffic by provider"
          emptyText="No provider requests recorded yet."
          parts={traffic.map((t) => ({
            id: t.id,
            label: t.label,
            share: t.share,
            fill: PROVIDER_FILL[t.id],
            detail: `${t.requests.toLocaleString()} · ${percentOf(t.share)}%`,
          }))}
        />
      </div>
    </section>
  );
}

function UsageSection({
  usage,
  circuitOpen,
  settings,
}: {
  usage: MonthlyUsage | null;
  circuitOpen: Record<RouteProviderId, boolean>;
  settings: ApiProviderSettings;
}) {
  const config = getHybridConfig();
  const limit = config.hiker.monthlyUnitLimit;
  const units = usage?.hiker.unitsTotal ?? 0;
  const rocket = usage?.paid.find((p) => p.provider === "rocketapi");
  const unitFraction = fractionOf(units, limit);
  const maxCalls = Math.max(
    1,
    ...(usage?.hiker.perEndpoint.map((e) => e.calls) ?? []),
    ...(usage?.paid.flatMap((p) => p.perEndpoint.map((e) => e.calls)) ?? []),
  );
  const paused = ROUTE_PROVIDER_IDS.filter((id) => circuitOpen[id] && settings.enabled[id]);

  return (
    <section className="mt-8 rounded-2xl border border-border bg-surface p-5">
      <h2 className="text-lg font-bold tracking-tight">Usage{usage ? ` · ${usage.month}` : ""}</h2>
      <div className="mt-3">
        <div className="mb-1 flex items-center justify-between text-xs">
          <span className="text-foreground/50">HikerAPI billed units this month (est.)</span>
          <span className="tabular-nums text-foreground/80">
            {usage
              ? `${units.toLocaleString()}${limit > 0 ? ` / ${limit.toLocaleString()}${unitFraction !== null ? ` (${percentOf(unitFraction)}%)` : ""}` : ""}`
              : "n/a (needs Redis)"}
          </span>
        </div>
        {/* Spending against a monthly cap: the fuller the bar, the worse it is. Without a cap there is nothing to measure against. */}
        {usage && unitFraction !== null ? (
          <Bar fraction={unitFraction} tone={creditTone(1 - unitFraction)} label="HikerAPI billed units against the monthly limit" />
        ) : (
          <p className="text-[11px] text-foreground/40">{usage ? "No monthly limit is set (HIKERAPI_MONTHLY_UNIT_LIMIT), so there is no bar." : ""}</p>
        )}
      </div>
      <dl className="mt-4 grid grid-cols-2 gap-x-4 gap-y-3 text-xs sm:grid-cols-3">
        <Stat label="RocketAPI" value={rocket ? `${rocket.callsTotal.toLocaleString()} calls` : "n/a"} />
        <Stat label="Shared cache" value={isSharedCacheAvailable() ? "Redis (shared)" : "Not configured — per instance only"} />
        <Stat label="Paused providers" value={paused.length ? paused.map((id) => PROVIDER_LABELS[id]).join(", ") : "none"} />
      </dl>
      {usage?.hiker.alerts.length ? (
        <p className="mt-3 text-xs text-amber-600">
          HikerAPI threshold alerts:{" "}
          {usage.hiker.alerts.map((a) => `${a.pct}% at ${new Date(a.at).toLocaleString()}`).join("; ")}
        </p>
      ) : null}

      {usage && usage.cache.length > 0 && (
        <div className="mt-5">
          <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-foreground/40">Cache hit rate by feature</h3>
          <ul className="space-y-2">
            {usage.cache.map((c) => {
              const total = c.hits + c.misses;
              const rate = fractionOf(c.hits, total);
              return (
                <li key={c.feature} className="grid grid-cols-[7rem_1fr_auto] items-center gap-3 text-xs">
                  <span className="truncate text-foreground/70">{c.feature}</span>
                  <Bar fraction={rate} tone="accent" size="sm" label={`${c.feature} cache hit rate`} />
                  <span className="tabular-nums text-foreground/50">
                    {rate === null ? "—" : `${percentOf(rate)}%`} · {total.toLocaleString()}
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {usage && (usage.hiker.perEndpoint.length > 0 || usage.paid.some((p) => p.perEndpoint.length > 0)) && (
        <details className="mt-4">
          <summary className="cursor-pointer text-xs font-medium text-accent">Per-endpoint detail</summary>
          <div className="mt-2 overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="text-foreground/40">
                <tr>
                  <th className="py-1 pr-4 font-medium">Provider · endpoint</th>
                  <th className="py-1 pr-4 font-medium">Calls</th>
                  <th className="py-1 font-medium">Billed</th>
                </tr>
              </thead>
              <tbody className="text-foreground/80">
                {usage.hiker.perEndpoint.map((e) => (
                  <tr key={`hikerapi${e.endpoint}`}>
                    <td className="py-0.5 pr-4">
                      HikerAPI · {e.endpoint}
                      {e.assumed ? " (price assumed: 1)" : ""}
                    </td>
                    <td className="py-0.5 pr-4">
                      <CallsCell calls={e.calls} max={maxCalls} />
                    </td>
                    <td className="py-0.5">{e.units.toLocaleString()} units</td>
                  </tr>
                ))}
                {usage.paid.flatMap((p) =>
                  p.perEndpoint.map((e) => (
                    <tr key={`${p.provider}${e.endpoint}`}>
                      <td className="py-0.5 pr-4">
                        {PROVIDER_LABELS[p.provider]} · {e.endpoint}
                      </td>
                      <td className="py-0.5 pr-4">
                        <CallsCell calls={e.calls} max={maxCalls} />
                      </td>
                      <td className="py-0.5">—</td>
                    </tr>
                  )),
                )}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </section>
  );
}

function CallsCell({ calls, max }: { calls: number; max: number }) {
  return (
    <div className="flex items-center gap-2">
      <span className="w-14 shrink-0 tabular-nums">{calls.toLocaleString()}</span>
      <div className="w-24">
        <Bar fraction={fractionOf(calls, max)} tone="accent" size="sm" label="Calls compared with the busiest endpoint" />
      </div>
    </div>
  );
}

const ROLE_PILL: Record<Exclude<KeyRole, "skipped">, { text: string; className: string }> = {
  active: { text: "Active key", className: "bg-emerald-500/10 text-emerald-600" },
  next: { text: "Next in line", className: "bg-sky-500/10 text-sky-600" },
  standby: { text: "Standby", className: "bg-foreground/5 text-foreground/50" },
};

function ProviderCard({
  provider,
  role,
  status,
  stats,
  stored,
  balances,
  meters,
  roles,
  keyIssues,
  retired,
}: {
  provider: ApiProviderId;
  role: string;
  status: Status;
  stats: ProviderStats | null;
  stored: StoredApiKey[];
  balances: BalanceLabel[];
  meters: (Meter | null)[];
  roles: KeyRole[];
  keyIssues: KeyIssueInfo[];
  retired: RetiredKey[];
}) {
  const label = PROVIDER_LABELS[provider];
  const hasKeys = stored.length > 0;
  const successRate = fractionOf(stats?.successes, stats?.requests);
  const when = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString() : "never");
  const chip = {
    ok: "bg-emerald-500/10 text-emerald-600",
    warn: "bg-amber-500/10 text-amber-600",
    bad: "bg-red-500/10 text-red-500",
    off: "bg-foreground/5 text-foreground/50",
  }[status.tone];

  return (
    <section className="rounded-2xl border border-border bg-surface p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-base font-bold tracking-tight">{label}</h3>
          {role && <span className="rounded-full bg-accent/10 px-2 py-0.5 text-[11px] font-semibold text-accent">{role}</span>}
          <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${chip}`}>{status.text}</span>
        </div>
        {hasKeys && (
          <form action="/admin/api-management/test" method="POST">
            <input type="hidden" name="provider" value={provider} />
            <button type="submit" className="rounded-lg border border-border px-3 py-1 text-xs font-medium hover:bg-surface-muted">
              Test connection
            </button>
          </form>
        )}
      </div>

      {stats && stats.requests > 0 && (
        <div className="mt-3">
          <div className="mb-1 flex items-center justify-between text-[11px] text-foreground/50">
            <span>Success rate</span>
            <span className="tabular-nums">
              {successRate === null ? "—" : `${percentOf(successRate)}%`} · {stats.requests.toLocaleString()} requests
            </span>
          </div>
          <Bar fraction={successRate} tone={successRate === null ? "muted" : rateTone(successRate)} size="sm" label={`${label} success rate`} />
        </div>
      )}

      {hasKeys ? (
        <>
          <p className="mt-3 text-[11px] text-foreground/40">Keys are used top to bottom: #1 answers until it can&apos;t, then #2, and so on.</p>
          <ul className="mt-2 space-y-2">
            {balances.map((b, i) => {
              const issue = keyIssues[i];
              const meter = meters[i];
              const pill = roles[i] === "skipped" ? null : ROLE_PILL[roles[i]];
              return (
                <li key={stored[i].id} className="rounded-xl border border-border bg-surface-muted/40 px-3 py-2.5">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="text-xs font-semibold tabular-nums text-foreground/40">#{i + 1}</span>
                    <span className="min-w-0 truncate text-sm font-semibold">{stored[i].label}</span>
                    {pill && <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${pill.className}`}>{pill.text}</span>}
                    {issue && (
                      <span className="rounded-full bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-600">
                        {issue.issue === "out_of_credits" ? "Out of credits" : issue.issue === "rejected" ? "Rejected" : "Failing"} — skipped
                        {issue.retryInS > 0 ? ` for ~${Math.ceil(issue.retryInS / 60)} min` : ""}
                      </span>
                    )}
                    {!issue && roles[i] === "skipped" && (
                      <span className="rounded-full bg-red-500/10 px-2 py-0.5 text-[11px] font-medium text-red-500">No credits left</span>
                    )}
                  </div>
                  {meter && (
                    <div className="mt-2">
                      <Bar fraction={meter.fraction} tone={creditTone(meter.fraction)} label={`${label} key ${i + 1} credits left`} />
                    </div>
                  )}
                  <p className={`mt-1.5 text-xs ${TEXT_TONE_KEY[b.tone]}`}>
                    {b.text}
                    {meter && (
                      <span className="text-foreground/40">
                        {" "}
                        · {percentOf(meter.fraction)}% of {meter.basis === "limit" ? "its limit" : "the most seen"}
                      </span>
                    )}
                  </p>
                  {issue?.detail && (
                    <p className="mt-1 text-[11px] text-foreground/50">
                      {label} said: &ldquo;{issue.detail}&rdquo;
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      ) : (
        <p className="mt-3 text-xs text-foreground/50">No key yet — add one below to use {label}.</p>
      )}

      {retired.length > 0 && (
        <div className="mt-3 rounded-xl border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-xs text-amber-700 dark:text-amber-500">
          <p className="font-semibold">Removed automatically — credits used up</p>
          <ul className="mt-1 space-y-0.5">
            {retired.map((r) => (
              <li key={`${r.at}-${r.mask}`}>
                {r.label} <code>{r.mask}</code> · {new Date(r.at).toLocaleString()}
              </li>
            ))}
          </ul>
          <p className="mt-1 text-foreground/50">Top up that account and add its key again to use it.</p>
        </div>
      )}

      <details className="mt-3" open={!hasKeys}>
        <summary className="cursor-pointer text-xs font-medium text-accent">
          Keys ({stored.length}) — order, add, replace, remove
        </summary>
        <form action="/admin/api-management/keys" method="POST" className="mt-2 flex flex-col gap-2 sm:flex-row">
          <input type="hidden" name="intent" value="add" />
          <input type="hidden" name="provider" value={provider} />
          <input
            type="text"
            name="label"
            placeholder="Label (optional)"
            className="rounded-xl border border-border bg-surface-muted px-3 py-2 text-sm outline-none sm:w-36"
          />
          <input
            type="text"
            name="key"
            required
            placeholder={`${label} API key`}
            className="min-w-0 flex-1 rounded-xl border border-border bg-surface-muted px-3 py-2 text-sm outline-none"
            autoComplete="off"
            spellCheck={false}
          />
          <button type="submit" className="brand-gradient shrink-0 rounded-xl px-4 py-2 text-sm font-semibold text-white">
            Add
          </button>
        </form>
        {hasKeys && (
          <ul className="mt-3 space-y-2">
            {stored.map((k, i) => (
              <KeyRow key={k.id} provider={provider} index={i + 1} count={stored.length} entry={k} />
            ))}
          </ul>
        )}
      </details>

      <details className="mt-2">
        <summary className="cursor-pointer text-xs font-medium text-foreground/50">Statistics</summary>
        <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-2 text-xs">
          <Stat label="Last request" value={when(stats?.lastRequestAt)} />
          <Stat label="Last success" value={when(stats?.lastSuccessAt)} />
          <Stat label="Requests (ok / failed)" value={stats ? `${stats.requests} (${stats.successes} / ${stats.failures})` : "n/a"} />
          <Stat label="Fallback attempts / recoveries" value={stats ? `${stats.fallbackAttempts} / ${stats.fallbackRecoveries}` : "n/a"} />
          {provider === "scrapecreators" && (
            <>
              <Stat label="Credits remaining" value={stats?.creditsRemaining != null ? stats.creditsRemaining.toLocaleString() : "unknown"} />
              <Stat label="Credits consumed" value={stats?.creditsCharged != null ? stats.creditsCharged.toLocaleString() : "unknown"} />
            </>
          )}
          <Stat label="Last error" value={stats?.lastError ? `${stats.lastError} (${when(stats.lastErrorAt)})` : "none"} />
        </dl>
        {!stats && <p className="mt-2 text-xs text-foreground/40">Statistics need Redis, which isn&apos;t configured.</p>}
        {provider === "herascrape" && (
          <p className="mt-2 text-xs text-foreground/40">
            Herascrape is billed in USD per request (about $0.0004; unknown profiles and posts are free), so the balance above
            is money, not a request count.
          </p>
        )}
        {provider === "rocketapi" && (
          <p className="mt-2 text-xs text-foreground/40">
            RocketAPI publishes no per-request price, so spend isn&apos;t estimated. Failed requests are not charged.
          </p>
        )}
      </details>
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

function MoveButton({
  provider,
  id,
  direction,
  disabled,
}: {
  provider: ApiProviderId;
  id: string;
  direction: "up" | "down";
  disabled: boolean;
}) {
  return (
    <form action="/admin/api-management/keys" method="POST">
      <input type="hidden" name="intent" value={direction === "up" ? "move_up" : "move_down"} />
      <input type="hidden" name="provider" value={provider} />
      <input type="hidden" name="id" value={id} />
      <button
        type="submit"
        disabled={disabled}
        aria-label={direction === "up" ? "Use this key earlier" : "Use this key later"}
        title={direction === "up" ? "Use this key earlier" : "Use this key later"}
        className="flex h-7 w-7 items-center justify-center rounded-lg border border-border text-xs text-foreground/70 hover:bg-surface disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent"
      >
        {direction === "up" ? "▲" : "▼"}
      </button>
    </form>
  );
}

function KeyRow({
  provider,
  index,
  count,
  entry,
}: {
  provider: ApiProviderId;
  index: number;
  count: number;
  entry: StoredApiKey;
}) {
  return (
    <li className="rounded-xl border border-border bg-surface-muted/50 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <span className="text-xs font-semibold text-foreground/40">#{index}</span>{" "}
          <span className="text-sm font-semibold">{entry.label}</span>
          <code className="ml-2 break-all text-xs text-foreground/50">{maskKey(entry.key)}</code>
        </div>
        <div className="flex items-center gap-1.5">
          <MoveButton provider={provider} id={entry.id} direction="up" disabled={index === 1} />
          <MoveButton provider={provider} id={entry.id} direction="down" disabled={index === count} />
          <form action="/admin/api-management/keys" method="POST" className="ml-1">
            <input type="hidden" name="intent" value="remove" />
            <input type="hidden" name="provider" value={provider} />
            <input type="hidden" name="id" value={entry.id} />
            <button type="submit" className="text-xs font-medium text-red-500 hover:underline">
              Remove
            </button>
          </form>
        </div>
      </div>
      <details className="mt-2">
        <summary className="cursor-pointer text-xs font-medium text-accent">Replace this key</summary>
        <form action="/admin/api-management/keys" method="POST" className="mt-2 flex flex-col gap-2 sm:flex-row">
          <input type="hidden" name="intent" value="replace" />
          <input type="hidden" name="provider" value={provider} />
          <input type="hidden" name="id" value={entry.id} />
          <input
            type="text"
            name="label"
            defaultValue={entry.label}
            className="rounded-xl border border-border bg-surface px-3 py-2 text-sm outline-none sm:w-36"
          />
          <input
            type="text"
            name="key"
            required
            placeholder="New key value"
            className="min-w-0 flex-1 rounded-xl border border-border bg-surface px-3 py-2 text-sm outline-none"
            autoComplete="off"
            spellCheck={false}
          />
          <button type="submit" className="shrink-0 rounded-xl border border-border px-3 py-2 text-sm font-medium hover:bg-surface">
            Save
          </button>
        </form>
      </details>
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
          <p className="rounded-xl border border-red-500/30 bg-red-500/5 px-4 py-2.5 text-sm text-red-500">{error}</p>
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
