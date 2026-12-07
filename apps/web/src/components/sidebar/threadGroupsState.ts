import { create } from "zustand";
import { updateClientSettings } from "../../hooks/useSettings";
import { toastManager } from "../ui/toast";
import type { ThreadGroups } from "./threadGroups";

export const useGroupsDialog = create<{ threadKeys: readonly string[] | null }>(() => ({
  threadKeys: null,
}));
export function openThreadGroups(threadKeys: readonly string[] = []) {
  useGroupsDialog.setState({ threadKeys });
}

export async function saveThreadGroups(groups: ThreadGroups) {
  try {
    await updateClientSettings({ sidebarThreadGroups: groups });
  } catch {
    toastManager.add({ type: "error", title: "Could not save thread groups" });
  }
}
