import { describe, expect, it } from "vitest";
import { describeRoles, moveItem } from "../provider-order";

describe("moveItem", () => {
  const list = ["a", "b", "c", "d", "e"];

  it("moves an item down, up, to the top and to the bottom", () => {
    expect(moveItem(list, 0, 2)).toEqual(["b", "c", "a", "d", "e"]);
    expect(moveItem(list, 3, 1)).toEqual(["a", "d", "b", "c", "e"]);
    expect(moveItem(list, 4, 0)).toEqual(["e", "a", "b", "c", "d"]);
    expect(moveItem(list, 0, 4)).toEqual(["b", "c", "d", "e", "a"]);
  });

  it("is a no-op for the same or out-of-range positions, and never mutates its input", () => {
    expect(moveItem(list, 2, 2)).toEqual(list);
    expect(moveItem(list, -1, 2)).toEqual(list);
    expect(moveItem(list, 1, 9)).toEqual(list);
    expect(list).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("keeps every item exactly once, whatever the moves", () => {
    let order = [...list];
    for (const [from, to] of [[0, 3], [4, 1], [2, 0], [1, 4], [3, 3]]) order = moveItem(order, from, to);
    expect([...order].sort()).toEqual(list);
  });
});

describe("describeRoles", () => {
  // The three providers, as the admin list shows them.
  const rows = [
    { id: "rocketapi", enabled: true, ready: false }, // no key
    { id: "hikerapi", enabled: false, ready: true }, // switched off
    { id: "scrapecreators", enabled: true, ready: true },
  ];

  it("numbers only the providers that will really be tried, in order", () => {
    expect(describeRoles(rows, 2)).toEqual([{ kind: "unavailable" }, { kind: "disabled" }, { kind: "tried", position: 1 }]);
  });

  it("depth 1 = only the Primary is tried; usable providers beyond the depth are on standby", () => {
    const allReady = rows.map((r) => ({ ...r, enabled: true, ready: true }));
    expect(describeRoles(allReady, 1)).toEqual([{ kind: "tried", position: 1 }, { kind: "standby" }, { kind: "standby" }]);
    expect(describeRoles(allReady, 2).map((r) => r.kind)).toEqual(["tried", "tried", "standby"]);
    expect(describeRoles(allReady, 3).filter((r) => r.kind === "tried")).toHaveLength(3);
    expect(describeRoles(allReady, 3).some((r) => r.kind === "standby")).toBe(false);
  });
});
