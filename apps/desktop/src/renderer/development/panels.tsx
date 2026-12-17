// KAI-110 lane 4: two read-only workbench panels the Process surfaces open.
//   guideline  - a bundled planning guideline (development.guideline), rendered
//                Markdown marked "Bundled · read-only" as in Focus Queue.
//   projectmap - the selected project's task dependency map. The desktop CSP
//                (default-src 'none', no frame-src, script-src 'self') cannot
//                host project-map.html's inline script, so the panel draws the
//                graph development.map returns (tasks, ghost tasks, edges) as
//                a layered SVG: one column per phase group, dependency order
//                inside each column. development.map also writes the HTML file,
//                which "Open source" shows in the editor.
// Mobile counterpart: none. The phone's Process tab was removed (KAI-186, the maintainer 2026-12-10).
import { useEffect, useMemo, useState } from "react";
import { DEVELOPMENT_PHASES, OUTSIDE_PROCESS_TITLE, PHASE_TITLES, UNPHASED_TITLE } from "@kairos/domain/development";
import { useBridge } from "../bridge.js";
import { getGuideline, type MapEdge, type MapGhost, type MapTask, type ProjectMapResponse } from "../api/development.js";
import { statusLabel } from "../queue/queue-view.js";
import { MarkdownView } from "../viewers/MarkdownView.js";
import { useWorkbenchIntents } from "../workbench/intents.js";
import type { HostPanelProps } from "../workbench/panel-props.js";
import type { PanelParams } from "../workbench/panels.js";
import { useWorkbenchServices } from "../workbench/services.js";
import { requestReveal } from "./context.js";
import { developmentFor, useDevelopment, isUnavailable } from "./model.js";

export function GuidelinePanel(props: HostPanelProps<Extract<PanelParams, { kind: "guideline" }>>) {
  const bridge = useBridge();
  const name = props.params.name;
  // Each read is keyed by its name, so a renamed panel shows Loading until its own read lands.
  const [read, setRead] = useState<{ name: string; value: { text: string; path: string } | { error: string } } | null>(null);
  useEffect(() => {
    let live = true;
    getGuideline(bridge, name).then(
      (g) => { if (live) setRead({ name, value: { text: g.text, path: g.path } }); },
      (e: unknown) => { if (live) setRead({ name, value: { error: isUnavailable(e) ? "The coordinator does not offer planning guidelines yet." : String((e as Error)?.message ?? e) } }); },
    );
    return () => { live = false; };
  }, [bridge, name]);
  const state = read !== null && read.name === name ? read.value : null;
  return (
    <div className="viewer-doc-panel">
      <div className="viewer-doc-toolbar">
        <span className="viewer-doc-path" title={state !== null && "path" in state ? state.path : name}><span className="muted">Guideline /</span> {name}</span>
        <span className="spacer" />
        <span className="dev-readonly" title="This build owns this document. Project-specific contracts can be edited in the Process view.">Bundled · read-only</span>
      </div>
      <div className="viewer-doc-scroll">
        {state === null ? <div className="pane-empty">Loading {name}…</div>
          : "error" in state ? <div className="pane-empty"><div><p>Could not read {name}</p><p className="muted">{state.error}</p></div></div>
          : <MarkdownView source={state.text} documentPath={name} />}
      </div>
    </div>
  );
}

// ----------------------------------------------------------------------- project map layout

export const MAP_NODE = { width: 230, height: 44, columnGap: 70, rowGap: 14, header: 34 };

export type MapNode = { id: string; title: string; status: string | null; agents: number; ghost: boolean; column: number; row: number; x: number; y: number };
export type MapLayout = { columns: string[]; nodes: MapNode[]; edges: { from: MapNode; to: MapNode }[]; width: number; height: number };

/** A phase column; a link with no step is "Outside the process"; no phase is "No phase yet". */
const groupIndex = (phase: string | null | undefined, step: string | null | undefined): number => {
  const i = phase == null ? -1 : (DEVELOPMENT_PHASES as readonly string[]).indexOf(phase);
  if (i < 0) return DEVELOPMENT_PHASES.length;
  return step === null ? DEVELOPMENT_PHASES.length + 1 : i;
};

