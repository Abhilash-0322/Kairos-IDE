// KAI-110 lane 1: the planning-guideline helpers the process needs, ported from Focus Queue's
// DevelopmentGuidelines.swift (the DevelopmentStep and DevelopmentProcess extensions and the
// static name tables). The bundled guideline texts, their installation and prompts belong to
// lane 2. Browser-safe.
import { stepForArtifact } from "./catalog.js";
import type { DevelopmentProcess, DevelopmentStep } from "./model.js";

/** The bundled guideline folder's name under the support directory. */
export const GUIDELINE_DIRECTORY_NAME = "development-guidelines";

/** Catalog artifact → its guideline file. */
export const ARTIFACT_GUIDELINES: Readonly<Record<string, string>> = Object.freeze({
  "concept.md": "concept-guideline.md",
  "research.md": "research-guideline.md",
  "design.md": "design-guideline.md",
  "prd.md": "prd-guideline.md",
  "technical-design.md": "technical-design-guideline.md",
  "devplan.md": "devplan-guideline.md",
});

/** Module design files have no fixed name: `modules/<id>-<slug>.md`. */
export const MODULE_GUIDELINE = "module-guideline.md";
export const MODULE_FILE_PATTERN = "modules/<id>-<slug>.md";

/** The agent-contract files (live and draft) are signed, never renamed (AgentContractRole(fileName:)). */
export const CONTRACT_FILE_NAMES: Readonly<Record<"engineering" | "orchestrator", { file: string; draft: string }>> = Object.freeze({
  engineering: { file: "agent-contract.md", draft: "agent-contract.draft.md" },
  orchestrator: { file: "orchestration.md", draft: "orchestration.draft.md" },
});

export function isContractFileName(name: string): boolean {
  return Object.values(CONTRACT_FILE_NAMES).some((role) => role.file === name || role.draft === name);
}

export function usesPlanningGuidelines(process: DevelopmentProcess | null | undefined): boolean {
  return process?.planningGuidelines === true;
}

/** The guideline files for a step, in artifact order, plus the step's own (the module guideline). */
export function stepGuidelines(step: DevelopmentStep, includingGuidelineArtifacts = true): string[] {
  const artifacts = [...step.artifacts, ...(includingGuidelineArtifacts ? step.guidelineArtifacts : [])];
  const names = artifacts.map((a) => ARTIFACT_GUIDELINES[a]).filter((g): g is string => g !== undefined);
  if (step.guideline !== null && !names.includes(step.guideline)) names.push(step.guideline);
  return names;
}

/** The step's documents; guideline-only documents appear only while the project uses guidelines. */
export function artifactsOf(process: DevelopmentProcess | null | undefined, step: DevelopmentStep): string[] {
  return [...step.artifacts, ...(usesPlanningGuidelines(process) ? step.guidelineArtifacts : [])];
}

/** The project's own file for a catalog document; `artifactNames` applies only while guidelines are on. */
export function fileNameForArtifact(process: DevelopmentProcess | null | undefined, artifact: string): string {
  if (!usesPlanningGuidelines(process)) return artifact;
  const mapped = process?.artifactNames?.[artifact];
  return mapped === undefined || mapped === "" ? artifact : mapped;
}

/** The catalog document a project file stands for, through `artifactNames`, or null. */
export function catalogArtifactForFile(process: DevelopmentProcess | null | undefined, name: string): string | null {
  const guidelines = usesPlanningGuidelines(process);
  const names = process?.artifactNames;
  if (guidelines && names) {
    const mapped = Object.entries(names).find(([, file]) => file === name);
    if (mapped) return mapped[0];
    // A catalog name that is mapped elsewhere no longer names this project's document.
    const elsewhere = names[name];
    if (elsewhere !== undefined && elsewhere !== name) return null;
  }
  return stepForArtifact(name, guidelines) !== undefined ? name : null;
}

/** What a step's guidelines produce, as (guideline, project file) pairs; empty with guidelines off. */
export function guidelineTargets(process: DevelopmentProcess, step: DevelopmentStep, moduleID?: string | null): { guideline: string; file: string }[] {
  if (!usesPlanningGuidelines(process)) return [];
  const pairs = artifactsOf(process, step)
    .filter((artifact) => ARTIFACT_GUIDELINES[artifact] !== undefined)
    .map((artifact) => ({ guideline: ARTIFACT_GUIDELINES[artifact]!, file: fileNameForArtifact(process, artifact) }));
  if (step.guideline === MODULE_GUIDELINE) {
    const file = (moduleID ? process.modules.find((m) => m.id === moduleID)?.file : undefined) ?? MODULE_FILE_PATTERN;
    pairs.push({ guideline: MODULE_GUIDELINE, file });
  }
  return pairs;
}
