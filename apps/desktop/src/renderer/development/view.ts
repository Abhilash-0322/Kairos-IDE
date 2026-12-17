// KAI-110 lane 4: pure view logic for the full-screen Process view, the
// viewer review bar and the queue hooks. Process rules
// (status, gating, tasks ahead, module status, phase order) come from
// @kairos/domain/development; this file only derives what the UI shows, with
// Focus Queue's user-facing text (ProjectTabView.swift, SideDocumentPane.swift,
// QueueView.swift). No React and no I/O, so node tests cover it directly.
import { joinDisplayParts } from "@kairos/domain/format-status";
import {
  ARTIFACT_DESCRIPTIONS, DEVELOPMENT_PHASES, PHASE_TITLES, STEP_STATUS_LABELS,
  artifactsOf, catalogArtifactForFile, completeAdvance, currentStep, dependencyOrdered, fileNameForArtifact, gatingSteps,
  isContractFileName, linkedTaskIDs, nextPhase, phaseIsAccepted, stepById, stepForArtifact, stepStatus, stepsIn,
  type AgentContractRole, type DevelopmentModule, type DevelopmentPhase, type DevelopmentProcess, type DevelopmentStep,
  type DevelopmentStepStatus, type DevelopmentStewardRun, type DevelopmentTicket,
} from "@kairos/domain/development";
import type { ContractStatus, ContractsResponse, DevelopmentArtifactInfo, DevelopmentGet, DevelopmentOp } from "../api/development.js";

/** Focus Queue's off-state text (ProjectTabView.processSection). */
export const OFF_TEXT = "Track concept → planning → scaffolding → modules → QA → release for this project. The placement model links new tasks and files to steps in the background, task status moves linked steps, and you accept each step. Agents get one line naming their step.";
export const CONTRACT_STEP_TEXT = "Generate, edit, and sign off both in Agent contracts below.";
export const CONTRACTS_FOOTNOTE = "Signed contracts reach agents by role: engineering launches get the engineering contract; task chat, project QChat, and orchestrator launches get the orchestrator contract. Saving one in the viewer signs it off.";
export const EXPERIMENTAL_BADGE = "EXPERIMENTAL · OPTIONAL";
export const EXPERIMENTAL_HELP = "Tracked but never required: the phase can be accepted while this step stays open.";
export const FEATURE_EXPERIMENTAL_HELP = "The development process is experimental: it may change, and it can be turned off per project.";
export const NO_MODULES_TEXT = "No modules yet. Optional and experimental: add a module when its design file starts, even as a stub. Success criteria never block a phase.";
export const MODULE_FILE_DESCRIPTION = "The module's responsibilities, interfaces, design, and success criteria. Criteria review is separate from implementation and QA.";
export const MODULE_STATUS_HINT = "Choose an earlier state to undo. Criteria acceptance does not verify implementation or QA.";

/** Focus Queue's marker help (DevelopmentStepStatus.help). */
export const STEP_HELP: Readonly<Record<DevelopmentStepStatus, string>> = {
  pending: "Pending. Click to mark complete; right-click keeps it pending.",
  inProgress: "In progress. Click to mark complete; right-click to mark incomplete.",
  done: "Done. Click to record human acceptance; right-click to mark incomplete.",
  accepted: "Accepted by human review. Right-click to mark incomplete.",
};

/** A marker click: pending or in progress becomes done; done becomes accepted (Focus Queue completeAdvance). */
export function markerAdvanceOp(step: string, status: DevelopmentStepStatus): DevelopmentOp {
  return { kind: "set_step_status", step, status: completeAdvance(status) };
}

/** The marker menu's "Mark incomplete": back to pending. */
export function markIncompleteOp(step: string): DevelopmentOp {
  return { kind: "set_step_status", step, status: "pending" };
}

