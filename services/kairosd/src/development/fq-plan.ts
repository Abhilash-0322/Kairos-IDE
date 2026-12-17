// KAI-110 lane 5: the pure half of a Focus Queue import. It turns what fq-source.ts read and the
// Kairos tasks the import touches into the process to write, the tasks to create or update
// (option A of KAI-110 decision D1: every task named in `links` or `dependencies`), and the
// quarantine: every record the import cannot take as it is, reported and never dropped silently.
import { TASK_KEY_PATTERN, TASK_PRIORITIES, TASK_STATUSES, TASK_SUMMARY_MAX, isOpenTaskStatus, taskTransition, type TaskStatus } from "@kairos/domain";
import {
  cloneDevelopmentProcess,
  encodeDevelopmentProcess,
  phaseOfStep,
  reconcile,
  stepById,
  type DevelopmentProcess,
  type DevelopmentTicket,
} from "@kairos/domain/development";
import { importedKeys, type FqInput, type FqQuarantine, type FqTicket } from "./fq-source.js";

/** A Kairos task the import reads: any task holding one of the imported keys, in any project. */
export interface KairosTaskRow {
  id: string;
  project_id: string;
  key: string;
  title: string;
  summary: string | null;
  status: string;
  priority: string;
  revision: number;
  /** Agents recorded on the task. */
  agents: number;
  /** KAI-156 lane F: the task's former keys (task_key_aliases), so an old Focus Queue key finds it. */
  aliases?: string[];
}

export interface TaskFields {
  title: string;
  summary: string;
  status: TaskStatus;
  priority: string;
}
export interface TaskCreate extends TaskFields { key: string }
export interface TaskUpdate {
  task_id: string;
  key: string;
  revision: number;
  /** Only the fields that differ from the Kairos row. */
  changes: Partial<TaskFields>;
}

export interface FqPlan {
  process: DevelopmentProcess;
  creates: TaskCreate[];
  updates: TaskUpdate[];
  unchanged: string[];
  quarantine: FqQuarantine[];
  /** Kairos records a re-run replaces that Focus Queue does not have: reported, not kept. */
  kairosOnly: { links: string[]; dependencies: string[]; modules: string[] };
  /** What the next reconcile would change after the import (expected: nothing). */
  reconcileChanges: string[];
}

/** Focus Queue status → Kairos status: `review` becomes `qa`; the rest are the same words. */
export function mapFqStatus(status: string): TaskStatus | null {
  const lower = status.toLowerCase();
  const mapped = lower === "review" ? "qa" : lower;
  return (TASK_STATUSES as readonly string[]).includes(mapped) ? (mapped as TaskStatus) : null;
}

/** The first `max` code points. */
function codePoints(text: string, max: number): string {
  const points = [...text];
  return points.length <= max ? text : points.slice(0, max).join("");
}
/** At most `max` UTF-16 units (the task title rule), never splitting a code point. */
function utf16Units(text: string, max: number): string {
  if (text.length <= max) return text;
  let out = "";
  for (const point of text) {
    if (out.length + point.length > max) break;
    out += point;
  }
  return out;
}

const TOP_FIELDS = ["schemaVersion", "enabled", "currentPhase", "steps", "modules", "links", "dependencies", "steward", "contracts", "planningGuidelines", "artifactNames", "moduleReviewOrder", "updatedAt"];
const RECORD_FIELDS: Record<string, string[]> = {
  steps: ["status", "note", "updatedAt", "source", "checkedArtifacts"],
  modules: ["id", "name", "file", "criteriaAccepted", "implemented", "qaAccepted", "selectedStatus"],
  links: ["phase", "step", "moduleID", "source", "updatedAt"],
  contracts: ["sha256", "signedAt", "signedBy", "text"],
};
const STEWARD_FIELDS = ["signature", "ranAt", "model", "error", "summary"];
type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** Fields Focus Queue wrote that Kairos's process has no place for. */
function unknownFields(raw: Json): FqQuarantine[] {
  const out: FqQuarantine[] = [];
  const flag = (path: string) => out.push({ kind: "unknown_field", subject: path, detail: "Kairos's development.json has no such field; not imported" });
  for (const key of Object.keys(raw)) if (!TOP_FIELDS.includes(key)) flag(key);
  for (const [group, fields] of Object.entries(RECORD_FIELDS)) {
    const value = raw[group];
    const records: [string, unknown][] = Array.isArray(value) ? value.map((v, i) => [`${group}[${i}]`, v]) : isObject(value) ? Object.entries(value).map(([k, v]) => [`${group}.${k}`, v]) : [];
    for (const [path, record] of records) if (isObject(record)) for (const key of Object.keys(record)) if (!fields.includes(key)) flag(`${path}.${key}`);
  }
  if (isObject(raw["steward"])) for (const key of Object.keys(raw["steward"])) if (!STEWARD_FIELDS.includes(key)) flag(`steward.${key}`);
  const order = raw["moduleReviewOrder"];
  if (order !== undefined && order !== null && order !== "parallel" && order !== "sequential") {
    out.push({ kind: "unknown_field", subject: "moduleReviewOrder", detail: `${JSON.stringify(order)} is not a review order; imported as parallel (Focus Queue reads it the same way)` });
  }
  return out;
}

