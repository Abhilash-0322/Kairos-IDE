// KAI-110: the fixed phase and step catalog, ported verbatim from Focus Queue's
// DevelopmentProcessCatalog (FOC-117 process design). Step IDs are unique across
// phases, so an ID alone names its phase. Titles, summaries, artifacts and briefs
// must stay byte-identical to Focus Queue; catalog.test.mjs pins them.
import { DEVELOPMENT_PHASES, type DevelopmentPhase, type DevelopmentStep } from "./model.js";

/** The concept step's summary: the one catalog text that departs from Focus Queue (see below). */
export const CONCEPT_STEP_SUMMARY =
  "Your brainstorm, recorded: the prompts and notes you gave, extracted word for word, not rewritten.";

function step(
  id: string,
  title: string,
  summary: string,
  options: { artifacts?: string[]; guideline?: string; guidelineArtifacts?: string[]; isExperimental?: boolean } = {},
): DevelopmentStep {
  return Object.freeze({
    id,
    title,
    summary,
    artifacts: Object.freeze([...(options.artifacts ?? [])]),
    guideline: options.guideline ?? null,
    guidelineArtifacts: Object.freeze([...(options.guidelineArtifacts ?? [])]),
    isExperimental: options.isExperimental ?? false,
  });
}

const CATALOG: Readonly<Record<DevelopmentPhase, readonly DevelopmentStep[]>> = Object.freeze({
  planning: Object.freeze([
    // Kairos departure (the maintainer, 2026-12-02, KAI-110 canvas feedback): concept.md records the
    // user's brainstorm and initial prompts verbatim, extracted, never processed. Focus Queue's
    // summary was "Functional criteria and main idea; the AI asks clarifying questions."
    step("concept", "Concept declaration",
      CONCEPT_STEP_SUMMARY,
      { artifacts: ["concept.md"], guideline: "concept-guideline.md" }),
    step("research", "Research & system design",
      "Evidence compendium, then an explicit system design with a flow chart.",
      { artifacts: ["research.md", "design.md"], guideline: "research-guideline.md" }),
    step("prd", "Technical design & PRD",
      "Solidified technical and design choices, linked docs, and a flow chart.",
      { artifacts: ["prd.md"], guideline: "prd-guideline.md", guidelineArtifacts: ["technical-design.md"] }),
    step("modules", "Module design files",
      "Experimental, optional: one file per module, started as a stub and filled to implementation depth in the phase that builds it. Never blocks the phase.",
      { guideline: "module-guideline.md", isExperimental: true }),
    step("devplan", "Development plan",
      "Rough outline with a dependency tree; the human creates and checks off tasks.",
      { artifacts: ["devplan.md"], guideline: "devplan-guideline.md" }),
    step("contract", "Agent contract & orchestration",
      "Project system prompt for engineering agents plus orchestrator guidelines; the human reads both.",
      { artifacts: ["agent-contract.md", "orchestration.md"] }),
  ]),
  phase0: Object.freeze([
    step("scaffolding", "Scaffolding & environment",
      "Scaffolding, CI, installs, environment setup, auths and keys, debug logs. Blockers go to the user for re-triage."),
    step("phase0-qa", "Phase 0 QA",
      "Justify each Phase 0 module's completion; the human verifies."),
  ]),
  implementation: Object.freeze([
    // Distinct from Planning's "modules": step state is keyed by ID alone.
    step("build", "Module implementation",
      "Parallel module work; blockers are collected and re-triaged with the user."),
    step("module-qa", "Module QA",
      "Justify each module's completion; the human verifies."),
  ]),
  prerelease: Object.freeze([
    step("beta", "Beta testing & full QA",
      "Beta testing and full QA across the product."),
    step("latency", "Latency & optimization",
      "Measure latency against thresholds; optimize failing pipelines and repeat."),
  ]),
  release: Object.freeze([
    step("security", "Security review",
      "Static analysis and enforcement."),
    step("staging", "Staging & hardening",
      "Optional staging deploy, verification, network performance, security hardening."),
    step("deployment", "Deployment & distribution",
      "Ship and distribute."),
  ]),
});

