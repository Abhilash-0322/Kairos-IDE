// KAI-110 lane 2: port of Focus Queue's Tests/FocusQueueCoreTests/ProjectMapTests.swift (pure
// cases). The writer (development.map, files on disk, stamp-only skip) runs in kairosd's
// development-map.test.mjs. Each test names its Swift counterpart.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildProjectMap,
  DEVPLAN_DOCUMENT_ID,
  KAIROS_MAP_SCRIPT,
  leafIDsIn,
  MAP_LAYOUT,
  mapAgentState,
  mapNodeTaskID,
  mapProgress,
  milestoneTitle,
  parsePlanOutline,
  planningDocuments,
  PROJECT_MAP_SCRIPT,
  renderProjectMap,
  withoutMapStamp,
} from "../dist/development/index.js";
import { defaultDevelopmentProcess as defaultProcess, setDependencies } from "../dist/development/index.js";

export const plan = `# Demo development plan

KAI-like intro: DEM-3 covers A2 plus setup, and DEM-9 covers nothing listed.

## A. Planning completion

- **A1. Write the module files.**
  Scope: one per module. Modules: M1, M2.
  Deps: none (can precede A2–A3). Docs: none.
- **A2. Prepare the reference machine.**
  Deps: none. Gate: pre-run check passes.
- [x] **A3. Already finished.**
  Deps: A1. Gate: done by hand.

## Phase 1 — Build

Exit gate: the slice works.

- [ ] **1.1. Core protocol.** Task: DEM-1
  Scope: frames. Modules: M4.
  Deps: A1, DEM-2 (its daemon); starts before 1.4 by owner decision. Gate: round trip validates.
- [ ] **1.2. Storage.** Task: —
  Deps: 1.1. Gate: assertions pass.
- [ ] **1.3. Launch pipeline.** Task: —
  Deps: 1.2. Gate: no duplicate agents.
- [ ] **1.4. Gate run.** Task: —
  Deps: 1.1–1.3. Gate: green.

## Task set

| Leaf | Task title | Summary | Task ID |
|---|---|---|---|
| 1.2 | Storage | Build storage | DEM-4 |

## Cross-cutting tracks

- **C1. Provider wave.** Runs beside phases, post-MVP.
- **C2. Benchmarks.** Gate: suites stay green.

## Out of scope

- LSP IDE, Monaco.
`;

const CLOSED = new Set(["resolved", "cancelled", "canceled", "done", "closed"]);
const ticket = (id, title, status = "backlog") => ({ id, title, status, isOpen: !CLOSED.has(status) });
const mod = (id, name, extra = {}) => ({ id, name, criteriaAccepted: false, implemented: false, qaAccepted: false, ...extra });

const demoMap = (tickets, process = defaultProcess()) => buildProjectMap({
  projectID: "demo", projectName: "Demo", process, tickets, outline: parsePlanOutline(plan), planFile: "devplan.md",
  agents: { "DEM-1": [{ title: "Agent 1", provider: "claude", status: "working", attention: null, summary: "" }] }, now: 0,
});

export const demoTickets = [
  ticket("DEM-1", "Core protocol", "in-progress"),
  ticket("DEM-2", "Phase 0 daemon spike", "resolved"),
  ticket("DEM-3", "Phase 0 entry: reference hardware"),
  ticket("DEM-4", "Storage worker"),
  ticket("DEM-5", "Decide starting 1.3 alongside 1.2"),
  ticket("DEM-6", "Phase 1 1.3: launch pipeline", "cancelled"),
];

