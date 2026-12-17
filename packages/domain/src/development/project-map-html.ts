// KAI-110 lane 2: renders a ProjectMap as a textbook-style tree on one self-contained dark HTML
// page, ported from Focus Queue's ProjectMapHTML.swift. The root card is the project and a
// milestone picker; the map shows one milestone's tree at a time, opening on the current phase.
// The markup holds a finished static layout of the current milestone; the inline script
// (PROJECT_MAP_SCRIPT, verbatim from ProjectMapScript.swift) adds the picker, collapsing, hover
// highlighting, and live agents.
//
// Kairos differences, all mechanical: the generator meta says "Kairos project map"; and with no
// WebKit message handler the script's task actions post `{ kairosProjectMap: message }` to the
// parent window (the Kairos viewer frame), where Focus Queue had `focusQueueMap`.
import { joinDisplayParts } from "../format-status.js";
import { PROJECT_MAP_SCRIPT, PROJECT_MAP_TEMPLATE, PROVIDER_MARKS } from "./project-map-assets.js";
import { MAP_STATE_LABELS, mapAgentState, mapNodeTaskID, type MapNode, type ProjectMap } from "./project-map.js";

export const MAP_LAYOUT = {
  nodeWidth: 176, nodeHeight: 74, rootWidth: 260, rootHeight: 76,
  // Slightly tight: 10 px between cards, 58 px between ranks.
  slotWidth: 186, rankHeight: 132, left: 120, top: 46, margin: 40,
} as const;
export const MAP_GENERATOR = "Kairos project map";

const FQ_GENERATOR = "Focus Queue project map";
const WEBKIT_SEND = "  function send(message) {\n    var handler = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.focusQueueMap;\n    if (handler) handler.postMessage(message);\n  }";
const KAIROS_SEND = "  function send(message) {\n    var handler = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.focusQueueMap;\n    if (handler) handler.postMessage(message);\n    else if (window.parent && window.parent !== window) window.parent.postMessage({ kairosProjectMap: message }, '*');\n  }";

/** The interaction script as Kairos ships it (see the header). */
export const KAIROS_MAP_SCRIPT = PROJECT_MAP_SCRIPT.split(FQ_GENERATOR).join(MAP_GENERATOR).split(WEBKIT_SEND).join(KAIROS_SEND);

type Kind = { root: true } | { root: false; node: MapNode; index: number };

class TreeNode {
  children: TreeNode[] = [];
  rank = 0;
  slots = 1;
  centerX = 0;
  readonly id: string;
  readonly kind: Kind;
  readonly lane: number;
  constructor(id: string, kind: Kind, lane: number) { this.id = id; this.kind = kind; this.lane = lane; }
  get width(): number { return this.kind.root ? MAP_LAYOUT.rootWidth : MAP_LAYOUT.nodeWidth; }
  get height(): number { return this.kind.root ? MAP_LAYOUT.rootHeight : MAP_LAYOUT.nodeHeight; }
  get y(): number { return MAP_LAYOUT.top + this.rank * MAP_LAYOUT.rankHeight; }
  get x(): number { return this.centerX - this.width / 2; }
  get isGhost(): boolean { return !this.kind.root && this.kind.node.kind === "ghost"; }
  get order(): number { return this.kind.root ? 0 : this.kind.index; }
}

/** `%.1f`. */
export const f = (value: number): string => value.toFixed(1);

export function escapeHTML(text: string): string {
  return text.split("&").join("&amp;").split("<").join("&lt;").split(">").join("&gt;").split("\"").join("&quot;");
}

/** Swift's `rounded()`: half away from zero. */
const roundHalfAway = (v: number): number => Math.sign(v) * Math.round(Math.abs(v));
export const percent = (value: number): string => `${roundHalfAway(value * 100)}%`;
const bar = (value: number): string => `<i class="bar"><i style="width:${f(Math.min(1, Math.max(0, value)) * 100)}%"></i></i>`;

export function statusGroup(status: string): string {
  switch (status.toLowerCase()) {
    case "missing": return "ghost";
    case "resolved": case "done": case "completed": case "closed": case "merged": case "deployed": case "accepted": return "done";
    case "cancelled": case "canceled": return "cancel";
    case "blocked": case "failed": return "blocked";
    case "review": case "qa": case "in-review": case "testing": case "draft": return "review";
    case "in-progress": case "in progress": case "active": case "working": case "implementation": return "active";
    default: return "idle";
  }
}