/**
 * Columns: the five phases, then "No phase yet", then "Outside the process"
 * (empty columns dropped). Inside a column a task follows its prerequisites
 * (Kahn, earliest first, as phase order does). Edges run prerequisite → task.
 */
export function layoutProjectMap(map: Pick<ProjectMapResponse, "tasks" | "ghosts" | "edges">): MapLayout {
  const titles = [...DEVELOPMENT_PHASES.map((p) => PHASE_TITLES[p]), UNPHASED_TITLE, OUTSIDE_PROCESS_TITLE];
  type Item = { id: string; title: string; status: string | null; agents: number; ghost: boolean; group: number };
  const items: Item[] = [
    ...map.tasks.map((t: MapTask) => ({ id: t.id, title: t.title ?? t.id, status: t.status ?? null, agents: t.agents ?? 0, ghost: false, group: groupIndex(t.phase, t.step) })),
    ...map.ghosts.map((g: MapGhost, i) => ({ id: g.id ?? `ghost-${i}`, title: g.title, status: null, agents: 0, ghost: true, group: groupIndex(g.phase, g.step) })),
  ];
  const prereqs = new Map<string, Set<string>>();
  for (const e of map.edges as MapEdge[]) {
    if (!prereqs.has(e.to)) prereqs.set(e.to, new Set());
    prereqs.get(e.to)!.add(e.from);
  }
  const used = [...new Set(items.map((i) => i.group))].sort((a, b) => a - b);
  const nodes: MapNode[] = [];
  used.forEach((group, column) => {
    const members = items.filter((i) => i.group === group);
    const ids = new Set(members.map((m) => m.id));
    const emitted = new Set<string>();
    let row = 0;
    while (emitted.size < members.length) {
      const ready = members.find((m) => !emitted.has(m.id) && [...(prereqs.get(m.id) ?? [])].every((p) => !ids.has(p) || emitted.has(p)))
        ?? members.find((m) => !emitted.has(m.id))!;
      emitted.add(ready.id);
      nodes.push({ id: ready.id, title: ready.title, status: ready.status, agents: ready.agents, ghost: ready.ghost, column, row,
        x: column * (MAP_NODE.width + MAP_NODE.columnGap), y: MAP_NODE.header + row * (MAP_NODE.height + MAP_NODE.rowGap) });
      row += 1;
    }
  });
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const edges = (map.edges as MapEdge[]).flatMap((e) => { const from = byId.get(e.from), to = byId.get(e.to); return from !== undefined && to !== undefined ? [{ from, to }] : []; });
  const rows = Math.max(1, ...nodes.map((n) => n.row + 1));
  return {
    columns: used.map((g) => titles[g]!),
    nodes, edges,
    width: Math.max(1, used.length) * (MAP_NODE.width + MAP_NODE.columnGap) - MAP_NODE.columnGap,
    height: MAP_NODE.header + rows * (MAP_NODE.height + MAP_NODE.rowGap),
  };
}