test("planParserReadsLeaves: leaves, checkboxes, gates, and dependency text", () => {
  const outline = parsePlanOutline(plan);
  assert.deepEqual(outline.leaves.map((l) => l.id), ["A1", "A2", "A3", "1.1", "1.2", "1.3", "1.4", "C1", "C2"]);
  assert.ok(outline.leaves[2].isChecked && outline.leaves[2].gate === "done by hand.");
  assert.equal(outline.leaves[0].dependencyText, "");
  assert.deepEqual(leafIDsIn(outline, outline.leaves[3].dependencyText), ["A1"]);
  assert.deepEqual(leafIDsIn(outline, "1.1–1.3"), ["1.1", "1.2", "1.3"]);
  assert.deepEqual(leafIDsIn(outline, "1.1 to 1.3, §1.4"), ["1.1", "1.2", "1.3"]);
  assert.deepEqual(outline.sections.map((s) => s.isTrack), [false, false, true, true, true]);
});

test("mapCoversLeaves: Task field, table row, covers sentence, and title label", () => {
  const map = demoMap(demoTickets);
  const node = (id) => map.nodes.find((n) => n.id === id);
  assert.deepEqual(node("DEM-1").leaves, ["1.1"]);
  assert.deepEqual(node("DEM-3").leaves, ["A2"]);
  assert.equal(map.lanes[node("DEM-3").lane].title, "Planning");
  assert.deepEqual(node("DEM-4").leaves, ["1.2"]);
  assert.deepEqual(node("DEM-6").leaves, ["1.3"]);
  assert.deepEqual(node("DEM-5").leaves, []);
  assert.equal(node("DEM-1").agents.length, 1);
  assert.equal(map.lanes[node("DEM-5").lane].title, "Build");
  assert.equal(map.lanes[node("DEM-5").lane].fullTitle, "Phase 1 — Build");
  assert.equal(node("DEM-5").reason, "Supports this milestone; it does not claim a plan leaf.");
});

test("mapGhosts: ghosts mark unmet, uncovered leaves only", () => {
  const map = demoMap(demoTickets);
  assert.deepEqual(new Set(map.nodes.filter((n) => n.kind === "ghost").map((n) => n.id)), new Set(["ghost:A1", "ghost:1.3", "ghost:1.4", "ghost:C2"]));
  assert.equal(map.nodes.find((n) => n.id === "ghost:1.3").reason, "Its only tasks were cancelled.");
});

test("mapEdges: plan dependencies through tasks and ghosts, plus task dependencies", () => {
  const process = defaultProcess();
  setDependencies(process, "DEM-5", ["DEM-4"]);
  const edges = new Set(demoMap(demoTickets, process).edges.map((e) => `${e.from}>${e.to}`));
  for (const e of ["ghost:A1>DEM-1", "DEM-2>DEM-1", "DEM-1>DEM-4", "DEM-4>DEM-6", "DEM-4>ghost:1.3", "DEM-1>ghost:1.4", "ghost:1.3>ghost:1.4", "DEM-4>DEM-5"]) {
    assert.ok(edges.has(e), e);
  }
  assert.ok(![...edges].some((e) => e.startsWith("ghost:A2") || e.includes(">ghost:A1")));
});

test("mapModuleGhosts: module ghosts appear only for modules nothing mentions", () => {
  const process = { ...defaultProcess(), modules: [mod("m9", "M9 Workspaces"), mod("m4", "M4", { qaAccepted: true })] };
  const map = buildProjectMap({ projectID: "demo", projectName: "Demo", process, tickets: demoTickets, outline: parsePlanOutline(plan),
    planFile: null, agents: {}, moduleIDs: ["m1", "m7"] });
  assert.deepEqual(map.nodes.filter((n) => n.id.startsWith("ghost:module:")).map((n) => n.id), ["ghost:module:m9", "ghost:module:m7"]);
  const modules = map.lanes.findIndex((l) => l.role === "modules");
  assert.ok(modules >= 0);
  assert.equal(map.lanes[modules].title, "Modules");
  const cards = map.nodes.filter((n) => n.lane === modules);
  assert.deepEqual(new Set(cards.filter((n) => (n.parent ?? null) === null).map((n) => n.id)), new Set(["ghost:module:m9", "module:m4", "ghost:module:m7", "module:m1"]));
  const copy = cards.find((n) => n.id === "module:m4>DEM-1");
  assert.ok(copy.parent === "module:m4" && mapNodeTaskID(copy) === "DEM-1" && copy.kind === "task");
  const m4 = cards.find((n) => n.id === "module:m4");
  assert.equal(`${m4.kind} ${m4.status}`, "module resolved");
  assert.equal(cards.find((n) => n.id === "module:m1").kind, "module");
});

