import type { ReactNode } from "react";
import { percentOf, type Tone } from "@/lib/story/dashboard-math";
import type { RouteProviderId } from "@/lib/story/provider-settings";

/**
 * Small presentational pieces for the API Management dashboard (progress bars, a stacked share bar, stat cards).
 * Server-rendered, no state. Colours are literal class names so Tailwind picks them up.
 */

type BarTone = Tone | "accent" | "muted";

const FILL: Record<BarTone, string> = {
  ok: "bg-emerald-500",
  warn: "bg-amber-500",
  bad: "bg-red-500",
  accent: "brand-gradient",
  muted: "bg-foreground/25",
};

export const TONE_TEXT: Record<Tone, string> = {
  ok: "text-emerald-600 dark:text-emerald-400",
  warn: "text-amber-600 dark:text-amber-400",
  bad: "text-red-500",
};

/** A distinct colour per provider, used by the traffic bar and its legend. */
export const PROVIDER_FILL: Record<RouteProviderId, string> = {
  scrapecreators: "bg-sky-500",
  hikerapi: "bg-violet-500",
  rocketapi: "bg-orange-500",
  herascrape: "bg-teal-500",
};

const HEIGHT = { sm: "h-1.5", md: "h-2", lg: "h-3" } as const;

/**
 * A horizontal progress bar. `fraction` is 0..1; null draws an empty track (nothing known to measure against).
 * Exposed as a progressbar so screen readers get "label, N percent".
 */
export function Bar({
  fraction,
  tone = "accent",
  label,
  size = "md",
}: {
  fraction: number | null;
  tone?: BarTone;
  label: string;
  size?: keyof typeof HEIGHT;
}) {
  const f = fraction === null ? 0 : Math.min(1, Math.max(0, fraction));
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={fraction === null ? undefined : percentOf(f)}
      className={`w-full overflow-hidden rounded-full bg-foreground/10 ${HEIGHT[size]}`}
    >
      {/* A non-empty bar never shrinks below a sliver, so "almost nothing left" is still visible. */}
      <div className={`h-full rounded-full ${FILL[tone]}`} style={{ width: `${f * 100}%`, minWidth: f > 0 ? 4 : 0 }} />
    </div>
  );
}

/** One bar split between several parts (each part's share of the whole), with a legend underneath. */
export function StackedBar({
  parts,
  label,
  emptyText,
}: {
  parts: { id: string; label: string; share: number; fill: string; detail: string }[];
  label: string;
  emptyText: string;
}) {
  const any = parts.some((p) => p.share > 0);
  return (
    <div>
      <div
        role="img"
        aria-label={any ? `${label}: ${parts.filter((p) => p.share > 0).map((p) => `${p.label} ${percentOf(p.share)}%`).join(", ")}` : `${label}: ${emptyText}`}
        className="flex h-3 w-full overflow-hidden rounded-full bg-foreground/10"
      >
        {parts
          .filter((p) => p.share > 0)
          .map((p) => (
            <div key={p.id} className={`h-full ${p.fill}`} style={{ width: `${p.share * 100}%`, minWidth: 4 }} title={`${p.label}: ${p.detail}`} />
          ))}
      </div>
      {any ? (
        <ul className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs sm:grid-cols-4">
          {parts.map((p) => (
            <li key={p.id} className="flex items-center gap-2">
              <span className={`inline-block h-2.5 w-2.5 shrink-0 rounded-full ${p.share > 0 ? p.fill : "bg-foreground/15"}`} aria-hidden />
              <span className="min-w-0 truncate text-foreground/80">{p.label}</span>
              <span className="ml-auto shrink-0 tabular-nums text-foreground/50">{p.detail}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-2 text-xs text-foreground/40">{emptyText}</p>
      )}
    </div>
  );
}

/** A headline number with an optional bar and a one-line caption. */
export function Kpi({
  label,
  value,
  caption,
  children,
}: {
  label: string;
  value: ReactNode;
  caption?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="rounded-2xl border border-border bg-surface p-4">
      <p className="text-[11px] font-semibold uppercase tracking-wide text-foreground/40">{label}</p>
      <p className="mt-1 text-2xl font-bold tracking-tight tabular-nums">{value}</p>
      {children && <div className="mt-2">{children}</div>}
      {caption && <p className="mt-2 text-xs text-foreground/50">{caption}</p>}
    </div>
  );
}