export function markerLabel(step: DevelopmentStep, status: DevelopmentStepStatus): string {
  return `${step.title}: ${STEP_STATUS_LABELS[status]}. Activate to mark ${STEP_STATUS_LABELS[completeAdvance(status)].toLowerCase()}.`;
}

/** A phase's gating steps and how many are accepted (the track's fill). */
export function phaseProgress(process: DevelopmentProcess, phase: DevelopmentPhase): { accepted: number; total: number } {
  const gating = stepsIn(phase).filter((s) => !s.isExperimental);
  return { accepted: gating.filter((s) => stepStatus(process, s) === "accepted").length, total: gating.length };
}

export function phaseTitle(phase: DevelopmentPhase): string { return PHASE_TITLES[phase]; }

/** "Move the project to Phase 0" or "Current phase" (Focus Queue's phase stepper help). */
export function phaseHelp(process: DevelopmentProcess, phase: DevelopmentPhase): string {
  return phase === process.currentPhase ? "Current phase" : `Move the project to ${PHASE_TITLES[phase]}`;
}

/** The step's documents with their state; development.get's list wins, the process fills in what it lacks. */
export function stepArtifacts(data: DevelopmentGet, step: DevelopmentStep): DevelopmentArtifactInfo[] {
  const process = data.process;
  return artifactsOf(process, step).map((artifact) => {
    const known = data.artifacts.find((a) => a.artifact === artifact && a.step_id === step.id) ?? data.artifacts.find((a) => a.artifact === artifact);
    if (known !== undefined) return known;
    const checked = process?.steps[step.id]?.checkedArtifacts.includes(artifact) ?? false;
    return { artifact, file: fileNameForArtifact(process, artifact), step_id: step.id, exists: false, checked };
  });
}

export type ChipState = "checked" | "exists" | "missing";
export function artifactState(a: DevelopmentArtifactInfo): ChipState {
  return a.checked ? "checked" : a.exists ? "exists" : "missing";
}

/** Focus Queue's artifact chip help, plus the project's own file name. */
export function artifactHelp(a: DevelopmentArtifactInfo): string {
  const state = artifactState(a);
  return (state === "checked" ? "Reviewed. Click to open." : state === "exists" ? "Click to open, then mark it reviewed in the viewer." : "Not created yet.")
    + (a.file === a.artifact ? "" : ` This project keeps it as ${a.file}.`);
}

export function artifactLabel(a: DevelopmentArtifactInfo): string {
  return `${a.artifact}, ${a.checked ? "reviewed" : a.exists ? "not reviewed" : "missing"}`;
}

export function artifactDescription(artifact: string, step: DevelopmentStep): string {
  return ARTIFACT_DESCRIPTIONS[artifact] ?? step.summary;
}

/** "Guideline", or "research guideline" when a step has several. */
export function guidelineChipLabel(name: string, count: number): string {
  return count === 1 ? "Guideline" : `${name.replace("-guideline.md", "").replaceAll("-", " ")} guideline`;
}

export function noteHelp(source: string | undefined): string {
  return source === "steward" ? "Evidence from the background steward" : source === "tasks" ? "Derived from linked task status" : "Your note";
}

/** Focus Queue's steward caption. */
export function stewardCaption(run: DevelopmentStewardRun | undefined, running: boolean, now: number = Date.now()): string {
  if (running) return "Reviewing new tasks and files…";
  if (run === undefined) return "Updates itself from task status and project files.";
  const when = relativeTime(run.ranAt, now);
  if (run.error !== undefined) return `Last sync failed ${when}: ${run.error}`;
  return `Synced ${when}${run.model !== undefined ? ` · ${run.model}` : ""}. ${run.summary ?? ""}`.trimEnd();
}