/** The Kairos ticket facts for a task after the import (for the reconcile preview). */
const ticketOf = (key: string, fields: { title: string; summary: string | null; status: string }): DevelopmentTicket => ({
  id: key.toUpperCase(),
  title: fields.title,
  summary: fields.summary ?? "",
  status: fields.status,
  isOpen: (TASK_STATUSES as readonly string[]).includes(fields.status) && isOpenTaskStatus(fields.status as TaskStatus),
});

/** A short description of what reconcile changed, for the report. */
function describeReconcile(before: DevelopmentProcess, after: DevelopmentProcess): string[] {
  if (encodeDevelopmentProcess(before) === encodeDevelopmentProcess(after)) return [];
  const out: string[] = [];
  for (const key of Object.keys(before.links)) if (!(key in after.links)) out.push(`link ${key} removed (no such task)`);
  for (const key of Object.keys(before.dependencies)) {
    if (JSON.stringify(before.dependencies[key]) !== JSON.stringify(after.dependencies[key])) out.push(`dependencies of ${key} changed`);
  }
  for (const [id, state] of Object.entries(after.steps)) {
    const was = before.steps[id];
    if (was === undefined || was.status !== state.status || was.note !== state.note) out.push(`step ${id}: ${was?.status ?? "pending"} → ${state.status} (${state.note ?? "no note"})`);
  }
  for (const module of after.modules) {
    const was = before.modules.find((m) => m.id === module.id);
    if (was !== undefined && was.implemented !== module.implemented) out.push(`module ${module.id} marked implemented`);
  }
  return out.length > 0 ? out : ["the process changes in a field the summary does not name"];
}

export interface PlanInput {
  fq: FqInput;
  /** The Kairos project the import writes into. */
  projectId: string;
  /** Every Kairos task holding an imported key (any project), and every task of the target project. */
  tasks: KairosTaskRow[];
  /** The Kairos process before the import, or null. */
  existing: DevelopmentProcess | null;
}