export const isFinished = (n: MapNode): boolean => n.kind === "task" && ["done", "cancel"].includes(statusGroup(n.status));

/** Completion credit per status; ghosts count as not started; cancelled work not at all. */
export function credit(n: MapNode): number | null {
  switch (statusGroup(n.status)) {
    case "done": return 1;
    case "review": return 0.75;
    case "active": return 0.4;
    case "blocked": return 0.3;
    case "cancel": return null;
    default: return 0;
  }
}

/** Percent complete per lane and for the project. */
export interface MapProgress {
  lanes: Map<number, number>;
  project: number;
  estimatedSize: number;
}

export function mapProgress(map: ProjectMap): MapProgress {
  const lanes = new Map<number, number>();
  let done = 0;
  let size = 0;
  const plannedSizes: number[] = [];
  let unplanned = 0;
  map.lanes.forEach((lane, index) => {
    // Cards hung under a folder or module repeat work counted elsewhere.
    const credits = map.nodes.filter((n) => n.lane === index && (n.parent ?? null) === null).map(credit).filter((c): c is number => c !== null);
    if (credits.length === 0) {
      if (!lane.isTrack) { unplanned += 1; lanes.set(index, 0); }
      return;
    }
    const sum = credits.reduce((a, b) => a + b, 0);
    lanes.set(index, sum / credits.length);
    // Modules summarize the same work the phases hold.
    if (lane.role === "modules") return;
    done += sum;
    size += credits.length;
    if (!lane.isTrack) plannedSizes.push(credits.length);
  });
  const estimatedSize = plannedSizes.length === 0 ? 0 : plannedSizes.reduce((a, b) => a + b, 0) / plannedSizes.length;
  size += estimatedSize * unplanned;
  return { lanes, project: size > 0 ? done / size : 0, estimatedSize };
}

/** Milestones the picker lists: every gating one, and tracks with work. */
const shownLanes = (map: ProjectMap): number[] => map.lanes.map((_, i) => i).filter((i) => !map.lanes[i]!.isTrack || map.nodes.some((n) => n.lane === i));

/** "48 tasks · 44%", "13 modules · 6%", "not planned yet · ≈7 tasks". */
export function laneDetail(map: ProjectMap, index: number, progress: MapProgress): string {
  const lane = map.lanes[index];
  if (lane === undefined) return "";
  const count = map.nodes.filter((n) => n.lane === index && (n.parent ?? null) === null).length;
  if (count === 0) return joinDisplayParts(["not planned yet", `≈${roundHalfAway(progress.estimatedSize)} tasks`]);
  const noun = lane.role === "modules" ? "module" : lane.role === "planning" ? "item" : "task";
  return joinDisplayParts([`${count} ${noun}${count === 1 ? "" : "s"}`, percent(progress.lanes.get(index) ?? 0), ...(lane.isTrack ? ["not gating"] : [])]);
}