test("mapHTMLEscapesScript: task text never closes the script", () => {
  const html = renderProjectMap(demoMap([ticket("DEM-1", "Break </script><b>out")]));
  assert.ok(!html.includes("</script><b>"));
  assert.ok(html.includes("Break &lt;/script&gt;&lt;b&gt;out"));
  assert.ok(html.includes("<title>Demo project map</title>"));
  const sneaky = renderProjectMap(demoMap([ticket("DEM-1", "Fill {{SCRIPT}} please")]));
  assert.ok(sneaky.includes("Fill {{SCRIPT}} please"), "task text never fills a template slot");
});

test("mapHTMLIsStatic: a ranked tree without scripts, every node and edge in the markup", () => {
  const map = demoMap(demoTickets);
  const html = renderProjectMap(map);
  assert.equal(html.split("<script>").length - 1, 1);
  assert.ok(html.includes(KAIROS_MAP_SCRIPT));
  for (const node of map.nodes) assert.ok(html.includes(`data-id="${node.id}"`), node.id);
  assert.equal(html.split('<line class="dep ').length - 1, map.edges.length);
  assert.ok(html.includes('class="root" id="root"'));
  assert.ok(html.includes('data-rank="0"') && html.includes(">R2</div>"));
  assert.ok(html.includes('<details><summary>1 agent<span class="act"></span></summary>'));
});

test("Kairos script differences: generator meta and the parent-frame fallback, nothing else", () => {
  const html = renderProjectMap(demoMap(demoTickets));
  assert.ok(html.includes('<meta name="generator" content="Kairos project map">'));
  assert.ok(!html.includes("Focus Queue project map"));
  assert.ok(KAIROS_MAP_SCRIPT.includes("window.parent.postMessage({ kairosProjectMap: message }, '*')"));
  const restored = KAIROS_MAP_SCRIPT.split("Kairos project map").join("Focus Queue project map")
    .replace("\n    else if (window.parent && window.parent !== window) window.parent.postMessage({ kairosProjectMap: message }, '*');", "");
  assert.equal(restored, PROJECT_MAP_SCRIPT);
});

test("mapTreeRanks: the root, then each milestone's tasks one rank below their tree parent", () => {
  const html = renderProjectMap(demoMap(demoTickets));
  const top = (id) => {
    const at = html.indexOf(`data-id="${id}"`);
    if (at < 0) return null;
    const rest = html.slice(at);
    const m = /top:([0-9.]+)/.exec(rest);
    return m ? Number(m[1]) : null;
  };
  const rank = MAP_LAYOUT.rankHeight;
  const one = top("DEM-1");
  assert.equal(top("DEM-4"), one + rank);
  assert.equal(top("DEM-6"), one + 2 * rank);
  assert.equal(top("ghost:1.4"), one + 3 * rank);
  assert.equal(one, MAP_LAYOUT.top + rank);
});

test("mapProgress: percent complete weighs status and estimates unplanned phases", () => {
  const node = (id, status, lane, ghost = false) => ({ id, kind: ghost ? "ghost" : "task", title: id, status, lane, leaves: [], gate: null, phase: null, agents: [], reason: null });
  const map = { projectID: "p", projectName: "P", planFile: null, currentPhase: "Planning", generatedAt: Date.now(),
    lanes: [{ title: "Phase 1", isTrack: false }, { title: "Phase 2", isTrack: false }, { title: "Not in the plan", isTrack: true }],
    nodes: [node("A-1", "resolved", 0), node("A-2", "in-progress", 0), node("ghost:1.3", "missing", 0, true), node("A-9", "cancelled", 0), node("A-4", "qa", 2)],
    edges: [] };
  const progress = mapProgress(map);
  assert.ok(Math.abs(progress.lanes.get(0) - 1.4 / 3) < 0.0001);
  assert.equal(progress.estimatedSize, 3);
  assert.ok(Math.abs(progress.lanes.get(2) - 0.75) < 0.0001);
  assert.ok(Math.abs(progress.project - (1.4 + 0.75) / 7) < 0.0001);
  const html = renderProjectMap(map);
  assert.ok(html.includes("31% complete"));
  assert.ok(html.includes("not planned yet · ≈3 tasks"));
});