export function planFqImport({ fq, projectId, tasks, existing }: PlanInput): FqPlan {
  const quarantine: FqQuarantine[] = [...fq.quarantine, ...unknownFields(fq.raw)];
  const byTicket = new Map<string, FqTicket>();
  for (const ticket of fq.tickets) if (!byTicket.has(ticket.id.toUpperCase())) byTicket.set(ticket.id.toUpperCase(), ticket);
  const byKey = new Map<string, KairosTaskRow>();
  for (const task of tasks) byKey.set(task.key.toUpperCase(), task);
  // KAI-156 lane F: a former key names the same task; a current key always wins.
  for (const task of tasks) for (const alias of task.aliases ?? []) if (!byKey.has(alias.toUpperCase())) byKey.set(alias.toUpperCase(), task);

  const creates: TaskCreate[] = [];
  const updates: TaskUpdate[] = [];
  const unchanged: string[] = [];
  const blocked = new Set<string>(); // keys whose task is not in this Kairos project after the import
  const after = new Map<string, { title: string; summary: string | null; status: string }>();

  for (const key of importedKeys(fq.process)) {
    const ticket = byTicket.get(key);
    if (ticket === undefined) {
      quarantine.push({ kind: "missing_task", subject: key, detail: "linked in Focus Queue's process but not on its dashboard; no task to import" });
      blocked.add(key);
      continue;
    }
    if (!TASK_KEY_PATTERN.test(key)) {
      quarantine.push({ kind: "invalid_key", subject: key, detail: "not a Kairos task key (1 to 64 letters, digits, '.', '_' or '-')" });
      blocked.add(key);
      continue;
    }
    const status = mapFqStatus(ticket.status);
    if (status === null) {
      quarantine.push({ kind: "invalid_task", subject: key, detail: `status ${JSON.stringify(ticket.status)} is not a Focus Queue status Kairos maps` });
      blocked.add(key);
      continue;
    }
    if (ticket.title.trim() === "") {
      quarantine.push({ kind: "invalid_task", subject: key, detail: "the Focus Queue ticket has no title" });
      blocked.add(key);
      continue;
    }
    const title = utf16Units(ticket.title, 200);
    if (title !== ticket.title) quarantine.push({ kind: "title_truncated", subject: key, detail: `title cut from ${ticket.title.length} to 200 characters` });
    const summary = codePoints(ticket.summary, TASK_SUMMARY_MAX);
    if (summary !== ticket.summary) quarantine.push({ kind: "summary_truncated", subject: key, detail: `summary cut from ${[...ticket.summary].length} to ${TASK_SUMMARY_MAX} characters (Kairos's cap)` });
    let priority = ticket.priority.toLowerCase();
    if (!(TASK_PRIORITIES as readonly string[]).includes(priority)) {
      quarantine.push({ kind: "invalid_task", subject: key, detail: `priority ${JSON.stringify(ticket.priority)} is not a Kairos priority; imported as medium` });
      priority = "medium";
    }
    const fields: TaskFields = { title, summary, status, priority };
    const row = byKey.get(key);
    if (row === undefined) {
      creates.push({ key, ...fields });
      after.set(key, { title, summary, status });
      continue;
    }
    if (row.project_id !== projectId) {
      quarantine.push({ kind: "foreign_key", subject: key, detail: `Kairos task ${row.key} belongs to another project (${row.project_id}); keys are unique per install, so it is not imported` });
      blocked.add(key);
      continue;
    }
    const changes: Partial<TaskFields> = {};
    if (row.title !== title) changes.title = title;
    if ((row.summary ?? "") !== summary) changes.summary = summary;
    if (row.priority !== priority) changes.priority = priority;
    if (row.status !== status) {
      const outcome = taskTransition(row.status as TaskStatus, { kind: "update", to: status, by: "user" });
      const closing = status === "resolved" || status === "cancelled";
      if (!outcome.ok) {
        quarantine.push({ kind: "status_refused", subject: key, detail: `Kairos keeps ${row.status}: ${outcome.reason} (Focus Queue has ${ticket.status})` });
      } else if (closing && row.agents > 0) {
        quarantine.push({ kind: "status_refused", subject: key, detail: `Kairos keeps ${row.status}: the task has Kairos agents, so close it in Kairos, where cleanup runs (Focus Queue has ${ticket.status})` });
      } else {
        changes.status = status;
      }
    }
    after.set(key, { title: changes.title ?? row.title, summary: changes.summary ?? row.summary, status: changes.status ?? row.status });
    if (Object.keys(changes).length === 0) unchanged.push(key);
    else updates.push({ task_id: row.id, key: row.key, revision: row.revision, changes });
  }

  // The process: Focus Queue's, minus the records that cannot be imported.
  const process = cloneDevelopmentProcess(fq.process);
  for (const id of Object.keys(process.steps)) {
    if (phaseOfStep(id) === undefined) {
      quarantine.push({ kind: "unknown_step", subject: `steps.${id}`, detail: "no step with that id in the catalog; its state is not imported" });
      delete process.steps[id];
    }
  }
  const moduleIds = new Set(process.modules.map((m) => m.id));
  for (const [key, link] of Object.entries(process.links)) {
    if (blocked.has(key)) {
      quarantine.push({ kind: "missing_task", subject: `links.${key}`, detail: "the link's task is not imported (see its record); the link is not imported" });
      delete process.links[key];
    } else if (link.step !== null && stepById(link.step, link.phase) === undefined) {
      quarantine.push({ kind: "unknown_step", subject: `links.${key}`, detail: `no step ${link.step} in ${link.phase}; the link is not imported` });
      delete process.links[key];
    } else if (link.moduleID !== undefined && !moduleIds.has(link.moduleID)) {
      quarantine.push({ kind: "unknown_module", subject: `links.${key}`, detail: `no module ${link.moduleID}; the link is not imported` });
      delete process.links[key];
    }
  }
  for (const [key, list] of Object.entries(process.dependencies)) {
    if (blocked.has(key)) {
      quarantine.push({ kind: "missing_task", subject: `dependencies.${key}`, detail: "the task is not imported; its dependencies are not imported" });
      delete process.dependencies[key];
      continue;
    }
    const kept = list.filter((id) => !blocked.has(id));
    for (const id of list.filter((k) => blocked.has(k))) {
      quarantine.push({ kind: "missing_task", subject: `dependencies.${key}`, detail: `prerequisite ${id} is not imported; dropped from ${key}'s list` });
    }
    if (kept.length === 0) delete process.dependencies[key];
    else process.dependencies[key] = kept;
  }

  const kairosOnly = {
    links: existing === null ? [] : Object.keys(existing.links).filter((k) => !(k in fq.process.links)).sort(),
    dependencies: existing === null ? [] : Object.keys(existing.dependencies).filter((k) => !(k in fq.process.dependencies)).sort(),
    modules: existing === null ? [] : existing.modules.filter((m) => !fq.process.modules.some((f) => f.id === m.id)).map((m) => m.id),
  };

  // Reconcile preview against every task of the project after the import.
  const tickets: DevelopmentTicket[] = [];
  for (const task of tasks) if (task.project_id === projectId && !after.has(task.key.toUpperCase())) tickets.push(ticketOf(task.key, task));
  for (const [key, fields] of after) tickets.push(ticketOf(key, fields));
  const preview = cloneDevelopmentProcess(process);
  reconcile(preview, tickets, process.updatedAt);
  const reconcileChanges = describeReconcile(process, preview);

  return { process, creates, updates, unchanged, quarantine, kairosOnly, reconcileChanges };
}