/** "2 minutes ago", "yesterday": Foundation's named relative presentation. */
export function relativeTime(iso: string, now: number = Date.now()): string {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return iso;
  const seconds = Math.round((at - now) / 1000);
  const rtf = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
  const abs = Math.abs(seconds);
  if (abs < 60) return rtf.format(seconds, "second");
  if (abs < 3600) return rtf.format(Math.round(seconds / 60), "minute");
  if (abs < 86_400) return rtf.format(Math.round(seconds / 3600), "hour");
  if (abs < 7 * 86_400) return rtf.format(Math.round(seconds / 86_400), "day");
  return rtf.format(Math.round(seconds / (7 * 86_400)), "week");
}

// ----------------------------------------------------------------------- contracts

export const CONTRACT_FILES: Readonly<Record<AgentContractRole, string>> = { engineering: "agent-contract.md", orchestrator: "orchestration.md" };
export const CONTRACT_TITLES: Readonly<Record<AgentContractRole, string>> = { engineering: "Engineering", orchestrator: "Orchestrator" };
export const CONTRACT_DESCRIPTIONS: Readonly<Record<AgentContractRole, string>> = {
  engineering: "Project-specific engineering instructions. Signed Essentials reach engineering agents, alongside their provider's built-in contract.",
  orchestrator: "Project-specific orchestration instructions. Signed Essentials reach orchestrators and chat, alongside the built-in orchestrator rules.",
};

export type ContractChip = { label: string; tone: "success" | "warning" | "accent" | "muted"; help: string; openable: boolean };

/** Focus Queue's contract chip label, color and help (ProjectTabView.contractChip, contractHelp). */
export function contractChip(status: ContractStatus, now: number = Date.now()): ContractChip {
  const lines: string[] = [];
  let label: string; let tone: ContractChip["tone"];
  switch (status.state) {
    case "live":
      label = "live"; tone = "success";
      lines.push(`Signed off${status.signoff !== undefined ? ` ${relativeTime(status.signoff.signedAt, now)}` : ""}. ${CONTRACT_TITLES[status.role]} agents get its Essentials.`);
      break;
    case "pending":
      label = "changes pending sign-off"; tone = "warning";
      lines.push("Changed after sign-off; agents still get the signed version. Open it and sign off to make the change live.");
      break;
    case "unsigned":
      label = "not signed off"; tone = "accent";
      lines.push("No agent gets it until you sign it off. Open it, edit if needed, then sign off.");
      break;
    default:
      label = status.has_draft ? "draft only" : "missing"; tone = "muted";
      lines.push(status.has_draft ? "Only a draft exists. Open it and sign it off." : "Not written yet. Generate drafts both contracts.");
  }
  if (status.has_draft && status.state !== "missing") lines.push("A draft waits beside it; opening shows both side by side.");
  lines.push(...status.lint.slice(0, 6).map((l) => `Lint: ${l.text}`));
  if (status.lint.length > 6) lines.push(`… ${status.lint.length - 6} more lint warnings`);
  return { label, tone, help: lines.join("\n"), openable: status.has_draft || status.file_exists };
}

export function generateLabel(contracts: ContractsResponse | null): { label: string; help: string } {
  const anyFile = (contracts?.contracts ?? []).some((c) => c.state !== "missing" || c.has_draft);
  return anyFile
    ? { label: "Regenerate", help: "Draft new versions beside the current files with your QChat model. The live contracts change only when you sign off." }
    : { label: "Generate", help: "Draft both contracts from the planning documents with your QChat model, then review and sign off." };
}

// ----------------------------------------------------------------------- next for you

export type NextAction =
  | { kind: "review"; title: string; detail: string; step: DevelopmentStep; artifact: DevelopmentArtifactInfo }
  | { kind: "accept"; title: string; detail: string; step: DevelopmentStep }
  | { kind: "sign"; title: string; detail: string; contract: ContractStatus }
  | { kind: "advance"; title: string; detail: string; phase: DevelopmentPhase }
  | { kind: "current"; title: string; detail: string; step: DevelopmentStep; taskKeys: string[] };

