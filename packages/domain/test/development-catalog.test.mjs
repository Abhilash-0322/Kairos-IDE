// KAI-110: the development-process catalog is a verbatim port of Focus Queue's
// DevelopmentProcessCatalog (ECCFocusQueue Sources/FocusQueueCore/DevelopmentProcess.swift).
// These pins fail on any drift in phase order, step IDs, titles, artifacts or flags.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CONCEPT_STEP_SUMMARY,
  DEVELOPMENT_PHASES,
  briefFor,
  PHASE_BRIEFS,
  PHASE_TITLES,
  completeAdvance,
  nextPhase,
  phaseOfStep,
  stepForArtifact,
  stepsIn,
} from "../dist/development/index.js";

test("phases run Planning → Phase 0 → Modules → Phase N−1 → Phase N", () => {
  assert.deepEqual([...DEVELOPMENT_PHASES], ["planning", "phase0", "implementation", "prerelease", "release"]);
  assert.deepEqual(DEVELOPMENT_PHASES.map((p) => PHASE_TITLES[p]), ["Planning", "Phase 0", "Modules", "Phase N−1", "Phase N"]);
  assert.equal(nextPhase("planning"), "phase0");
  assert.equal(nextPhase("release"), null);
});

test("each phase lists Focus Queue's steps in order", () => {
  const ids = Object.fromEntries(DEVELOPMENT_PHASES.map((p) => [p, stepsIn(p).map((s) => s.id)]));
  assert.deepEqual(ids, {
    planning: ["concept", "research", "prd", "modules", "devplan", "contract"],
    phase0: ["scaffolding", "phase0-qa"],
    implementation: ["build", "module-qa"],
    prerelease: ["beta", "latency"],
    release: ["security", "staging", "deployment"],
  });
  const all = DEVELOPMENT_PHASES.flatMap((p) => stepsIn(p).map((s) => s.id));
  assert.equal(new Set(all).size, all.length, "step IDs are unique across phases");
  for (const p of DEVELOPMENT_PHASES) for (const s of stepsIn(p)) assert.equal(phaseOfStep(s.id), p);
});

test("planning artifacts, guidelines and the experimental modules step match Focus Queue", () => {
  const planning = Object.fromEntries(stepsIn("planning").map((s) => [s.id, s]));
  assert.deepEqual([...planning.concept.artifacts], ["concept.md"]);
  assert.deepEqual([...planning.research.artifacts], ["research.md", "design.md"]);
  assert.deepEqual([...planning.prd.artifacts], ["prd.md"]);
  assert.deepEqual([...planning.prd.guidelineArtifacts], ["technical-design.md"]);
  assert.deepEqual([...planning.devplan.artifacts], ["devplan.md"]);
  assert.deepEqual([...planning.contract.artifacts], ["agent-contract.md", "orchestration.md"]);
  assert.equal(planning.modules.isExperimental, true);
  assert.equal(planning.contract.guideline, null);
  assert.equal(stepsIn("planning").filter((s) => s.isExperimental).length, 1);
  assert.equal(stepForArtifact("technical-design.md")?.id, undefined);
  assert.equal(stepForArtifact("technical-design.md", true)?.id, "prd");
  assert.equal(stepForArtifact("orchestration.md")?.id, "contract");
});

test("the concept step records the user's prompts verbatim (Kairos departure, the maintainer 2026-12-02)", () => {
  const concept = stepsIn("planning").find((s) => s.id === "concept");
  assert.equal(concept.title, "Concept declaration");
  assert.equal(concept.summary, CONCEPT_STEP_SUMMARY);
  assert.equal(CONCEPT_STEP_SUMMARY,
    "Your brainstorm, recorded: the prompts and notes you gave, extracted word for word, not rewritten.");
  assert.match(briefFor("planning", "concept"), /word for word/);
  assert.equal(briefFor("planning", "research"), PHASE_BRIEFS.planning);
  assert.equal(briefFor("phase0", null), PHASE_BRIEFS.phase0);
});

test("briefs and the marker advance match Focus Queue", () => {
  assert.equal(PHASE_BRIEFS.planning,
    "Produce planning artifacts, not implementation. Ask clarifying questions before writing; each artifact lands in the project folder as Markdown. Each task you create gets its plan.md at once: What, Why, How, and Success criteria.");
  assert.equal(PHASE_BRIEFS.release, "Security review, staging verification, and hardening. No new features.");
  assert.equal(completeAdvance("pending"), "done");
  assert.equal(completeAdvance("inProgress"), "done");
  assert.equal(completeAdvance("done"), "accepted");
  assert.equal(completeAdvance("accepted"), "accepted");
});
