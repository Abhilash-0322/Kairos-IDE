// KAI-087 stub: the AppKit-style shell the general UI redesign fills in.
// Regions mirror the Focus Queue layout — task sidebar left, content center,
// inspector right, toolbar on top, status bar at the bottom — while the
// current Sidebar and AgentPane mount unchanged inside their slots. Styling
// lives in shell.css so the CSP's style-src 'self' holds (M13 section 9.1).
import { useRef, type ReactNode } from "react";
import type { QChatDockDrag } from "../qchat/QChatPanel.js";
import { useToolbarFit } from "./toolbar-fit.js";

/** The toolbar row; toolbar-fit.ts keeps it on one line. */
function ToolbarRow(props: { children: ReactNode }) {
  const bar = useRef<HTMLElement | null>(null);
  useToolbarFit(bar);
  return <header ref={bar} className="shell-toolbar">{props.children}</header>;
}

export function AppShell(props: {
  sidebar: ReactNode;
  content: ReactNode;
  toolbar?: ReactNode;
  inspector?: ReactNode;
  statusBar?: ReactNode;
  sidebarVisible?: boolean;
  /** KAI-231: QChat is being dragged; its drop zone shows on the side it can move to. */
  qchatDrag?: QChatDockDrag | null;
}) {
  const { sidebar, content, toolbar, inspector, statusBar, sidebarVisible = true, qchatDrag = null } = props;
  return (
    <div className="shell">
      {sidebarVisible ? <aside className="shell-sidebar">{sidebar}</aside> : null}
      <div className="shell-main">
        {toolbar !== undefined ? <ToolbarRow>{toolbar}</ToolbarRow> : null}
        <div className="shell-content">{content}</div>
        {statusBar !== undefined ? <footer className="shell-statusbar">{statusBar}</footer> : null}
      </div>
      {inspector !== undefined ? <aside className="shell-inspector">{inspector}</aside> : null}
      {qchatDrag !== null ? (
        <div className={`qchat-dock-zone ${qchatDrag.to}${qchatDrag.over ? " over" : ""}`} aria-hidden="true">
          <span>{qchatDrag.over ? "Release to dock" : "Drag here to dock"} QChat on the {qchatDrag.to}</span>
        </div>
      ) : null}
    </div>
  );
}
