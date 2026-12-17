// KAI-110 lane 1: port of Focus Queue's DevelopmentProcessBriefTests.swift (the line builders; the
// launched agent's context file is covered by services/kairosd/test/development-daemon.test.mjs),
// plus planningGuidelineLines from DevelopmentGuidelineTests' brief case.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PHASE_BRIEFS,
  STEP_BRIEFS,
  addModule,
  developmentProcessLines,
  link,
  planningGuidelineLines,
  setArtifactName,
  setEnabled,
  setPlanningGuidelines,
  setStepStatus,
} from "../dist/development/index.js";
import { memoryStore } from "./development-helpers.mjs";

test("noProcessNoLines: projects without development.json get no process lines", () => {
  assert.deepEqual(developmentProcessLines(null, "DEM-001"), []);
  assert.deepEqual(planningGuidelineLines(null, "DEM-001", "/g"), []);
});

test("enabledProcessInjectsOneLine: an unlinked task gets one phase line, and no module or step detail", () => {
  const store = memoryStore();
  store.mutate((p) => setStepStatus(p, "modules", "inProgress", "Auth and sync are drafted"));
  store.mutate((p) => addModule(p, "Auth", "modules/auth.md"));
  const process = store.mutate((p) => addModule(p, "Sync", "modules/sync.md"));
  const lines = developmentProcessLines(process, "DEM-001");
  assert.deepEqual(lines, [`Development process (Planning): ${PHASE_BRIEFS.planning}`]);
  assert.ok(!lines.join("\n").includes("Auth, Sync"));
});

test("linkedTaskNamesItsStep: a linked task names its own step and module in one line", () => {
  const store = memoryStore();
  store.mutate((p) => addModule(p, "Auth", null));
  let process = store.mutate((p) => link(p, "dem-001", "modules", "auth"));
  assert.deepEqual(developmentProcessLines(process, "DEM-001"), [
    `Development process (Planning, step Module design files (experimental, optional), module Auth): ${PHASE_BRIEFS.planning}`,
  ]);
  process = store.mutate((p) => link(p, "DEM-001", "scaffolding"));
  assert.deepEqual(developmentProcessLines(process, "DEM-001"), [
    `Development process (Phase 0, step Scaffolding & environment): ${PHASE_BRIEFS.phase0}`,
  ]);
});

test("conceptStepBrief (Kairos departure): a task linked to the concept step gets the concept brief, not the Planning brief", () => {
  const process = memoryStore().mutate((p) => link(p, "DEM-001", "concept"));
  assert.deepEqual(developmentProcessLines(process, "DEM-001"), [`Development process (Planning, step Concept declaration): ${STEP_BRIEFS.concept}`]);
  assert.notEqual(STEP_BRIEFS.concept, PHASE_BRIEFS.planning);
  assert.deepEqual(developmentProcessLines(process, "DEM-002"), [`Development process (Planning): ${PHASE_BRIEFS.planning}`], "unlinked tasks keep the phase brief");
});

test("outsideTaskGetsNothing: a task marked outside the process gets no process line", () => {
  const process = memoryStore().mutate((p) => link(p, "DEM-001", null));
  assert.ok(process.enabled);
  assert.deepEqual(developmentProcessLines(process, "DEM-001"), []);
});

test("disabledProcessSilent: a disabled process file stays out of briefs", () => {
  const process = memoryStore().mutate((p) => setEnabled(p, false));
  assert.deepEqual(developmentProcessLines(process, "DEM-001"), []);
});

test("planningGuidelineLines: one pointer line for a Planning-linked task with guidelines on, through artifactNames", () => {
  const store = memoryStore();
  store.mutate((p) => link(p, "DEM-001", "prd"));
  let process = store.load();
  assert.deepEqual(planningGuidelineLines(process, "DEM-001", "/s/development-guidelines"), [], "guidelines off");
  store.mutate((p) => setPlanningGuidelines(p, true));
  process = store.mutate((p) => setArtifactName(p, "technical-design.md", "technical-design-master-plan.md"));
  assert.deepEqual(planningGuidelineLines(process, "DEM-001", "/s/development-guidelines"), [
    "Follow /s/development-guidelines/prd-guideline.md for prd.md and /s/development-guidelines/technical-design-guideline.md for technical-design-master-plan.md.",
  ]);
  store.mutate((p) => addModule(p, "Auth", null));
  process = store.mutate((p) => link(p, "DEM-001", "modules", "m1"));
  assert.deepEqual(planningGuidelineLines(process, "DEM-001", "/g"), ["Follow /g/module-guideline.md for modules/m1-auth.md."]);
  process = store.mutate((p) => link(p, "DEM-001", "scaffolding"));
  assert.deepEqual(planningGuidelineLines(process, "DEM-001", "/g"), [], "only Planning steps");
});