test("unclaimedTasksJoinPlanPhases: tasks that claim no leaf join the phase their title or process names", () => {
  const process = defaultProcess();
  const at = "2026-12-01T00:00:00.000Z";
  process.links["DEM-21"] = { phase: "implementation", step: "build", source: "steward", updatedAt: at };
  process.links["DEM-22"] = { phase: "planning", step: "prd", source: "steward", updatedAt: at };
  process.links["DEM-23"] = { phase: "phase0", step: null, source: "steward", updatedAt: at };
  const tickets = [...demoTickets, ticket("DEM-20", "Phase 1 Orchestrator: design docs"), ticket("DEM-21", "Storage review"),
    ticket("DEM-22", "Write the PRD"), ticket("DEM-23", "Side question"), ticket("DEM-24", "Loose chore")];
  const map = demoMap(tickets, process);
  const lane = (id) => map.lanes[map.nodes.find((n) => n.id === id).lane].title;
  assert.equal(lane("DEM-20"), "Build");
  assert.equal(lane("DEM-21"), "Build");
  assert.equal(lane("DEM-22"), "Planning");
  assert.equal(lane("DEM-23"), "Other work");
  assert.equal(lane("DEM-24"), "Other work");
  assert.equal(map.lanes.at(-1).fullTitle, "Outside the development process or not linked to a milestone");
  assert.ok(!map.lanes.some((l) => /phase/i.test(l.title)));
  assert.equal(map.lanes[0].role, "planning");
  assert.ok(map.nodes.every((n) => n.phase === null));
});

test("mapLiveMarkup: task cards carry a menu button, live slots, and a pulse for working agents", () => {
  const html = renderProjectMap(demoMap(demoTickets));
  assert.ok(html.includes('<symbol id="pv-claude"') && html.includes('<symbol id="act-editing"'));
  assert.ok(html.includes('aria-label="Task actions for DEM-1"'));
  assert.ok(html.includes('<div class="agents"><i class="pv working" title="Agent 1 (claude) · Working">'));
  assert.ok(html.includes('<span class="agentlegend"') && html.includes("Needs you</span>"));
  assert.ok(html.includes('<span class="act"></span>'));
});

test("agentStates: attention wins over status, finished agents are hidden", () => {
  assert.equal(mapAgentState("working", null), "working");
  assert.equal(mapAgentState("idle", "approval"), "attention");
  assert.equal(mapAgentState("idle", "question"), "attention");
  assert.equal(mapAgentState("blocked", "interrupted"), "interrupted");
  assert.equal(mapAgentState("working", "quotaExhausted"), "blocked");
  assert.equal(mapAgentState("blocked", null), "blocked");
  assert.equal(mapAgentState("queued", null), "idle");
  assert.equal(mapAgentState("completed", null), null);
});

test("milestoneTitles: drop phase numbering, asides, and the word phase", () => {
  assert.equal(milestoneTitle("Phase 0 — Feasibility"), "Feasibility");
  assert.equal(milestoneTitle("Phase P — Cross-platform validation (pre-launch, unscheduled)"), "Cross-platform validation");
  assert.equal(milestoneTitle("Phase 4: Reports and remote"), "Reports and remote");
  assert.equal(milestoneTitle("B. Hardening phase"), "Hardening");
  assert.equal(milestoneTitle("Coordinator daemon (`kairosd`)"), "Coordinator daemon");
  assert.equal(milestoneTitle("Phase 2"), "Milestone 2");
  assert.equal(milestoneTitle("Workbench"), "Workbench");
});