/**
 * The single most useful human action (spec "Next for you"), in order:
 * review a document that exists but is unchecked; accept a done step; sign a
 * contract; advance the phase when every gating step is accepted; otherwise
 * the current step and its linked tasks. Contract documents are checked off
 * by signing, so they count as signing, not review.
 */
export function nextForYou(data: DevelopmentGet, contracts: ContractsResponse | null): NextAction | null {
  const process = data.process;
  if (process === null || !process.enabled) return null;
  const steps = stepsIn(process.currentPhase);
  for (const step of steps) {
    if (step.id === "contract") continue;
    for (const a of stepArtifacts(data, step)) {
      if (a.exists && !a.checked) return { kind: "review", title: `Review ${a.file}`, detail: `${step.title}: open it, then Mark reviewed in the viewer.`, step, artifact: a };
    }
  }
  for (const step of gatingSteps(process)) {
    if (stepStatus(process, step) === "done") return { kind: "accept", title: `Accept “${step.title}”`, detail: "Its work is done. Accepting records your review.", step };
  }
  for (const c of contracts?.contracts ?? []) {
    if (c.state === "unsigned" || c.state === "pending" || (c.state === "missing" && c.has_draft)) {
      return { kind: "sign", title: `Sign off ${c.file}`, detail: `${CONTRACT_TITLES[c.role]} agents get only signed text. Open it, then Sign off in the viewer.`, contract: c };
    }
  }
  if (phaseIsAccepted(process)) {
    const next = nextPhase(process.currentPhase);
    if (next !== null) return { kind: "advance", title: `Move to ${PHASE_TITLES[next]}`, detail: `Every ${PHASE_TITLES[process.currentPhase]} step is accepted.`, phase: next };
  }
  const step = currentStep(process);
  if (step === null) return null;
  const keys = linkedTaskIDs(process, { step: step.id });
  return { kind: "current", title: step.title, detail: keys.length === 0 ? "No linked tasks yet. Link one from the full view." : `Linked: ${shortList(keys, 4)}`, step, taskKeys: keys };
}

export function shortList(keys: readonly string[], max: number): string {
  return keys.length <= max ? keys.join(", ") : `${keys.slice(0, max).join(", ")} +${keys.length - max}`;
}

/** "KAI-031 runs ahead in Modules" or "KAI-031 +3 run ahead in Modules". */
export function aheadText(ahead: { phase: DevelopmentPhase; taskIDs: string[] }): string {
  const [first, ...rest] = ahead.taskIDs;
  return rest.length === 0 ? `${first} runs ahead in ${PHASE_TITLES[ahead.phase]}` : `${first} +${rest.length} run ahead in ${PHASE_TITLES[ahead.phase]}`;
}

// ----------------------------------------------------------------------- tasks

export const isOpenTicket = (t: DevelopmentTicket | undefined): boolean => t?.isOpen === true;

/** Open tasks with no link at all: the full view's "Unlinked tasks" tray. */
export function unlinkedTickets(data: DevelopmentGet): DevelopmentTicket[] {
  const links = data.process?.links ?? {};
  return data.tickets.filter((t) => t.isOpen && links[t.id.toUpperCase()] === undefined);
}

/** A phase's open linked tasks in dependency order (the full view's "Waits on" card). */
export function dependencyList(data: DevelopmentGet, phase: DevelopmentPhase): DevelopmentTicket[] {
  const process = data.process;
  if (process === null) return [];
  const tasks = data.tickets.filter((t) => t.isOpen && process.links[t.id.toUpperCase()]?.phase === phase && process.links[t.id.toUpperCase()]?.step !== null);
  return dependencyOrdered(tasks, process, (t) => t.id);
}

/** The keys linked to a step of any phase (the full view shows other phases read-only). */
export function stepTaskKeys(process: DevelopmentProcess, phase: DevelopmentPhase, stepId: string): string[] {
  return Object.entries(process.links).filter(([, l]) => l.phase === phase && l.step === stepId).map(([k]) => k).sort();
}

