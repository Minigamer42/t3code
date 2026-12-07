import { describe, expect, it } from "vite-plus/test";
import {
  assignThreadGroup,
  reorderThreadGroup,
  resolveThreadGroupDrop,
  threadGroupDropId,
  type ThreadGroups,
} from "./threadGroups";

const groups: ThreadGroups = [
  { id: "a", name: "Research", aboveActive: true, threadKeys: ["local:1", "remote:1"] },
  { id: "b", name: "Later", aboveActive: false, threadKeys: [] },
];

describe("thread groups", () => {
  it("moves scoped threads between groups and back to Active without removing empty destinations", () => {
    const moved = assignThreadGroup(groups, ["local:1"], "b");
    expect(moved.map((g) => g.threadKeys)).toEqual([["remote:1"], ["local:1"]]);
    expect(assignThreadGroup(moved, ["local:1"], null).map((g) => g.threadKeys)).toEqual([
      ["remote:1"],
      [],
    ]);
    expect(groups[0]!.threadKeys).toEqual(["local:1", "remote:1"]);
  });

  it("reorders groups across Active and past each other, keeping both boundaries stable", () => {
    const above = reorderThreadGroup(groups, "b", -1);
    expect(above.map((g) => [g.id, g.aboveActive])).toEqual([
      ["a", true],
      ["b", true],
    ]);
    const first = reorderThreadGroup(above, "b", -1);
    expect(first.map((g) => g.id)).toEqual(["b", "a"]);
    expect(reorderThreadGroup(first, "b", -1)).toBe(first);
    expect(reorderThreadGroup(groups, "b", 1)).toBe(groups);
    expect(reorderThreadGroup(groups, "a", 1).map((g) => [g.id, g.aboveActive])).toEqual([
      ["a", false],
      ["b", false],
    ]);
  });
});

it("resolves header and row drops, including empty groups and the return to Active", () => {
  const items = [
    { kind: "thread", key: "local:1", section: "active" },
    { kind: "thread", key: "remote:1", section: "active" },
    { kind: "thread", key: "local:2", section: "active" },
    { kind: "thread", key: "local:pin", section: "pinned" },
    { kind: "thread", key: "local:parked", section: "settled" },
  ] as const;
  const drop = (sourceKey: string, targetId: string) =>
    resolveThreadGroupDrop({ groups, items, sourceKey, targetId });
  expect(drop("local:2", threadGroupDropId("a"))).toEqual({ groupId: "a" });
  expect(drop("local:1", threadGroupDropId("b"))).toEqual({ groupId: "b" });
  expect(drop("local:2", "remote:1")).toEqual({ groupId: "a" });
  expect(drop("local:1", threadGroupDropId(null))).toEqual({ groupId: null });
  expect(drop("local:1", "local:2")).toEqual({ groupId: null });
  expect(drop("local:parked", threadGroupDropId("b"))).toEqual({ groupId: "b" });
  expect(drop("local:pin", threadGroupDropId("a"))).toBeNull();
  expect(
    resolveThreadGroupDrop({
      groups,
      items,
      sourceKey: "local:parked",
      sourcePinned: true,
      targetId: threadGroupDropId("b"),
    }),
  ).toBeNull();
  expect(drop("local:1", "local:pin")).toBeNull();
  expect(drop("local:1", "remote:1")).toBeNull();
  expect(drop("local:1", threadGroupDropId("deleted"))).toBeNull();
  expect(drop("local:1", "local:1")).toBeNull();
});