/** The steps of one phase, in display order. */
export function stepsIn(phase: DevelopmentPhase): readonly DevelopmentStep[] {
  return CATALOG[phase];
}

export function stepById(id: string, phase: DevelopmentPhase): DevelopmentStep | undefined {
  return CATALOG[phase].find((s) => s.id === id);
}

/** Step IDs are unique across phases, so an ID alone names its phase. */
export function phaseOfStep(id: string): DevelopmentPhase | undefined {
  return DEVELOPMENT_PHASES.find((phase) => stepById(id, phase) !== undefined);
}

/** The catalog step that produces a file name, across all phases. */
export function stepForArtifact(fileName: string, includingGuidelineArtifacts = false): DevelopmentStep | undefined {
  for (const phase of DEVELOPMENT_PHASES) {
    const found = CATALOG[phase].find((s) =>
      s.artifacts.includes(fileName) || (includingGuidelineArtifacts && s.guidelineArtifacts.includes(fileName)));
    if (found) return found;
  }
  return undefined;
}

/** Guidance injected into agent briefs while the phase runs. Concise, action-first. */
export const PHASE_BRIEFS: Readonly<Record<DevelopmentPhase, string>> = Object.freeze({
  // KAI-179: a task a planning agent creates gets its context at once, or Review has nothing to show.
  planning: "Produce planning artifacts, not implementation. Ask clarifying questions before writing; each artifact lands in the project folder as Markdown. Each task you create gets its plan.md at once: What, Why, How, and Success criteria.",
  phase0: "Scaffolding, CI, installs, environment, auths, and debug logs only. Surface blockers with `kairos notify`; justify each Phase 0 module in your result.",
  implementation: "Implement your assigned modules. Surface blockers with `kairos notify`; justify each module's completion against its success criteria in your result.",
  prerelease: "Beta testing, full QA, and latency measurement. Optimize failing pipelines and re-measure before marking work done.",
  release: "Security review, staging verification, and hardening. No new features.",
});

/**
 * Step-specific brief text that replaces the phase brief for an agent linked to that step.
 * Kairos only (the maintainer, 2026-12-02): the Planning brief tells agents to ask questions and
 * write artifacts, which would turn the concept record into processed text.
 */
export const STEP_BRIEFS: Readonly<Record<string, string>> = Object.freeze({
  concept: "Record the user's prompts and notes in concept.md word for word: extract them, and never summarize, rewrite, reorder, or add to them.",
});

/** The brief line text for a phase, or for a linked step that has its own brief. */
export function briefFor(phase: DevelopmentPhase, stepId?: string | null): string {
  return (stepId ? STEP_BRIEFS[stepId] : undefined) ?? PHASE_BRIEFS[phase];
}

/** Focus Queue's artifact descriptions (ProjectTabView.artifactDescription); concept.md is Kairos's. */
export const ARTIFACT_DESCRIPTIONS: Readonly<Record<string, string>> = Object.freeze({
  "concept.md": "Your brainstorming and initial prompts, recorded word for word as you gave them.",
  "research.md": "Evidence, alternatives, unknowns, and findings that inform the project design.",
  "design.md": "The system's components, responsibilities, and how they interact.",
  "prd.md": "Product requirements, user behavior, scope, and measurable success criteria.",
  "technical-design.md": "Implementation interfaces, data flows, constraints, and verification approach.",
  "devplan.md": "The work breakdown, dependencies, acceptance gates, and delivery sequence.",
});

/** Steps whose work is the module files (at most one per phase): they show a Module files chip. */
export const MODULE_FOLDER_STEPS: ReadonlySet<string> = new Set(["modules", "phase0-qa", "build"]);
