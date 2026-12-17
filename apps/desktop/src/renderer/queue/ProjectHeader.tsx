// The project header (Focus Queue's queue header): project name with a
// switcher, "N active tasks", the coordinator connection state with its age,
// New Project, and Settings. Reload lives in Settings › Devices (KAI-231).
import { joinDisplayParts } from "@kairos/domain/format-status";
import { isAppProject } from "@kairos/domain/project-rules";
import type { ProjectView } from "@kairos/ksp/ksp";
import type { ListState } from "../load.js";
import { useNow } from "../hooks.js";
import { MenuButton, type MenuItem } from "./Menu.js";
import { syncAge } from "./queue-view.js";
import { IconChevronDown, IconFolderPlus, IconGear } from "./icons.js";
import { SlotCount } from "./SessionSlots.js";

export type Connection = { tone: "live" | "degraded" | "down" | "connecting"; text: string; title: string };

export function connectionState(state: ListState, now: number): Connection {
  const exact = state.syncedAt === null ? "never" : new Date(state.syncedAt).toLocaleTimeString();
  if (state.phase === "failed") return { tone: "down", text: "Coordinator unavailable", title: state.error ?? "kairosd is not reachable" };
  if (state.phase === "loading" || state.phase === "idle") return { tone: "connecting", text: state.syncedAt === null ? "Connecting…" : "Reconnecting…", title: `Last synced ${exact}` };
  if (!state.subscriptionActive) return { tone: "degraded", text: joinDisplayParts(["Snapshot only", `synced ${syncAge(state.syncedAt, now)}`]), title: `Live updates unavailable. Last synced ${exact}` };
  return { tone: "live", text: joinDisplayParts(["Live", `synced ${syncAge(state.syncedAt, now)}`]), title: `Live updates on. Last change ${exact}` };
}

/** KAI-187: All first, then every other project in the coordinator's order. */
export function orderedProjects<T extends { project_id: string }>(projects: readonly T[]): T[] {
  const app = projects.find((p) => isAppProject(p.project_id));
  return app === undefined ? [...projects] : [app, ...projects.filter((p) => p !== app)];
}

export function ProjectHeader(props: {
  state: ListState; onSelectProject: (projectId: string) => void; onNewProject: () => void; onAddRepository?: () => void; onRefresh?: () => void; onSettings?: () => void;
  /** KAI-128: pending launches plus pending or claimed resumes; the "· N scheduled" link shows when above 0. */
  scheduledCount?: number;
  /** KAI-128: opens the Schedule page (Focus Queue CapacityPanelView openSchedule). Without it the count is plain text. */
  onOpenSchedule?: () => void;
}) {
  const { state } = props;
  const now = useNow();
  const project = state.projects.find((p) => p.project_id === state.selectedProjectId) ?? null;
  const connection = connectionState(state, now);
  const count = state.tasks.length;
  const item = (p: ProjectView): MenuItem => ({ label: p.name, checked: p.project_id === state.selectedProjectId, onSelect: () => props.onSelectProject(p.project_id) });
  // KAI-187: All, the app-scope project, leads the menu above a divider; it owns no repository.
  const ordered = orderedProjects(state.projects);
  const app = ordered[0] !== undefined && isAppProject(ordered[0].project_id) ? ordered[0] : null;
  const projectItems = (): MenuItem[] => [
    ...(app === null ? [] : [item(app), { kind: "separator" as const }]),
    ...ordered.filter((p) => p !== app).map(item),
    { kind: "separator" as const },
    ...(project !== null && !isAppProject(project.project_id) && props.onAddRepository !== undefined ? [{ label: `Add repository to ${project.name}…`, onSelect: props.onAddRepository }] : []),
    { label: "New Project…", onSelect: props.onNewProject },
  ];
  return (
    <div className="fq-project-header">
      <div className="fq-project-row">
        <MenuButton className="fq-project-name project-name" ariaLabel={`Project: ${project?.name ?? "none"}. Switch project`} title="Switch project"
          label={<><IconChevronDown size={14} /><span>{project?.name ?? "No project"}</span></>} items={projectItems} />
        <span className="spacer" />
        <span className="fq-active-count">{count} active {count === 1 ? "task" : "tasks"}</span>
        <ScheduledLink count={props.scheduledCount ?? 0} {...(props.onOpenSchedule === undefined ? {} : { onOpen: props.onOpenSchedule })} />
      </div>
      <div className="fq-project-row">
        <span className={`fq-connection tone-${connection.tone}`} title={connection.title}>
          <span className="fq-dot" aria-hidden="true" />
          {connection.text}
        </span>
        <SlotCount slots={state.hostSlots} />
        <span className="spacer" />
        <button type="button" className="fq-icon-button" aria-label="New project" title="New project" onClick={props.onNewProject}><IconFolderPlus /></button>
        {props.onSettings !== undefined ? <button type="button" className="fq-icon-button" aria-label="Settings" title="Settings (⌘,)" onClick={props.onSettings}><IconGear /></button> : null}
      </div>
    </div>
  );
}

/** KAI-128: Focus Queue's capacity-panel "· N scheduled" link (CapacityView.swift); hidden at 0, as there. */
export function ScheduledLink(props: { count: number; onOpen?: () => void }) {
  if (props.count <= 0) return null;
  const text = `· ${props.count} scheduled`;
  if (props.onOpen === undefined) return <span className="fq-scheduled-link">{text}</span>;
  return (
    <button type="button" className="fq-link fq-scheduled-link" aria-label={`Open schedule, ${props.count} scheduled`} title="Open the schedule timeline" onClick={props.onOpen}>{text}</button>
  );
}
