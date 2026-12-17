// KAI-110 lane 5 (master plan C2, narrowed to development-process staging): reading a Focus Queue
// support folder. Read-only: nothing here writes, renames or locks a Focus Queue file, and Kairos
// reads Focus Queue only when the user starts an import (`development.fq_projects`,
// `development.import_fq`). Focus Queue's layout:
//
// - `config.json` → `focusQueueProjects[]` (`id`, `name`, `taskPrefix`, `repositoryPath`,
//   `workspacePath`, `remote`, `dashboardPath`);
// - `projects/<id>/development.json` (Apple reference-date seconds), the documents beside it;
// - the dashboard at `dashboardPath` → `tickets[]`;
// - `tasks/<KEY>/context.json` → `subtasks[].initialPrompt`, and the launch capsule
//   `tracking/placements/<launchID>.json` (`generatedAt`) that times it.
import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, posix } from "node:path";
import {
  CONCEPT_FILE_NAME,
  DEVELOPMENT_FILE_NAME,
  DEVELOPMENT_PHASES,
  appleSecondsToIso,
  artifactsOf,
  decodeFocusQueueProcess,
  fileNameForArtifact,
  stepsIn,
  type DevelopmentProcess,
} from "@kairos/domain/development";

export const FQ_SUPPORT_DEFAULT = join(homedir(), "Library", "Application Support", "ECC Focus Queue");
/** Kairos keeps Focus Queue's processed concept document under this name (the maintainer, 2026-12-02). */
export const FQ_CONCEPT_SUMMARY_FILE = "concept-fq-summary.md";
export const FQ_CONTRACT_REVIEW_FILE = "contract-review.md";
export const FQ_MODULE_FOLDER = "modules";

/** A Focus Queue import refusal; kairosd maps `code` to a KSP error. */
export class FqImportError extends Error {
  readonly code: "E_NOT_FOUND" | "E_INVALID_ARGUMENT" | "E_REFUSED";
  readonly details: Record<string, unknown>;
  constructor(code: FqImportError["code"], message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "FqImportError";
    this.code = code;
    this.details = details;
  }
}

export interface FqProjectEntry {
  id: string;
  name: string;
  taskPrefix: string;
  repositoryPath: string;
  workspacePath: string;
  remote: string | null;
  dashboardPath: string;
}

export interface FqTicket {
  id: string;
  title: string;
  summary: string;
  status: string;
  priority: string;
  /** The ticket's createdAt as Focus Queue wrote it (a date string), when present. */
  createdAt?: string;
}

/** One Focus Queue document and where Kairos keeps it, both relative to the project folder. */
export interface FqDocument {
  source: string;
  target: string;
  /** The catalog artifact it stands for, when it is a step document. */
  artifact?: string;
  bytes: Buffer;
  sha256: string;
}

export interface FqPrompt {
  taskKey: string;
  subtaskId: string;
  text: string;
  /** ISO 8601. */
  at: string;
  /** Where the time came from: `launch` (the launch capsule), `subtask` (its earliest date), `ticket`, `context`. */
  timedBy: "launch" | "subtask" | "ticket" | "context";
}

/** A record the import cannot take as it is. Reported in the result and the report, never dropped silently. */
export interface FqQuarantine {
  kind:
    | "unknown_step"
    | "unknown_module"
    | "invalid_key"
    | "foreign_key"
    | "summary_truncated"
    | "title_truncated"
    | "missing_document"
    | "missing_task"
    | "invalid_task"
    | "unknown_field"
    | "invalid_document_name"
    | "status_refused";
  /** The record: a task key, a step id, a file, or a JSON path. */
  subject: string;
  detail: string;
}

export interface FqInput {
  support: string;
  project: FqProjectEntry;
  /** `projects/<id>` in the Focus Queue support folder. */
  projectDir: string;
  process: DevelopmentProcess;
  /** The parsed development.json, for field checks. */
  raw: Record<string, unknown>;
  tickets: FqTicket[];
  documents: FqDocument[];
  prompts: FqPrompt[];
  /** Records the reader could not take. */
  quarantine: FqQuarantine[];
  /** SHA-256 of every input the import reads, in a canonical order (the rehearsal key). */
  hash: string;
}

