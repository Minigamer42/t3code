import { useGroupsDialog } from "./threadGroupsState";
import { randomUUID } from "../../lib/utils";
import { useState } from "react";
import { useClientSettings, updateClientSettings } from "../../hooks/useSettings";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogPanel,
} from "../ui/dialog";
import { assignThreadGroup, reorderThreadGroup, type ThreadGroups } from "./threadGroups";

export function ThreadGroupsDialogHost() {
  const keys = useGroupsDialog((state) => state.threadKeys);
  return keys === null ? null : <ThreadGroupsDialog threadKeys={keys} />;
}

function ThreadGroupsDialog({ threadKeys }: { threadKeys: readonly string[] }) {
  const groups = useClientSettings((s) => s.sidebarThreadGroups);
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const save = async (next: ThreadGroups) => {
    try {
      await updateClientSettings({ sidebarThreadGroups: next });
      setError(null);
      return true;
    } catch {
      setError("Could not save thread groups. Please try again.");
      return false;
    }
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) useGroupsDialog.setState({ threadKeys: null });
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>Thread groups</DialogTitle>
          <DialogDescription>
            Split Active into your own groups. Empty groups stay available in Move to group.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-3">
            {[
              ...groups.filter((g) => g.aboveActive),
              null,
              ...groups.filter((g) => !g.aboveActive),
            ].map((group) =>
              group === null ? (
                <div key="active" className="text-sm font-medium">
                  Active
                </div>
              ) : (
                <div key={group.id} className="flex items-center gap-2">
                  <Input
                    aria-label="Group name"
                    defaultValue={group.name}
                    onBlur={(e) => {
                      const name = e.target.value.trim();
                      if (name && name !== group.name)
                        void save(groups.map((g) => (g.id === group.id ? { ...g, name } : g)));
                      else e.target.value = group.name;
                    }}
                  />
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={`Move ${group.name} up`}
                    onClick={() => void save(reorderThreadGroup(groups, group.id, -1))}
                  >
                    ↑
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={`Move ${group.name} down`}
                    onClick={() => void save(reorderThreadGroup(groups, group.id, 1))}
                  >
                    ↓
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => void save(groups.filter((g) => g.id !== group.id))}
                  >
                    Delete
                  </Button>
                </div>
              ),
            )}
            <form
              className="flex gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                const trimmed = name.trim();
                if (!trimmed) return;
                const id = randomUUID();
                void save(
                  assignThreadGroup(
                    [...groups, { id, name: trimmed, aboveActive: false, threadKeys: [] }],
                    threadKeys,
                    id,
                  ),
                ).then((saved) => {
                  if (saved) setName("");
                });
              }}
            >
              <Input
                aria-label="New group name"
                placeholder="New group name"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
              <Button type="submit" size="sm" disabled={!name.trim()}>
                Create group
              </Button>
            </form>
            <p className="text-xs text-muted-foreground">
              Deleting a group returns its threads to Active. Working, Snoozed, Settled, and pinned
              threads keep their usual behavior.
            </p>
            {error && <p role="alert">{error}</p>}
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
