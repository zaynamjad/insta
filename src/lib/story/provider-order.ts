/**
 * Pure helpers behind the admin "Provider order" list (drag-and-drop and the
 * ▲▼ buttons), kept out of the React component so they can be unit tested.
 */

/** Returns a copy of `list` with the item at `from` moved to `to`. Out-of-range or no-op moves return the list unchanged. */
export function moveItem<T>(list: readonly T[], from: number, to: number): T[] {
  const copy = [...list];
  if (from === to || from < 0 || to < 0 || from >= copy.length || to >= copy.length) return copy;
  const [item] = copy.splice(from, 1);
  copy.splice(to, 0, item);
  return copy;
}

export const RANK_NAMES = ["Primary", "Secondary", "3rd", "4th", "5th"] as const;

export interface OrderRowState {
  id: string;
  /** Switched on in the admin. */
  enabled: boolean;
  /** Can actually serve requests right now: has an API key (or, for Instaloader, is switched on and configured). */
  ready: boolean;
}

export type RowRole =
  | { kind: "tried"; position: number } // 1 = Primary, 2 = Secondary, …
  | { kind: "standby" } // usable, but beyond the "providers tried per lookup" depth
  | { kind: "disabled" }
  | { kind: "unavailable" }; // enabled but no key / not configured

/**
 * What each row in the list will actually do, given the current order and
 * depth: the first `maxProviders` rows that are enabled and ready are tried
 * (in order); further usable rows are on standby; the rest are skipped.
 */
export function describeRoles(rows: readonly OrderRowState[], maxProviders: number): RowRole[] {
  let position = 0;
  return rows.map((r): RowRole => {
    if (!r.enabled) return { kind: "disabled" };
    if (!r.ready) return { kind: "unavailable" };
    position += 1;
    return position <= maxProviders ? { kind: "tried", position } : { kind: "standby" };
  });
}