const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const TASK_FOLDER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

async function readJson(path: string, what: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new FqImportError("E_NOT_FOUND", `${what} does not exist: ${path}`, { path });
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new FqImportError("E_INVALID_ARGUMENT", `${what} is not valid JSON: ${(error as Error).message}`, { path });
  }
}

/** A regular file's bytes; null when absent, a symlink, or not a file. */
async function regularBytes(path: string): Promise<Buffer | null> {
  try {
    const info = await lstat(path);
    if (!info.isFile()) return null;
    return await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") return null;
    throw error;
  }
}

function entryOf(raw: unknown): FqProjectEntry | null {
  if (!isObject(raw) || typeof raw["id"] !== "string") return null;
  return {
    id: raw["id"],
    name: str(raw["name"]) || raw["id"],
    taskPrefix: str(raw["taskPrefix"]),
    repositoryPath: str(raw["repositoryPath"]),
    workspacePath: str(raw["workspacePath"]),
    remote: typeof raw["remote"] === "string" ? raw["remote"] : null,
    dashboardPath: str(raw["dashboardPath"]),
  };
}

/** Every project in Focus Queue's config.json. */
export async function readFqProjects(support: string): Promise<FqProjectEntry[]> {
  const config = await readJson(join(support, "config.json"), "Focus Queue's config.json");
  const list = isObject(config) && Array.isArray(config["focusQueueProjects"]) ? config["focusQueueProjects"] : [];
  return list.map(entryOf).filter((e): e is FqProjectEntry => e !== null && PROJECT_ID.test(e.id));
}

/** The decoded development.json of a project, or null when it has none. Throws a malformed file. */
async function readFqProcess(support: string, id: string): Promise<{ process: DevelopmentProcess; raw: Json; text: string } | null> {
  const path = join(support, "projects", id, DEVELOPMENT_FILE_NAME);
  const bytes = await regularBytes(path);
  if (bytes === null) return null;
  const text = bytes.toString("utf8");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new FqImportError("E_INVALID_ARGUMENT", `Focus Queue's ${path} is not valid JSON: ${(error as Error).message}`, { path });
  }
  if (!isObject(raw)) throw new FqImportError("E_INVALID_ARGUMENT", `Focus Queue's ${path} is not a JSON object`, { path });
  return { process: decodeFocusQueueProcess(raw), raw, text };
}

export interface FqProjectSummary {
  fq_project_id: string;
  name: string;
  task_prefix: string;
  repository_path: string;
  phase: string;
  links: number;
  modules: number;
}

/** Focus Queue projects whose development.json has `enabled: true` (`development.fq_projects`). */
export async function listFqProjects(support: string, trace: (event: string, fields: object) => void = () => {}): Promise<FqProjectSummary[]> {
  const out: FqProjectSummary[] = [];
  for (const project of await readFqProjects(support)) {
    let read;
    try {
      read = await readFqProcess(support, project.id);
    } catch (error) {
      trace("development.fq_unreadable", { fq_project_id: project.id, message: (error as Error).message.slice(0, 200) });
      continue;
    }
    if (read === null || !read.process.enabled) continue;
    out.push({
      fq_project_id: project.id,
      name: project.name,
      task_prefix: project.taskPrefix,
      repository_path: project.repositoryPath,
      phase: read.process.currentPhase,
      links: Object.keys(read.process.links).length,
      modules: read.process.modules.length,
    });
  }
  return out;
}

/** A project-relative document name that stays inside the project folder. */
export function safeRelative(name: string): boolean {
  if (name === "" || name.startsWith("/") || name.includes("\\") || name.includes("\0")) return false;
  return name.split("/").every((part) => part !== "" && part !== "." && part !== ".." && !part.startsWith("."));
}