export function mapCard(node: MapNode, index: number, neighbours: ReadonlySet<number>, x: number, y: number,
  parent = "root", lane = "", rank = 1, hidden = false): string {
  const group = statusGroup(node.status);
  const isFile = node.kind === "file";
  const ghostLike = node.kind === "ghost" || (isFile && node.status === "missing");
  const classes = ["node", ghostLike ? "ghost" : `s-${group}`];
  if (isFile) classes.push("doc");
  if (isFinished(node)) classes.push("fin");
  if (ghostLike) classes.push("gh");
  const label = isFile ? "doc"
    : node.kind === "module" ? "module"
    : node.kind === "ghost" ? (node.leaves.length === 0 ? "module" : `leaf ${node.leaves.join(", ")}`)
    : (node.ref ?? node.id);
  const pill = isFile
    ? (node.status === "missing" ? "not written" : node.status)
    : node.status === "missing" ? "no task" : node.status.split("-").join(" ");
  const title = node.kind === "ghost" ? node.title.replace(/^\S+\.\s/, "") : node.title;
  const details: string[] = [];
  const facts: string[] = [];
  if (node.kind === "task" && node.leaves.length > 0) facts.push(`Plan ${node.leaves.join(", ")}`);
  if (node.phase !== null) facts.push(node.phase);
  if (facts.length > 0) details.push(`<div class="meta">${escapeHTML(joinDisplayParts(facts))}</div>`);
  if (node.gate !== null) details.push(`<div class="meta">Gate: ${escapeHTML(node.gate)}</div>`);
  if (node.reason !== null) details.push(`<div class="meta">${escapeHTML(node.reason)}</div>`);
  let summary: string;
  if (node.kind === "task") {
    const count = node.agents.length;
    summary = count === 0 ? "No agents" : `${count} agent${count === 1 ? "" : "s"}`;
    if (count === 0) details.push(`<div class="meta">No agent has worked on this task yet.</div>`);
    for (const agent of node.agents) {
      let row = `<div class="agent"><div>${joinDisplayParts([`<b>${escapeHTML(agent.title)}</b>`, escapeHTML(agent.provider), escapeHTML(agent.status)])}</div>`;
      if (agent.attention !== null) row += `<div class="meta">${escapeHTML(agent.attention)}</div>`;
      if (agent.summary !== "") row += `<div class="meta clamp">${escapeHTML(agent.summary)}</div>`;
      details.push(`${row}</div>`);
    }
  } else {
    summary = node.kind === "module" ? "Module" : isFile ? "Document" : "Planned work";
  }
  const tooltip = escapeHTML([title, ...(node.gate === null ? [] : [`Gate: ${node.gate}`]), ...(isFile && node.reason !== null ? [node.reason] : [])].join("\n"));
  const taskID = mapNodeTaskID(node);
  const task = taskID === null ? "" : ` data-task="${escapeHTML(taskID)}"`;
  // One mark per unfinished agent, colored by state, in a strip under the card.
  const live = node.agents.map((agent) => {
    const state = mapAgentState(agent.status, agent.attentionKind ?? null);
    if (state === null) return "";
    return `<i class="pv ${state}" title="${joinDisplayParts([`${escapeHTML(agent.title)} (${escapeHTML(agent.provider)})`, MAP_STATE_LABELS[state]])}"><svg viewBox="0 0 24 24"><use href="#pv-${escapeHTML(agent.provider)}"/></svg></i>`;
  }).join("");
  const more = node.kind === "task"
    ? `<button class="more" type="button" title="Task actions" aria-label="Task actions for ${escapeHTML(taskID ?? node.id)}">⋯</button>`
    : "";
  const near = [...neighbours].sort((a, b) => a - b).map(String).join(" ");
  const foot = isFile
    ? (node.path !== null && node.path !== undefined
      ? `<div class="foot"><a class="open" href="${escapeHTML(node.path)}">Open ↗</a></div>`
      : `<div class="foot"><span class="meta">${escapeHTML(node.reason ?? "")}</span></div>`)
    : `<details><summary>${summary}<span class="act"></span></summary><div class="panel">${details.join("")}</div></details>`;
  return `<div class="${classes.join(" ")}" id="n${index}" data-id="${escapeHTML(node.id)}" data-node="${escapeHTML(node.id)}" data-kind="item" data-parent="${escapeHTML(parent)}" data-lane="${lane}" data-rank="${rank}"${near === "" ? "" : ` data-near="${near}"`}${task} style="left:${f(x)}px;top:${f(y)}px${hidden ? ";display:none" : ""}" title="${tooltip}"><div class="top"><span class="id">${escapeHTML(label)}</span>${more}<span class="pill ${ghostLike ? "ghost" : `s-${group}`}">${escapeHTML(pill)}</span></div><div class="title">${escapeHTML(title)}</div>${foot}${node.kind === "task" ? `<div class="agents">${live}</div>` : ""}</div>`;
}

/** Provider marks and activity glyphs, referenced by `<use href="#…">`. */
export function iconDefinitions(): string {
  const providers = Object.entries(PROVIDER_MARKS).map(([name, path]) =>
    `<symbol id="pv-${name}" viewBox="0 0 24 24"><path fill="currentColor" d="${path}"/></symbol>`);
  // 16-unit stroke glyphs: a page, a pencil, a prompt, a check, a lens, a fork, a list, and three dots.
  const glyphs: [string, string][] = [
    ["reading", "M4 2h6l3 3v9H4z M10 2v3h3 M6 8h5 M6 11h5"],
    ["editing", "M3 13l1-3 7-7 2 2-7 7z M10 4l2 2"],
    ["running", "M2 3h12v10H2z M4 6l2 2-2 2 M8 10h3"],
    ["testing", "M8 1.5a6.5 6.5 0 1 0 0.01 0z M5 8l2 2 4-4"],
    ["researching", "M7 2.5a4.5 4.5 0 1 0 0.01 0z M10.3 10.3L14 14"],
    ["delegating", "M4 2v12 M4 8c4 0 6-2 8-5 M12 3v3 M12 3H9"],
    ["planning", "M5 4h8 M5 8h8 M5 12h8 M2.5 4h.5 M2.5 8h.5 M2.5 12h.5"],
    ["working", "M3.5 8h.5 M7.75 8h.5 M12 8h.5"],
  ];
  const activities = glyphs.map(([name, path]) =>
    `<symbol id="act-${name}" viewBox="0 0 16 16"><path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" d="${path}"/></symbol>`);
  return [...providers, ...activities].join("");
}

