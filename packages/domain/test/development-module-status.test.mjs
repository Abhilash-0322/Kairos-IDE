// KAI-110 lane 1: port of Focus Queue's DevelopmentModuleStatusTests.swift ("Reversible module lifecycle").
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DevelopmentProcessError,
  MODULE_STATUSES,
  PHASE_TITLES,
  addModule,
  decodeDevelopmentProcess,
  defaultDevelopmentProcess,
  link,
  moduleStatus,
  reconcile,
  setEnabled,
  setModuleReviewOrder,
  setModuleStatus,
} from "../dist/development/index.js";
import { memoryStore } from "./development-helpers.mjs";

const ticket = (isOpen) => ({ id: "SAM-1", title: "Build search", summary: "", status: isOpen ? "in-progress" : "resolved", isOpen });

test("lifecyclePersistence: every lifecycle selection survives reload and reconciliation, including undo", () => {
  const store = memoryStore();
  store.mutate((p) => setEnabled(p, true));
  let process = store.mutate((p) => addModule(p, "Search", null));
  const id = process.modules[0].id;
  store.mutate((p) => link(p, "SAM-1", "build", id));
  for (const status of [...MODULE_STATUSES, ...[...MODULE_STATUSES].reverse()]) {
    store.mutate((p) => setModuleStatus(p, id, status));
    process = store.load();
    for (const isOpen of [true, false]) {
      reconcile(process, [ticket(isOpen)]);
      const module = process.modules[0];
      assert.equal(moduleStatus(module, isOpen), status);
      if (status === "planned" || status === "inProgress") {
        assert.ok(!module.implemented && !module.qaAccepted && !module.criteriaAccepted);
      }
    }
  }
});

test("criteriaIsIndependent: criteria review never fabricates implementation or human QA and keeps sequential gates", () => {
  const store = memoryStore();
  store.mutate((p) => setEnabled(p, true));
  store.mutate((p) => addModule(p, "Search", null));
  let process = store.mutate((p) => addModule(p, "Sync", null));
  const [first, second] = process.modules.map((m) => m.id);
  store.mutate((p) => setModuleReviewOrder(p, "sequential"));
  assert.throws(() => store.mutate((p) => setModuleStatus(p, second, "criteriaAccepted")), DevelopmentProcessError);
  process = store.mutate((p) => setModuleStatus(p, first, "criteriaAccepted"));
  assert.ok(process.modules[0].criteriaAccepted);
  assert.ok(!process.modules[0].implemented && !process.modules[0].qaAccepted);
  store.mutate((p) => setModuleStatus(p, second, "criteriaAccepted"));
  process = store.mutate((p) => setModuleStatus(p, first, "planned"));
  assert.ok(!process.modules[0].criteriaAccepted && process.modules[1].criteriaAccepted);
  assert.throws(() => store.mutate((p) => setModuleStatus(p, "missing", "planned")), DevelopmentProcessError);
});

test("legacyAutomaticProgress: legacy modules retain automatic completion and older payloads decode", () => {
  const decoded = decodeDevelopmentProcess({ modules: [{ id: "search", name: "Search", criteriaAccepted: false, implemented: false, qaAccepted: false }] });
  const module = decoded.modules[0];
  assert.equal(module.selectedStatus, undefined);
  assert.equal(moduleStatus(module, true), "inProgress");
  const process = defaultDevelopmentProcess();
  process.modules = [module];
  process.links = { "SAM-1": { phase: "implementation", step: "build", moduleID: "search", source: "human", updatedAt: process.updatedAt } };
  assert.equal(reconcile(process, [{ id: "SAM-1", title: "Build", summary: "", status: "resolved", isOpen: false }]), true);
  assert.ok(process.modules[0].implemented && !process.modules[0].qaAccepted && !process.modules[0].criteriaAccepted);
  assert.equal(PHASE_TITLES.implementation, "Modules");
});
