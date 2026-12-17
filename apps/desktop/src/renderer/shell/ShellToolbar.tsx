// The window toolbar (KAI-087 shell, KAI-091 lane 3 polish): the queue and
// inspector toggles are small drawn icon buttons with tooltips, like Focus
// Queue's header icons; the title sits between them. The disabled search
// stub is gone: the queue rail owns search. KAI-123: `detail` sits right of
// the title (Supervise's counts and back button), so the multiplexer needs no bar of its own.
// KAI-124: `viewMenu` (the View options popover) sits right of the spacer,
// before the inspector toggle. KAI-122 lane D: `badge` (the task under review, TaskBadge.tsx)
// sits between the queue toggle and the title, so switching tasks is one click from it.
import type { ReactNode } from "react";
import { IconPaneLeft, IconPaneRight } from "../queue/icons.js";

export function ShellToolbar(props: {
  title?: string;
  badge?: ReactNode;
  detail?: ReactNode;
  viewMenu?: ReactNode;
  sidebarVisible?: boolean;
  onToggleSidebar?: () => void;
  inspectorVisible?: boolean;
  onToggleInspector?: () => void;
}) {
  const sidebar = props.sidebarVisible ?? true;
  const inspector = props.inspectorVisible ?? false;
  return (
    <>
      {props.onToggleSidebar !== undefined ? (
        <button type="button" className="chrome icon" aria-pressed={sidebar} aria-label={sidebar ? "Hide queue" : "Show queue"} title={sidebar ? "Hide the task queue" : "Show the task queue"} onClick={props.onToggleSidebar}>
          <IconPaneLeft />
        </button>
      ) : null}
      {props.badge}
      <span className="title">{props.title ?? "Tasks"}</span>
      {props.detail}
      <span className="spacer" />
      {props.viewMenu}
      {props.onToggleInspector !== undefined ? (
        <button type="button" className="chrome icon" aria-pressed={inspector} aria-label={inspector ? "Hide inspector" : "Show inspector"} title={inspector ? "Hide task details" : "Show the selected task's details"} onClick={props.onToggleInspector}>
          <IconPaneRight />
        </button>
      ) : null}
    </>
  );
}