/** The drag-to-link payload for development.mutate: a step, or null for "Outside the process". */
export function linkOp(taskKey: string, step: string | null): { kind: "link"; task_key: string; step: string | null } {
  return { kind: "link", task_key: taskKey.toUpperCase(), step };
}

/** "Phase 0 · Scaffolding & environment" for a task linked to a step; null otherwise. */
export function stepChipLabel(process: DevelopmentProcess | null | undefined, taskKey: string | null | undefined): string | null {
  if (process == null || !process.enabled || taskKey == null || taskKey === "") return null;
  const link = process.links[taskKey.toUpperCase()];
  if (link === undefined) return null;
  if (link.step === null) return "Outside the process";
  const step = stepById(link.step, link.phase);
  return step === undefined ? PHASE_TITLES[link.phase] : joinDisplayParts([PHASE_TITLES[link.phase], step.title]);
}

/** Focus Queue's phase color rule: earlier phases still open are overdue, the current is active, the rest quiet. */
export function phaseTone(process: DevelopmentProcess, phase: DevelopmentPhase | null): "overdue" | "current" | "quiet" {
  if (phase === null) return "quiet";
  const index = DEVELOPMENT_PHASES.indexOf(phase), current = DEVELOPMENT_PHASES.indexOf(process.currentPhase);
  return index < current ? "overdue" : index === current ? "current" : "quiet";
}

/** The open tasks a task waits on, in the given queue order, then any others (Focus Queue openPrerequisites). */
export function openPrerequisites<T>(process: DevelopmentProcess | null | undefined, taskKey: string | null | undefined, openTasks: readonly T[], keyOf: (t: T) => string | null | undefined): T[] {
  if (process == null || !process.enabled || taskKey == null) return [];
  const ids = new Set((process.dependencies[taskKey.toUpperCase()] ?? []).map((k) => k.toUpperCase()));
  if (ids.size === 0) return [];
  return openTasks.filter((t) => { const k = keyOf(t); return k != null && ids.has(k.toUpperCase()); });
}

export function dependencyMessage(taskKey: string, prerequisite: string, enabled: boolean): string {
  return enabled ? `${taskKey} now waits on ${prerequisite}.` : `${taskKey} no longer waits on ${prerequisite}.`;
}

// ----------------------------------------------------------------------- modules

/** `M6 · Context storage` for catalog IDs; app-added modules keep their name. */
export function moduleTitle(module: DevelopmentModule): string {
  const id = module.id.toLowerCase();
  if (!/^m\d+$/.test(id)) return module.name;
  return joinDisplayParts([id.toUpperCase(), module.name.replaceAll("`", "")]);
}

// ----------------------------------------------------------------------- documents

/** A file under the project folder, relative to it; null for anything outside. */
export function projectRelative(data: DevelopmentGet, file: string): string | null {
  if (!file.startsWith("/")) return file;
  const dir = data.project_dir.endsWith("/") ? data.project_dir : `${data.project_dir}/`;
  return file.startsWith(dir) ? file.slice(dir.length) : null;
}

/** The viewer's review bar for a project document of an enabled process (Focus Queue developmentArtifactReview). */
export function artifactReviewFor(data: DevelopmentGet | null, path: string): { step: DevelopmentStep; artifact: string; checked: boolean; exists: boolean } | null {
  const process = data?.process;
  if (data == null || process == null || !process.enabled) return null;
  const name = path.split("/").pop() ?? path;
  if (path.includes("/") || isContractFileName(name)) return null; // contracts are checked off by signing
  const artifact = catalogArtifactForFile(process, name);
  if (artifact === null) return null;
  const step = stepForArtifact(artifact, process.planningGuidelines === true);
  if (step === undefined) return null;
  const info = data.artifacts.find((a) => a.artifact === artifact);
  return { step, artifact, checked: info?.checked ?? (process.steps[step.id]?.checkedArtifacts.includes(artifact) ?? false), exists: info?.exists ?? true };
}