export function ProjectMapView(props: { map: ProjectMapResponse; onTask: (id: string) => void }) {
  const layout = useMemo(() => layoutProjectMap(props.map), [props.map]);
  const { width: W, height: H } = MAP_NODE;
  const path = (a: MapNode, b: MapNode) => {
    if (a.column === b.column) {
      const x = a.x + W, y1 = a.y + H / 2, y2 = b.y + H / 2;
      return `M${x} ${y1} C${x + 30} ${y1}, ${x + 30} ${y2}, ${x} ${y2}`;
    }
    const [l, r] = a.x < b.x ? [a, b] : [b, a];
    const x1 = l.x + W, x2 = r.x, y1 = l.y + H / 2, y2 = r.y + H / 2, mid = (x1 + x2) / 2;
    return `M${x1} ${y1} C${mid} ${y1}, ${mid} ${y2}, ${x2} ${y2}`;
  };
  return (
    <svg className="dev-map" width={layout.width} height={layout.height} viewBox={`0 0 ${layout.width} ${layout.height}`} role="img" aria-label="Project map">
      <defs><marker id="dev-map-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0 0L8 4L0 8z" className="dev-map-arrowhead" /></marker></defs>
      {layout.columns.map((title, i) => <text key={title} className="dev-map-column" x={i * (W + MAP_NODE.columnGap)} y={16}>{title.toUpperCase()}</text>)}
      {layout.edges.map((e, i) => <path key={i} className="dev-map-edge" d={path(e.from, e.to)} markerEnd="url(#dev-map-arrow)" />)}
      {layout.nodes.map((n) => (
        <g key={n.id} className={`dev-map-node${n.ghost ? " ghost" : ""}`} transform={`translate(${n.x} ${n.y})`} role={n.ghost ? undefined : "button"} tabIndex={n.ghost ? undefined : 0}
          onClick={() => { if (!n.ghost) props.onTask(n.id); }} onKeyDown={(e) => { if (!n.ghost && (e.key === "Enter" || e.key === " ")) props.onTask(n.id); }}>
          <title>{n.ghost ? `Planned work no task covers yet: ${n.title}` : `${n.id}: ${n.title}${n.status !== null ? ` · ${statusLabel(n.status)}` : ""}`}</title>
          <rect width={W} height={H} rx={9} />
          {n.ghost ? null : <circle className={`dev-map-status status-${n.status ?? "backlog"}`} cx={14} cy={H / 2} r={4} />}
          <text className="dev-map-key" x={n.ghost ? 12 : 26} y={17}>{n.ghost ? "planned" : n.id}{n.agents > 0 ? ` · ◉ ${n.agents}` : ""}</text>
          <text className="dev-map-title" x={n.ghost ? 12 : 26} y={33}>{n.title.length > 30 ? `${n.title.slice(0, 29)}…` : n.title}</text>
        </g>
      ))}
    </svg>
  );
}

export function ProjectMapPanel(_props: HostPanelProps<Extract<PanelParams, { kind: "projectmap" }>>) {
  const bridge = useBridge();
  const intents = useWorkbenchIntents();
  const { model } = useWorkbenchServices();
  const dev = useMemo(() => developmentFor(bridge, model), [bridge, model]);
  const snap = useDevelopment(dev);
  // The map is keyed by its project: another project shows "Building" until its own map lands.
  const [built, setBuilt] = useState<{ projectId: string; map: ProjectMapResponse | null } | null>(null);
  const [rebuilding, setRebuilding] = useState(false);
  const projectId = snap.projectId;
  // Build once per project when first shown; Rebuild refreshes it.
  useEffect(() => {
    if (projectId === null) return;
    let live = true;
    void dev.buildMap().then((m) => { if (live) setBuilt({ projectId, map: m }); });
    return () => { live = false; };
  }, [dev, projectId]);
  const current = built !== null && built.projectId === projectId;
  const map = current ? built.map : null;
  const building = rebuilding || (projectId !== null && !current);
  const build = () => {
    if (projectId === null) return;
    setRebuilding(true);
    void dev.buildMap().then((m) => { setBuilt({ projectId, map: m }); setRebuilding(false); });
  };
  return (
    <div className="viewer-doc-panel dev-map-panel">
      <div className="viewer-doc-toolbar">
        <span className="viewer-doc-path">Project map</span>
        <span className="dev-caption">Tasks, dependencies, and planned work</span>
        <span className="spacer" />
        {map !== null && snap.projectId !== null ? (
          <button type="button" onClick={() => (intents.openEditor ?? intents.openDocument)({ kind: "project", project_id: snap.projectId! }, "project-map.html")}>Open source</button>
        ) : null}
        <button type="button" disabled={building || snap.projectId === null} onClick={build}>{building ? "Building…" : "Rebuild"}</button>
      </div>
      <div className="viewer-doc-scroll dev-map-scroll">
        {snap.projectId === null ? <div className="pane-empty">Choose a project in the queue.</div>
          : map === null ? <div className="pane-empty">{building ? "Building the map…" : snap.message ?? "The map is built from the development process; enable it in the Process view."}</div>
          : map.tasks.length === 0 && map.ghosts.length === 0 ? <div className="pane-empty">No tasks yet.</div>
          : <ProjectMapView map={map} onTask={requestReveal} />}
      </div>
    </div>
  );
}