test("milestoneOrder: Planning, Phase 0, Modules, then build phases; opens on the current one", () => {
  const outline = parsePlanOutline(`## A. Planning completion

- **A1. Files.**
  Gate: written.

## Phase 0 — Feasibility

- [ ] **0.1. Spike.**
  Gate: runs.

## Phase 1 — Usable slice

- [ ] **1.1. Core.**
  Gate: works.
`);
  const process = { ...defaultProcess(), modules: [mod("m1", "M1 Core")] };
  const documents = [{ id: "doc:prd.md", title: "PRD", status: "accepted", path: "prd.md" },
    { id: DEVPLAN_DOCUMENT_ID, title: "Development plan", status: "draft", path: "devplan.md" }];
  const build = () => buildProjectMap({ projectID: "d", projectName: "D", process, tickets: [], outline, planFile: null, agents: {}, documents });
  let map = build();
  assert.deepEqual(map.lanes.map((l) => l.title), ["Planning", "Feasibility", "Modules", "Usable slice"]);
  assert.deepEqual(map.nodes.map((n) => `${n.id}@${n.lane}`), ["doc:prd.md@0", "doc:devplan.md@0", "ghost:A1@0", "ghost:0.1@1", "ghost:module:m1@2", "ghost:1.1@3"]);
  assert.equal(map.lanes[0].defaultParent, "doc:devplan.md");
  assert.equal(map.currentLane, 0);
  process.currentPhase = "phase0";
  map = build();
  assert.equal(map.currentLane, 1);
  const html = renderProjectMap(map);
  assert.ok(html.includes('data-current="lane1"'));
  assert.ok(html.includes('<span class="sel">Feasibility</span>'));
  assert.ok(html.includes('data-id="doc:prd.md"') && /data-id="doc:prd.md"[^>]*display:none/.test(html));
  assert.ok(!/data-id="ghost:0.1"[^>]*display:none/.test(html));
  assert.ok(html.includes('<a class="open" href="prd.md">'));
});

test("planningDocuments: catalog files by state, module designs, and other notes under Research", () => {
  const files = new Set(["prd.md", "concept.md", "usage notes.md", "plan.md", "data.md"]);
  const process = defaultProcess();
  process.steps.prd = { status: "done", updatedAt: "2026-12-01T00:00:00.000Z", checkedArtifacts: ["prd.md"] };
  const documents = planningDocuments(process, [], (name) => files.has(name), { root: [...files], archive: ["old-evidence.md"] });
  const byID = Object.fromEntries(documents.map((d) => [d.id, d]));
  assert.equal(byID["doc:prd.md"].status, "accepted");
  assert.equal(byID["doc:concept.md"].status, "draft");
  assert.deepEqual([byID["doc:devplan.md"].status, byID["doc:devplan.md"].path], ["missing", null]);
  assert.equal(byID["doc:modules"].status, "missing");
  assert.ok(byID["doc:note:plan.md"] === undefined && byID["doc:note:data.md"] === undefined);
  const notes = byID["doc:note:usage notes.md"];
  assert.deepEqual([notes.parent, notes.path, notes.title], ["doc:research.md", "usage%20notes.md", "Usage notes"]);
  assert.equal(byID["doc:note:archive/old-evidence.md"].parent, "doc:research.md");
});

test("mapWriteSkipsStampOnlyChanges: a stamp-only difference is no difference", () => {
  const html = renderProjectMap(demoMap(demoTickets));
  const later = html.replace(/generated \d{4}-\d{2}-\d{2} \d{2}:\d{2}/, "generated 2099-01-01 00:00");
  assert.notEqual(html, later);
  assert.equal(withoutMapStamp(html), withoutMapStamp(later));
});
