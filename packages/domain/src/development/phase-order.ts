// KAI-110 lane 1: the queue's "Phase order" sort, ported from Focus Queue's
// QueueOrderStore.phaseOrdered (QueueOrder.swift) and its PhaseGroup. Browser-safe.
import { DEVELOPMENT_PHASES, PHASE_TITLES, type DevelopmentPhase, type DevelopmentProcess } from "./model.js";
import { prerequisites } from "./process.js";

/** A task's queue group: its linked step's phase, not linked yet, or marked outside the process. */
export type PhaseGroup = { kind: "phase"; phase: DevelopmentPhase } | { kind: "unphased" } | { kind: "outsideProcess" };

export const UNPHASED_TITLE = "No phase yet";
export const OUTSIDE_PROCESS_TITLE = "Outside the process";

export function phaseGroup(taskKey: string, process: DevelopmentProcess): PhaseGroup {
  const link = process.links[taskKey.toUpperCase()];
  if (link === undefined) return { kind: "unphased" };
  if (link.step === null) return { kind: "outsideProcess" };
  return { kind: "phase", phase: link.phase };
}

/** Display rank: the phases in order, then unphased, then outside the process. */
export function phaseGroupRank(group: PhaseGroup): number {
  if (group.kind === "phase") return Math.max(0, DEVELOPMENT_PHASES.indexOf(group.phase));
  return group.kind === "unphased" ? DEVELOPMENT_PHASES.length : DEVELOPMENT_PHASES.length + 1;
}

export function phaseGroupTitle(group: PhaseGroup): string {
  if (group.kind === "phase") return PHASE_TITLES[group.phase];
  return group.kind === "unphased" ? UNPHASED_TITLE : OUTSIDE_PROCESS_TITLE;
}

/** Kahn's algorithm, always taking the earliest ready task; a cycle falls back to incoming order. */
export function dependencyOrdered<T>(tasks: readonly T[], process: DevelopmentProcess, idOf: (task: T) => string): T[] {
  const indexByID = new Map<string, number>();
  tasks.forEach((task, index) => {
    const id = idOf(task).toUpperCase();
    if (!indexByID.has(id)) indexByID.set(id, index);
  });
  const waiting = tasks.map(() => 0);
  const dependents: number[][] = tasks.map(() => []);
  tasks.forEach((task, index) => {
    const prereqs = new Set(prerequisites(process, idOf(task)).map((id) => indexByID.get(id)).filter((i): i is number => i !== undefined));
    for (const prerequisite of prereqs) {
      if (prerequisite === index) continue;
      waiting[index]! += 1;
      dependents[prerequisite]!.push(index);
    }
  });
  const emitted = tasks.map(() => false);
  const result: T[] = [];
  while (result.length < tasks.length) {
    let next = tasks.findIndex((_, i) => !emitted[i] && waiting[i] === 0);
    if (next < 0) next = tasks.findIndex((_, i) => !emitted[i]);
    emitted[next] = true;
    result.push(tasks[next]!);
    for (const dependent of dependents[next]!) waiting[dependent]! -= 1;
  }
  return result;
}

/**
 * Groups tasks by phase, then orders each group so a task follows the tasks it depends on. Ties keep
 * the incoming order, so an order that already satisfies both rules is returned unchanged.
 * Dependencies across phases or on tasks not in the list never reorder anything.
 */
export function phaseOrdered<T>(tasks: readonly T[], process: DevelopmentProcess, idOf: (task: T) => string): T[] {
  const ranks = tasks.map((task) => phaseGroupRank(phaseGroup(idOf(task), process)));
  const order = tasks.map((_, i) => i).sort((a, b) => (ranks[a] !== ranks[b] ? ranks[a]! - ranks[b]! : a - b));
  const result: T[] = [];
  let start = 0;
  while (start < order.length) {
    let end = start;
    while (end < order.length && ranks[order[end]!] === ranks[order[start]!]) end += 1;
    result.push(...dependencyOrdered(order.slice(start, end).map((i) => tasks[i]!), process, idOf));
    start = end;
  }
  return result;
}