/** Every regular file under `modules/`, relative to the project folder; symlinks and dotfiles are skipped. */
async function moduleFiles(projectDir: string, relative = FQ_MODULE_FOLDER): Promise<string[]> {
  let entries;
  try {
    const info = await lstat(join(projectDir, relative));
    if (!info.isDirectory()) return [];
    entries = await readdir(join(projectDir, relative), { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const out: string[] = [];
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (entry.name.startsWith(".")) continue;
    const child = posix.join(relative, entry.name);
    if (entry.isDirectory()) out.push(...(await moduleFiles(projectDir, child)));
    else if (entry.isFile()) out.push(child);
  }
  return out;
}

/** The time of a subtask's initial prompt: its launch capsule, else its earliest date. */
async function promptTime(support: string, subtask: Json): Promise<{ at: string; timedBy: FqPrompt["timedBy"] } | null> {
  const launchId = isObject(subtask["launchConfiguration"]) ? subtask["launchConfiguration"]["launchID"] : undefined;
  if (typeof launchId === "string" && TASK_FOLDER.test(launchId)) {
    const bytes = await regularBytes(join(support, "tracking", "placements", `${launchId}.json`));
    if (bytes !== null) {
      try {
        const capsule = JSON.parse(bytes.toString("utf8")) as unknown;
        const generated = isObject(capsule) ? capsule["generatedAt"] : undefined;
        if (typeof generated === "number" && Number.isFinite(generated)) return { at: appleSecondsToIso(generated), timedBy: "launch" };
      } catch {
        // An unreadable capsule falls back to the subtask's own dates.
      }
    }
  }
  const dates = Object.entries(subtask)
    .filter(([key, value]) => key.endsWith("At") && typeof value === "number" && Number.isFinite(value))
    .map(([, value]) => value as number);
  if (dates.length > 0) return { at: appleSecondsToIso(Math.min(...dates)), timedBy: "subtask" };
  return null;
}

function dateString(value: string | undefined): string | null {
  if (value === undefined) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

/** The task keys the import takes: every key in `links` or `dependencies` (option A, KAI-110 D1). */
export function importedKeys(process: DevelopmentProcess): string[] {
  const keys = new Set<string>(Object.keys(process.links));
  for (const [key, list] of Object.entries(process.dependencies)) {
    keys.add(key);
    for (const prerequisite of list) keys.add(prerequisite);
  }
  return [...keys].sort();
}

/** Everything one import reads, with its input hash. Refuses a project whose process is off. */
export async function readFqInput(support: string, fqProjectId: string): Promise<FqInput> {
  if (!PROJECT_ID.test(fqProjectId)) throw new FqImportError("E_INVALID_ARGUMENT", "fq_project_id is not a Focus Queue project id", { fq_project_id: fqProjectId });
  const project = (await readFqProjects(support)).find((p) => p.id === fqProjectId);
  if (project === undefined) throw new FqImportError("E_NOT_FOUND", `Focus Queue has no project ${fqProjectId}.`, { fq_project_id: fqProjectId });
  const projectDir = join(support, "projects", project.id);
  const read = await readFqProcess(support, project.id);
  if (read === null || !read.process.enabled) {
    throw new FqImportError("E_REFUSED", `${project.name} has no development process in Focus Queue. Enable it there before importing.`, { code: "process_off", fq_project_id: fqProjectId });
  }
  const { process, raw, text } = read;
  const quarantine: FqQuarantine[] = [];

  // Tickets.
  if (project.dashboardPath === "") throw new FqImportError("E_NOT_FOUND", `${project.name} has no dashboard in Focus Queue's config.json.`, { fq_project_id: fqProjectId });
  const dashboard = await readJson(project.dashboardPath, `${project.name}'s Focus Queue dashboard`);
  const rawTickets = isObject(dashboard) && Array.isArray(dashboard["tickets"]) ? dashboard["tickets"] : [];
  const tickets: FqTicket[] = [];
  for (const [index, t] of rawTickets.entries()) {
    if (!isObject(t) || typeof t["id"] !== "string") {
      quarantine.push({ kind: "invalid_task", subject: `tickets[${index}]`, detail: "the dashboard ticket has no id" });
      continue;
    }
    tickets.push({
      id: t["id"],
      title: str(t["title"]),
      summary: str(t["summary"]),
      status: str(t["status"]),
      priority: str(t["priority"]),
      ...(typeof t["createdAt"] === "string" ? { createdAt: t["createdAt"] } : {}),
    });
  }

  // Documents: step artifacts (through artifactNames), contracts, drafts, the contract review, modules/.
  const documents: FqDocument[] = [];
  const seen = new Set<string>();
  const add = async (source: string, target: string, artifact: string | undefined, required: boolean): Promise<void> => {
    if (seen.has(target)) return;
    if (!safeRelative(source) || !safeRelative(target)) {
      quarantine.push({ kind: "invalid_document_name", subject: source, detail: "the file name leaves the project folder or is hidden; not copied" });
      return;
    }
    seen.add(target);
    const bytes = await regularBytes(join(projectDir, source));
    if (bytes === null) {
      if (required) quarantine.push({ kind: "missing_document", subject: source, detail: artifact === undefined ? "not in Focus Queue's project folder" : `${artifact}: not in Focus Queue's project folder` });
      return;
    }
    documents.push({ source, target, ...(artifact === undefined ? {} : { artifact }), bytes, sha256: sha256(bytes) });
  };
  for (const phase of DEVELOPMENT_PHASES) {
    for (const step of stepsIn(phase)) {
      // Guideline documents count whether or not guidelines are on: an existing one is copied.
      for (const artifact of [...artifactsOf(process, step), ...(process.planningGuidelines === true ? [] : step.guidelineArtifacts)]) {
        const file = fileNameForArtifact(process, artifact);
        const required = artifactsOf(process, step).includes(artifact);
        // Focus Queue's concept document is its processed summary; Kairos's concept.md is the verbatim record.
        await add(file, artifact === CONCEPT_FILE_NAME ? FQ_CONCEPT_SUMMARY_FILE : file, artifact, required);
      }
    }
  }
  const top = await readdir(projectDir).catch(() => [] as string[]);
  for (const name of top.filter((n) => n.endsWith(".draft.md")).sort()) await add(name, name, undefined, false);
  await add(FQ_CONTRACT_REVIEW_FILE, FQ_CONTRACT_REVIEW_FILE, undefined, false);
  for (const file of await moduleFiles(projectDir)) await add(file, file, undefined, false);

  // Initial prompts of the imported tasks, verbatim (Kairos's concept step).
  const byKey = new Map(tickets.map((t) => [t.id.toUpperCase(), t]));
  const prompts: FqPrompt[] = [];
  for (const key of importedKeys(process)) {
    if (!TASK_FOLDER.test(key)) continue;
    const bytes = await regularBytes(join(support, "tasks", key, "context.json"));
    if (bytes === null) continue;
    let context: unknown;
    try {
      context = JSON.parse(bytes.toString("utf8"));
    } catch {
      quarantine.push({ kind: "invalid_task", subject: key, detail: "tasks/<key>/context.json is not valid JSON; its prompts are not recorded" });
      continue;
    }
    if (!isObject(context) || !Array.isArray(context["subtasks"])) continue;
    for (const subtask of context["subtasks"]) {
      if (!isObject(subtask) || typeof subtask["initialPrompt"] !== "string" || subtask["initialPrompt"].trim() === "") continue;
      let time = await promptTime(support, subtask);
      if (time === null) {
        const ticketDate = dateString(byKey.get(key)?.createdAt);
        const contextDate = typeof context["updatedAt"] === "number" ? appleSecondsToIso(context["updatedAt"]) : null;
        time = ticketDate !== null ? { at: ticketDate, timedBy: "ticket" } : contextDate !== null ? { at: contextDate, timedBy: "context" } : null;
      }
      if (time === null) {
        quarantine.push({ kind: "invalid_task", subject: `${key}/${str(subtask["id"])}`, detail: "the initial prompt has no time Focus Queue recorded; not recorded" });
        continue;
      }
      prompts.push({ taskKey: key, subtaskId: str(subtask["id"]), text: subtask["initialPrompt"], ...time });
    }
  }

  const hash = sha256(JSON.stringify({
    project,
    process: text,
    tickets,
    documents: documents.map((d) => [d.source, d.target, d.sha256]),
    prompts: prompts.map((p) => [p.taskKey, p.subtaskId, p.at, sha256(p.text)]),
  }));
  return { support, project, projectDir, process, raw, tickets, documents, prompts, quarantine, hash };
}