/** Local `yyyy-MM-dd HH:mm`. */
function stamp(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** The page without its "generated" time, to tell real changes apart. */
export const withoutStamp = (html: string): string => html.replace(/ · generated \d{4}-\d{2}-\d{2} \d{2}:\d{2}/g, "");

/** Swift's `.formatted()` of a Double in the layout JSON: whole numbers print as "176.0". */
const jsonNumber = (v: number): string => (Number.isInteger(v) ? v.toFixed(1) : String(v));

export function renderProjectMap(map: ProjectMap): string {
  const L = MAP_LAYOUT;
  const indexOf = new Map<string, number>();
  map.nodes.forEach((n, i) => { if (!indexOf.has(n.id)) indexOf.set(n.id, i); });
  const root = new TreeNode("root", { root: true }, -1);
  const byID = new Map<string, TreeNode>();
  const treeEdges = new Set<string>();
  const lanes = shownLanes(map);
  const current = (map.currentLane !== null && map.currentLane !== undefined && lanes.includes(map.currentLane) ? map.currentLane : null) ?? lanes[0] ?? 0;

  for (const laneIndex of lanes) {
    const lane = map.lanes[laneIndex]!;
    const nodes = map.nodes.filter((n) => n.lane === laneIndex);
    const ids = new Set(nodes.map((n) => n.id));
    const preds = new Map<string, string[]>();
    for (const e of map.edges) if (ids.has(e.from) && ids.has(e.to)) preds.set(e.to, [...(preds.get(e.to) ?? []), e.from]);
    const depth = new Map<string, number>();
    const visiting = new Set<string>();
    const depthOf = (id: string): number => {
      const known = depth.get(id);
      if (known !== undefined) return known;
      if (visiting.has(id)) return 0;
      visiting.add(id);
      const values = (preds.get(id) ?? []).map((p) => depthOf(p) + 1);
      const value = values.length === 0 ? 0 : Math.max(...values);
      visiting.delete(id);
      depth.set(id, value);
      return value;
    };
    for (const n of nodes) byID.set(n.id, new TreeNode(n.id, { root: false, node: n, index: indexOf.get(n.id) ?? 0 }, laneIndex));
    for (const n of nodes) {
      const tree = byID.get(n.id)!;
      const parentID = n.parent ?? null;
      if (parentID !== null && ids.has(parentID) && byID.has(parentID)) {
        byID.get(parentID)!.children.push(tree);
        continue;
      }
      // The parent is the prerequisite exactly one level up, earliest in plan order.
      const own = depthOf(n.id);
      const candidates = (preds.get(n.id) ?? []).filter((p) => depthOf(p) === own - 1);
      const parent = candidates.length === 0 ? null
        : candidates.reduce((best, p) => ((indexOf.get(p) ?? 0) < (indexOf.get(best) ?? 0) ? p : best));
      const anchor = lane.defaultParent ?? null;
      if (parent !== null && byID.has(parent)) {
        byID.get(parent)!.children.push(tree);
        treeEdges.add(`${parent}\u0001${n.id}`);
      } else if (n.kind !== "file" && anchor !== null && anchor !== n.id && byID.has(anchor)) {
        // Planning tasks hang under the development plan; documents stay top-level.
        byID.get(anchor)!.children.push(tree);
      } else {
        root.children.push(tree);
      }
    }
  }
  for (const node of [...byID.values(), root]) {
    node.children.sort((a, b) => (a.lane !== b.lane ? a.lane - b.lane : a.order - b.order));
  }
  const assignRanks = (node: TreeNode, rank: number) => { node.rank = rank; for (const c of node.children) assignRanks(c, rank + 1); };
  assignRanks(root, 0);

  // Static layout of the current milestone only; the script lays out the rest.
  const kids = (node: TreeNode): TreeNode[] => (node === root ? node.children.filter((c) => c.lane === current) : node.children);
  const measure = (node: TreeNode): number => {
    const children = kids(node);
    node.slots = children.length === 0 ? 1 : children.map(measure).reduce((a, b) => a + b, 0);
    return node.slots;
  };
  const place = (node: TreeNode, start: number) => {
    node.centerX = L.left + (start + node.slots / 2) * L.slotWidth;
    let cursor = start;
    for (const child of kids(node)) { place(child, cursor); cursor += child.slots; }
  };
  measure(root);
  place(root, 0);
  const all: TreeNode[] = [];
  const collect = (node: TreeNode) => { all.push(node); node.children.forEach(collect); };
  collect(root);
  const visible = new Set<string>();
  const reveal = (node: TreeNode) => { visible.add(node.id); kids(node).forEach(reveal); };
  reveal(root);
  const maxRank = Math.max(0, ...all.map((n) => n.rank));
  const shownRank = Math.max(0, ...all.filter((n) => visible.has(n.id)).map((n) => n.rank));
  const width = L.left + root.slots * L.slotWidth + L.margin;
  const height = L.top + shownRank * L.rankHeight + L.nodeHeight + L.margin + 30;

  // Rank bands with labels, alternating so ranks read at a glance.
  const bands: string[] = [];
  for (let rank = 0; rank <= Math.max(1, maxRank); rank++) {
    const y = L.top + rank * L.rankHeight - 34;
    const name = rank === 0 ? "project and milestone" : rank === 1 ? "first items" : `depends on rank ${rank - 1}`;
    const hidden = rank > shownRank ? ";display:none" : "";
    bands.push(`<div class="band${rank % 2 === 0 ? " even" : ""}" data-rank="${rank}" style="top:${f(y)}px;height:${f(L.rankHeight)}px;width:${f(width)}px${hidden}"><div class="ranklabel" title="${name}">R${rank}</div></div>`);
  }

  // Edges: straight lines from a parent's bottom center to a child's top center.
  const lines: string[] = [];
  const neighbours = new Map<number, Set<number>>();
  const segment = (a: TreeNode, b: TreeNode): [number, number, number, number] => {
    if (b.rank > a.rank) return [a.centerX, a.y + a.height, b.centerX, b.y - 3];
    if (b.rank < a.rank) return [a.centerX, a.y, b.centerX, b.y + b.height + 3];
    const forward = b.centerX > a.centerX;
    return [forward ? a.x + a.width : a.x, a.y + a.height / 2, forward ? b.x - 3 : b.x + b.width + 3, b.y + b.height / 2];
  };
  const off = (a: TreeNode, b: TreeNode): string => (visible.has(a.id) && visible.has(b.id) ? "" : " off");
  for (const node of all) {
    for (const child of node.children) {
      if (treeEdges.has(`${node.id}\u0001${child.id}`)) continue;
      const [x1, y1, x2, y2] = segment(node, child);
      lines.push(`<line class="struct${child.isGhost ? " gh" : ""}${off(node, child)}" data-from="${escapeHTML(node.id)}" data-to="${escapeHTML(child.id)}" x1="${f(x1)}" y1="${f(y1)}" x2="${f(x2)}" y2="${f(y2)}"/>`);
    }
  }
  for (const edge of map.edges) {
    const a = byID.get(edge.from);
    const b = byID.get(edge.to);
    if (a === undefined || b === undefined || a.kind.root || b.kind.root) continue;
    const i = a.kind.index;
    const j = b.kind.index;
    if (!neighbours.has(i)) neighbours.set(i, new Set());
    if (!neighbours.has(j)) neighbours.set(j, new Set());
    neighbours.get(i)!.add(j);
    neighbours.get(j)!.add(i);
    const isTree = treeEdges.has(`${edge.from}\u0001${edge.to}`);
    const classes = ["dep", isTree ? "tree" : "extra", `e${i}`, `e${j}`];
    if (a.kind.node.kind === "ghost" || b.kind.node.kind === "ghost") classes.push("gh", "dash");
    if (isFinished(a.kind.node) || isFinished(b.kind.node)) classes.push("fin");
    if (off(a, b) !== "") classes.push("off");
    const [x1, y1, x2, y2] = segment(a, b);
    lines.push(`<line class="${classes.join(" ")}" data-from="${escapeHTML(edge.from)}" data-to="${escapeHTML(edge.to)}" x1="${f(x1)}" y1="${f(y1)}" x2="${f(x2)}" y2="${f(y2)}"/>`);
  }

  const progress = mapProgress(map);
  const parentOf = new Map<string, string>();
  for (const node of all) for (const child of node.children) parentOf.set(child.id, node.id);
  const cards: string[] = [];
  const options: string[] = [];
  for (const laneIndex of lanes) {
    const lane = map.lanes[laneIndex]!;
    const share = progress.lanes.get(laneIndex) ?? 0;
    const detail = laneDetail(map, laneIndex, progress);
    const isCurrent = laneIndex === map.currentLane;
    options.push(`<button type="button" class="opt${laneIndex === current ? " on" : ""}${lane.isTrack ? " track" : ""}" data-lane="lane${laneIndex}" data-title="${escapeHTML(lane.title)}" data-detail="${escapeHTML(detail)}" data-share="${f(share * 100)}" title="${escapeHTML(lane.fullTitle ?? lane.title)}"><b>${escapeHTML(lane.title)}${isCurrent ? "<em>now</em>" : ""}</b><span>${escapeHTML(detail)}<span class="live"></span></span>${bar(share)}</button>`);
  }
  for (const node of all) {
    if (node.kind.root) {
      const lane = map.lanes[current];
      const detail = laneDetail(map, current, progress);
      cards.push(`<div class="root" id="root" data-node="root" data-kind="root" data-rank="0" data-current="lane${current}" style="left:${f(node.x)}px;top:${f(node.y)}px" title="Click to choose a milestone"><span class="proj">${joinDisplayParts([escapeHTML(map.projectName), percent(progress.project)])}</span><b><span class="sel">${escapeHTML(lane?.title ?? "No milestones")}</span><i class="caret">▾</i></b><span class="det">${escapeHTML(detail)}<span class="live"></span></span>${bar(progress.lanes.get(current) ?? 0)}</div>`);
    } else {
      const item = node.kind.node;
      cards.push(mapCard(item, node.kind.index, neighbours.get(node.kind.index) ?? new Set(), node.x, node.y,
        parentOf.get(node.id) ?? "root", `lane${item.lane}`, node.rank, !visible.has(node.id)));
    }
  }

  const layoutJSON = `{"slot":${jsonNumber(L.slotWidth)},"rank":${jsonNumber(L.rankHeight)},"sub":${jsonNumber(L.nodeHeight + 22)},"top":${jsonNumber(L.top)},"left":${jsonNumber(L.left)},"margin":${jsonNumber(L.margin)},"sizes":{"root":[${jsonNumber(L.rootWidth)},${jsonNumber(L.rootHeight)}],"item":[${jsonNumber(L.nodeWidth)},${jsonNumber(L.nodeHeight)}]}}`;
  const tasks = map.nodes.filter((n) => n.kind === "task" && (n.ref ?? null) === null);
  const open = tasks.filter((n) => !isFinished(n)).length;
  const ghosts = map.nodes.filter((n) => n.kind === "ghost").length;
  const summary = joinDisplayParts([`${percent(progress.project)} complete`, `${tasks.length} tasks (${open} open)`, `${ghosts} ghost tasks`,
    map.planFile === null ? "no development plan file" : `plan: ${map.planFile}`, `generated ${stamp(map.generatedAt)}`]);

  const slots: Record<string, string> = {
    TITLE: escapeHTML(`${map.projectName} project map`),
    HEADING: escapeHTML(joinDisplayParts([map.projectName, "project map"])),
    SUMMARY: escapeHTML(summary),
    WIDTH: f(width),
    HEIGHT: f(height),
    BANDS: bands.join("\n"),
    EDGES: lines.join("\n"),
    CARDS: cards.join("\n"),
    OPTIONS: options.join("\n"),
    LAYOUT: escapeHTML(layoutJSON),
    SCRIPT: KAIROS_MAP_SCRIPT,
    ICONS: iconDefinitions(),
  };
  // One pass over the template's own slots, so task text can never fill a later slot.
  return PROJECT_MAP_TEMPLATE.split(FQ_GENERATOR).join(MAP_GENERATOR)
    .replace(/\{\{(TITLE|HEADING|SUMMARY|WIDTH|HEIGHT|BANDS|EDGES|CARDS|OPTIONS|LAYOUT|SCRIPT|ICONS)\}\}/g, (_, key: string) => slots[key]!);
}
