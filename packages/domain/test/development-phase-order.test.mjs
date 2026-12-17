// KAI-110 lane 1: port of Focus Queue's PhaseOrderTests.swift. The pin, automatic-order and sort-mode
// cases (pinsLeadWithinPhase, automaticPhaseOrder, phaseModeResolves) exercise Focus Queue's queue
// store, which lane 4 owns in the renderer; their phase-order core is pinned here.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DevelopmentProcessError,
  OUTSIDE_PROCESS_TITLE,
  UNPHASED_TITLE,
  defaultDevelopmentProcess,
  parseDevelopmentProcess,
  phaseGroup,
  phaseGroupTitle,
  phaseOrdered,
  prerequisites,
  reconcile,
  setDependencies,
} from "../dist/development/index.js";
import { memoryStore } from "./development-helpers.mjs";

const at = "2026-12-02T00:00:00.000Z";
const linkTo = (step, phase) => ({ phase, step, source: "human", updatedAt: at });
function phasedProcess() {
  const p = defaultDevelopmentProcess(at);
  p.currentPhase = "phase0";
  p.links = {
    "DEM-1": linkTo("build", "implementation"),
    "DEM-2": linkTo("scaffolding", "phase0"),
    "DEM-3": linkTo("build", "implementation"),
    "DEM-4": linkTo(null, "phase0"),
    "DEM-6": linkTo("concept", "planning"),
  };
  return p;
}
const ids = (list) => list.map((t) => t.id);
const order = (keys, process) => ids(phaseOrdered(keys.map((id) => ({ id })), process, (t) => t.id));

test("phaseOrderGroupsByPhase: phase order groups by phase, then unlinked, then outside the process", () => {
  assert.deepEqual(order(["DEM-1", "DEM-2", "DEM-3", "DEM-4", "DEM-5", "DEM-6"], phasedProcess()), ["DEM-6", "DEM-2", "DEM-1", "DEM-3", "DEM-5", "DEM-4"]);
  const p = phasedProcess();
  assert.equal(phaseGroupTitle(phaseGroup("DEM-5", p)), UNPHASED_TITLE);
  assert.equal(phaseGroupTitle(phaseGroup("dem-4", p)), OUTSIDE_PROCESS_TITLE);
  assert.equal(phaseGroupTitle(phaseGroup("DEM-1", p)), "Modules");
  assert.equal(UNPHASED_TITLE, "No phase yet");
  assert.equal(OUTSIDE_PROCESS_TITLE, "Outside the process");
});

test("phaseOrderFollowsDependencies: within a phase a task follows its prerequisites; ties keep the incoming order", () => {
  const p = phasedProcess();
  setDependencies(p, "DEM-1", ["DEM-3"]);
  assert.deepEqual(order(["DEM-1", "DEM-3", "DEM-2"], p), ["DEM-2", "DEM-3", "DEM-1"]);
  setDependencies(p, "DEM-2", ["DEM-1", "DEM-99"]);
  assert.deepEqual(order(["DEM-1", "DEM-3", "DEM-2"], p), ["DEM-2", "DEM-3", "DEM-1"]);
});

test("phaseOrderIsStable: an order that already satisfies phase and dependency rules is unchanged", () => {
  const p = phasedProcess();
  setDependencies(p, "DEM-1", ["DEM-3"]);
  const manual = ["DEM-6", "DEM-2", "DEM-3", "DEM-1", "DEM-5", "DEM-4"];
  assert.deepEqual(order(manual, p), manual);
});

test("pinsLeadWithinPhase (phase part): an order with a pinned task first is regrouped by phase", () => {
  // Focus Queue pins first (DEM-3, DEM-2, DEM-1), then phase order keeps DEM-2 (Phase 0) ahead.
  assert.deepEqual(order(["DEM-3", "DEM-2", "DEM-1"], phasedProcess()), ["DEM-2", "DEM-3", "DEM-1"]);
});

test("automaticPhaseOrder (phase part): phase order applied to a priority-sorted list", () => {
  // Priority order is DEM-3 (critical), DEM-1 (medium), DEM-2 (low); phase order then gives:
  assert.deepEqual(order(["DEM-3", "DEM-1", "DEM-2"], phasedProcess()), ["DEM-2", "DEM-3", "DEM-1"]);
});

test("dependencyValidation: dependencies refuse self-references and cycles and dedupe IDs", () => {
  const p = defaultDevelopmentProcess(at);
  setDependencies(p, "dem-1", ["dem-2", "DEM-2", " "]);
  assert.deepEqual(prerequisites(p, "DEM-1"), ["DEM-2"]);
  assert.throws(() => setDependencies(structuredClone(p), "DEM-3", ["DEM-3"]), (e) => {
    assert.ok(e instanceof DevelopmentProcessError);
    assert.equal(e.code, "dependency_cycle");
    assert.deepEqual(e.detail.path, ["DEM-3", "DEM-3"]);
    assert.equal(e.message, "DEM-3 cannot depend on itself.");
    return true;
  });
  setDependencies(p, "DEM-2", ["DEM-3"]);
  assert.throws(() => setDependencies(structuredClone(p), "DEM-3", ["DEM-1"]), (e) => {
    assert.deepEqual(e.detail.path, ["DEM-3", "DEM-1", "DEM-2", "DEM-3"]);
    assert.equal(e.message, "Dependencies would form a cycle: DEM-3 → DEM-1 → DEM-2 → DEM-3.");
    return true;
  });
  assert.deepEqual(prerequisites(p, "DEM-3"), []);
  setDependencies(p, "DEM-1", []);
  assert.equal(p.dependencies["DEM-1"], undefined);
});

test("dependencyPersistence: the store persists dependencies, and files without them still decode", () => {
  const decoded = parseDevelopmentProcess('{"enabled": true, "currentPhase": "phase0"}');
  assert.deepEqual(decoded.dependencies, {});
  const store = memoryStore();
  store.mutate((p) => Object.assign(p, { currentPhase: decoded.currentPhase }));
  store.mutate((p) => setDependencies(p, "DEM-2", ["DEM-1"]));
  assert.deepEqual(prerequisites(store.load(), "DEM-2"), ["DEM-1"]);
  assert.throws(() => store.mutate((p) => setDependencies(p, "DEM-1", ["DEM-2"])), DevelopmentProcessError);
});

test("reconcileDropsDependencies: reconcile drops dependencies on tasks that left the dashboard", () => {
  const p = defaultDevelopmentProcess(at);
  p.dependencies = { "DEM-1": ["DEM-2", "DEM-9"], "DEM-8": ["DEM-1"] };
  const tickets = ["DEM-1", "DEM-2"].map((id) => ({ id, title: id, summary: "", status: "backlog", isOpen: true }));
  assert.equal(reconcile(p, tickets), true);
  assert.deepEqual(p.dependencies, { "DEM-1": ["DEM-2"] });
});
