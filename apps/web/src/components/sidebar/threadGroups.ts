import type { SidebarListItem } from "../Sidebar.logic";
import type { ClientSettings } from "@t3tools/contracts/settings";

export type ThreadGroups = ClientSettings["sidebarThreadGroups"];

export function assignThreadGroup(
  groups: ThreadGroups,
  keys: readonly string[],
  groupId: string | null,
): ThreadGroups {
  const moving = new Set(keys);
  return groups.map((group) => ({
    ...group,
    threadKeys: [
      ...group.threadKeys.filter((key) => !moving.has(key)),
      ...(group.id === groupId ? keys : []),
    ],
  }));
}

export function reorderThreadGroup(
  groups: ThreadGroups,
  id: string,
  direction: -1 | 1,
): ThreadGroups {
  const ordered = [
    ...groups.filter((group) => group.aboveActive),
    null,
    ...groups.filter((group) => !group.aboveActive),
  ];
  const index = ordered.findIndex((group) => group?.id === id);
  const target = index + direction;
  if (index < 0 || target < 0 || target >= ordered.length) return groups;
  [ordered[index], ordered[target]] = [ordered[target]!, ordered[index]!];
  const active = ordered.indexOf(null);
  return ordered.flatMap((group, i) => (group ? [{ ...group, aboveActive: i < active }] : []));
}

export const threadGroupDropId = (id: string | null) => `thread-group-drop:${id ?? "active"}`;

export function resolveThreadGroupDrop(input: {
  groups: ThreadGroups;
  items: readonly SidebarListItem[];
  sourceKey: string;
  sourcePinned?: boolean;
  targetId: string;
}): { groupId: string | null } | null {
  const source = input.items.find((item) => item.kind === "thread" && item.key === input.sourceKey);
  if (
    input.sourcePinned ||
    source?.kind !== "thread" ||
    source.section === "pinned" ||
    input.sourceKey === input.targetId
  )
    return null;
  let groupId: string | null;
  if (input.targetId === threadGroupDropId(null)) groupId = null;
  else {
    const group = input.groups.find((group) => threadGroupDropId(group.id) === input.targetId);
    if (group) groupId = group.id;
    else {
      const target = input.items.find(
        (item) => item.kind === "thread" && item.key === input.targetId,
      );
      if (target?.kind !== "thread" || target.section !== "active") return null;
      groupId = input.groups.find((group) => group.threadKeys.includes(target.key))?.id ?? null;
    }
  }
  const currentGroupId =
    input.groups.find((group) => group.threadKeys.includes(input.sourceKey))?.id ?? null;
  return currentGroupId === groupId ? null : { groupId };
}
