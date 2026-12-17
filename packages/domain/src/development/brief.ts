// KAI-110 lane 1: the launch-brief lines, ported from Focus Queue's TaskContext.swift
// `developmentProcessLines()` and `planningGuidelineLines()`. kairosd appends them to an agent's
// launch context. Browser-safe: the guideline directory is a parameter. The brief text comes from
// briefFor(phase, step): Focus Queue's phase brief, except where Kairos gives a step its own (concept).
import { briefFor, stepById } from "./catalog.js";
import { guidelineTargets, usesPlanningGuidelines } from "./guideline-helpers.js";
import { PHASE_TITLES, type DevelopmentProcess } from "./model.js";

/**
 * At most one line, specific to this task: the phase rule and, when linked, its own step and
 * module. A disabled or absent process, or a task marked outside the process, gets nothing.
 */
export function developmentProcessLines(process: DevelopmentProcess | null | undefined, taskKey: string): string[] {
  if (!process?.enabled) return [];
  const link = process.links[taskKey.toUpperCase()];
  if (link !== undefined && link.step === null) return [];
  // A linked task follows its own step's phase, which may run ahead of the tracker.
  const phase = link?.phase ?? process.currentPhase;
  let focus = PHASE_TITLES[phase];
  if (link !== undefined && link.step !== null) {
    const step = stepById(link.step, phase);
    if (step !== undefined) {
      focus += `, step ${step.title}${step.isExperimental ? " (experimental, optional)" : ""}`;
      const module = link.moduleID === undefined ? undefined : process.modules.find((m) => m.id === link.moduleID);
      if (module !== undefined) focus += `, module ${module.name}`;
    }
  }
  // Kairos departure (the maintainer, 2026-12-02): a step with its own brief (concept) replaces the phase brief.
  return [`Development process (${focus}): ${briefFor(phase, link?.step)}`];
}

/**
 * One pointer line for a task linked to a Planning step of a project that uses the experimental
 * planning guidelines: which guideline governs which file. `guidelineDirectory` is the absolute
 * folder of the installed guidelines (no trailing slash).
 */
export function planningGuidelineLines(process: DevelopmentProcess | null | undefined, taskKey: string, guidelineDirectory: string): string[] {
  if (!process?.enabled || !usesPlanningGuidelines(process)) return [];
  const link = process.links[taskKey.toUpperCase()];
  if (link === undefined || link.phase !== "planning" || link.step === null) return [];
  const step = stepById(link.step, "planning");
  if (step === undefined) return [];
  const targets = guidelineTargets(process, step, link.moduleID ?? null);
  if (targets.length === 0) return [];
  return [`Follow ${targets.map((t) => `${guidelineDirectory}/${t.guideline} for ${t.file}`).join(" and ")}.`];
}
