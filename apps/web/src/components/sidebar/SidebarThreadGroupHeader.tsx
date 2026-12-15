import { useDroppable } from "@dnd-kit/core";
import { cn } from "../../lib/utils";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { threadGroupDropId } from "./threadGroups";

export function SidebarThreadGroupHeader(props: {
  id: string | null;
  name: string;
  count?: number;
  className?: string;
  expanded?: boolean;
  onToggle?: () => void;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: threadGroupDropId(props.id) });
  return (
    <li
      ref={setNodeRef}
      data-thread-selection-safe
      className={cn(
        "list-none rounded-md",
        isOver && "bg-primary/10 ring-1 ring-primary/40",
        props.className,
      )}
    >
      {props.onToggle ? (
        <CollapsibleSectionHeader
          data-sidebar-row={`group:${props.id}`}
          expanded={props.expanded ?? true}
          onClick={props.onToggle}
          tone={isOver ? "accent" : "muted"}
          accessory={<span>{props.count}</span>}
        >
          {props.name}
        </CollapsibleSectionHeader>
      ) : (
        <div className="px-2 py-2 text-xs font-medium text-sidebar-muted-foreground">
          {props.name}
        </div>
      )}
    </li>
  );
}