/**
 * KAI-183: kairosd lists a contract's file and draft as absolute paths in the project folder, but a
 * project document opens by its project-relative path (the panel validator refuses "/..."). Contracts
 * and drafts sit at the project folder's top level, so the relative path is the file name.
 */
export function contractDocPath(file: string): string {
  return file.split("/").pop() ?? file;
}

/** The project-relative path the contract's Open button shows: the draft when there is one. */
export function contractOpenPath(status: Pick<ContractStatus, "file" | "draft_file" | "has_draft">): string {
  return contractDocPath(status.has_draft ? status.draft_file : status.file);
}

/** The contract role a project document signs, with whether it is the draft. */
export function contractForPath(contracts: ContractsResponse | null, path: string): { status: ContractStatus; isDraft: boolean } | null {
  for (const status of contracts?.contracts ?? []) {
    if (path === status.file || path === contractDocPath(status.file)) return { status, isDraft: false };
    if (path === status.draft_file || path === contractDocPath(status.draft_file)) return { status, isDraft: true };
  }
  return null;
}

/** Focus Queue's sign-off button label for the viewer. */
export function signOffLabel(isDraft: boolean, status: ContractStatus): string {
  return isDraft ? "Sign off draft" : status.state === "pending" ? "Sign off changes" : "Sign off";
}

export function signOffHelp(isDraft: boolean, status: ContractStatus): string {
  return isDraft ? `Replace the live ${CONTRACT_FILES[status.role]} with this draft and sign it off`
    : status.state === "pending" ? "This file changed after sign-off; agents still get the signed version. Sign off the text shown here to make it live."
    : "Not signed off, so no agent gets it yet. Sign off the text shown here to make it live.";
}

export function reviewHelp(stepTitle: string): string {
  return `${stepTitle}: checking off every document of a step marks it complete. Right-click the step marker in the Process view to reopen it.`;
}

// ----------------------------------------------------------------------- modules phase (canvas fb-3)

/** The module build and QA steps a module task links to. */
export const MODULE_BUILD_STEP = "build";
export const MODULE_QA_STEP = "module-qa";

/** Tasks linked to a module, sorted by key. */
export function moduleTaskKeys(process: DevelopmentProcess, moduleId: string): string[] {
  return Object.entries(process.links).filter(([, l]) => l.moduleID === moduleId).map(([key]) => key).sort();
}

/** Open Modules-phase tasks linked to a step but to no module ("No module yet"). */
export function looseModuleTaskKeys(data: DevelopmentGet): string[] {
  const process = data.process;
  if (process === null) return [];
  const open = new Set(data.tickets.filter((t) => t.isOpen).map((t) => t.id));
  return Object.entries(process.links)
    .filter(([key, l]) => l.phase === "implementation" && l.step !== null && (l.moduleID === undefined || l.moduleID === "") && open.has(key))
    .map(([key]) => key).sort();
}

/** Dropping a task on a module card: link it to that module (or none), keeping QA tasks on the QA step. */
export function moduleLinkOp(process: DevelopmentProcess, taskKey: string, moduleId: string | null): DevelopmentOp {
  const key = taskKey.toUpperCase();
  const step = process.links[key]?.step === MODULE_QA_STEP ? MODULE_QA_STEP : MODULE_BUILD_STEP;
  return { kind: "link", task_key: key, step, ...(moduleId !== null ? { module: moduleId } : {}) };
}

/** BUILD or QA for a module task row. */
export function moduleTaskTag(process: DevelopmentProcess, taskKey: string): "BUILD" | "QA" | null {
  const step = process.links[taskKey.toUpperCase()]?.step;
  return step === MODULE_QA_STEP ? "QA" : step === MODULE_BUILD_STEP ? "BUILD" : null;
}
