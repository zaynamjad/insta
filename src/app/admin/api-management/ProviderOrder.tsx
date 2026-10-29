"use client";

import { useRef, useState } from "react";
import { describeRoles, moveItem, RANK_NAMES, type RowRole } from "@/lib/story/provider-order";

export interface ProviderRow {
  id: string;
  label: string;
  enabled: boolean;
  /** Has an API key (or, for Instaloader, is switched on and configured). */
  ready: boolean;
  /** Short status such as "No key", "Off", "Active". */
  status: string;
  tone: "ok" | "warn" | "bad" | "off";
  /** Credits left / balance, already formatted ("$4.87 balance", "4,210 requests left", …). */
  credit: string;
}

const TONES: Record<ProviderRow["tone"], string> = {
  ok: "bg-emerald-500/10 text-emerald-600",
  warn: "bg-amber-500/10 text-amber-600",
  bad: "bg-red-500/10 text-red-500",
  off: "bg-foreground/5 text-foreground/50",
};

function roleLabel(role: RowRole): { text: string; cls: string } {
  switch (role.kind) {
    case "tried":
      return {
        text: role.position === 1 ? "Primary" : `Backup ${role.position - 1}`,
        cls: role.position === 1 ? "brand-gradient text-white" : "bg-accent/10 text-accent",
      };
    case "standby":
      return { text: "Standby (beyond depth)", cls: "bg-foreground/5 text-foreground/50" };
    case "disabled":
      return { text: "Disabled", cls: "bg-foreground/5 text-foreground/50" };
    case "unavailable":
      return { text: "Skipped", cls: "bg-foreground/5 text-foreground/50" };
  }
}

/**
 * The provider priority list. Drag a row (or use its ▲▼ buttons, which also
 * work on touch screens and with the keyboard) to change the order: the top
 * row is the Primary, the next is tried if it fails, and so on. Each row also
 * shows whether it will really be used (enabled + has a key) and its credits
 * left. The list posts as plain form fields (`priority_<id>` = position,
 * `enabled_<id>`, `maxProviders`), so the existing settings route saves it
 * unchanged.
 */
export function ProviderOrder({ rows, maxProviders: initialDepth }: { rows: ProviderRow[]; maxProviders: number }) {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const [order, setOrder] = useState(rows.map((r) => r.id));
  const [enabled, setEnabled] = useState(Object.fromEntries(rows.map((r) => [r.id, r.enabled])));
  const [depth, setDepth] = useState(initialDepth);
  // The dragged row lives in a ref as well as state: drag events can arrive faster than React re-renders,
  // so handlers must read the current value rather than the one captured by the last render.
  const dragRef = useRef<string | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);

  const dirty =
    order.join() !== rows.map((r) => r.id).join() ||
    depth !== initialDepth ||
    rows.some((r) => enabled[r.id] !== r.enabled);

  const roles = describeRoles(
    order.map((id) => ({ id, enabled: enabled[id], ready: byId.get(id)!.ready })),
    depth,
  );

  const move = (from: number, to: number) => setOrder((o) => moveItem(o, from, to));

  return (
    <form action="/admin/api-management/settings" method="POST" className="flex flex-col gap-4">
      <ol className="flex flex-col gap-2" data-testid="provider-order">
        {order.map((id, index) => {
          const row = byId.get(id)!;
          const role = roleLabel(roles[index]);
          const dim = roles[index].kind !== "tried";
          return (
            <li
              key={id}
              data-id={id}
              data-position={index + 1}
              draggable
              onDragStart={(e) => {
                dragRef.current = id;
                setDragId(id);
                e.dataTransfer.effectAllowed = "move";
                e.dataTransfer.setData("text/plain", id);
              }}
              onDragOver={(e) => {
                e.preventDefault(); // allows the drop
                e.dataTransfer.dropEffect = "move";
                // Reorder live as the dragged row passes over this one.
                const dragging = dragRef.current;
                if (dragging && dragging !== id) setOrder((o) => moveItem(o, o.indexOf(dragging), o.indexOf(id)));
              }}
              onDrop={(e) => {
                e.preventDefault();
                dragRef.current = null;
                setDragId(null);
              }}
              onDragEnd={() => {
                dragRef.current = null;
                setDragId(null);
              }}
              className={`flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border bg-surface px-3 py-3 transition-colors ${
                dragId === id ? "border-accent bg-accent/5 opacity-70" : "border-border"
              } ${dim && dragId !== id ? "opacity-60" : ""}`}
            >
              <span
                aria-hidden
                title="Drag to reorder"
                className="cursor-grab select-none px-1 text-lg leading-none text-foreground/40 active:cursor-grabbing"
              >
                ⠿
              </span>
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-surface-muted text-sm font-bold">
                {index + 1}
              </span>

              <div className="min-w-[11rem] flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold">{row.label}</span>
                  <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${role.cls}`}>{role.text}</span>
                  <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${TONES[row.tone]}`}>{row.status}</span>
                </div>
                <p className="mt-0.5 break-words text-xs text-foreground/50">{row.credit}</p>
              </div>

              {/* On phones the controls drop to their own line instead of squeezing the name. */}
              <div className="ml-auto flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  onClick={() => move(index, index - 1)}
                  disabled={index === 0}
                  aria-label={`Move ${row.label} up`}
                  className="rounded-lg border border-border px-2 py-1 text-xs hover:bg-surface-muted disabled:opacity-30"
                >
                  ▲
                </button>
                <button
                  type="button"
                  onClick={() => move(index, index + 1)}
                  disabled={index === order.length - 1}
                  aria-label={`Move ${row.label} down`}
                  className="rounded-lg border border-border px-2 py-1 text-xs hover:bg-surface-muted disabled:opacity-30"
                >
                  ▼
                </button>
              </div>

              <label className="flex shrink-0 items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  name={`enabled_${id}`}
                  checked={enabled[id]}
                  onChange={(e) => setEnabled((s) => ({ ...s, [id]: e.target.checked }))}
                />
                On
              </label>

              <input type="hidden" name={`priority_${id}`} value={index + 1} />
            </li>
          );
        })}
      </ol>

      <div className="flex flex-wrap items-end justify-between gap-3">
        <label className="flex flex-col gap-1 text-xs font-medium text-foreground/60">
          Providers tried per lookup
          <select
            name="maxProviders"
            value={depth}
            onChange={(e) => setDepth(Number(e.target.value))}
            className="rounded-xl border border-border bg-surface-muted px-3 py-2 text-sm outline-none"
          >
            {Array.from({ length: order.length }, (_, i) => i + 1).map((n) => (
              <option key={n} value={n}>
                {n === 1 ? "1 — no failover" : `${n} — ${RANK_NAMES[0]} + ${n - 1} backup${n > 2 ? "s" : ""}`}
              </option>
            ))}
          </select>
        </label>

        <div className="flex items-center gap-3">
          {dirty && <span className="text-xs font-medium text-amber-600">Unsaved changes</span>}
          <button type="submit" className="brand-gradient rounded-xl px-5 py-2 text-sm font-semibold text-white">
            Save order
          </button>
        </div>
      </div>
    </form>
  );
}
