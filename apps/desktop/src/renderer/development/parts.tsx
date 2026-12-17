// KAI-110 lane 4: the pieces the full-screen Process view is built from,
// ported from Focus Queue's ProjectTabView (step rows, artifact and
// guideline chips, the document information menu, steward line, Agent
// contracts, the Modules card) plus the new phase track, "Next for you"
// callout and live task chips. Text, help and order follow Focus Queue.
import { joinDisplayParts } from "@kairos/domain/format-status";
import { useState, type DragEvent, type ReactNode } from "react";
import {
  DEVELOPMENT_PHASES, MODULE_REPOSITORY_FOLDER, MODULE_STATUSES, MODULE_STATUS_TITLES, PHASE_BRIEFS, PHASE_TITLES, STEP_STATUS_LABELS,
  effectiveModuleReviewOrder, linkedTaskIDs, moduleBlockedBy, moduleForFile, moduleStatus, stepGuidelines, stepStatus, stepsIn, tasksAhead,
  ARTIFACT_GUIDELINES, MODULE_GUIDELINE, moduleFileDisplayTitle,
  type DevelopmentModule, type DevelopmentModuleStatus, type DevelopmentPhase, type DevelopmentProcess, type DevelopmentStep,
} from "@kairos/domain/development";
import type { ContractStatus, DevelopmentArtifactInfo, DevelopmentGet } from "../api/development.js";
import type { QueueTask } from "../api/tasks.js";
import { MenuButton, type MenuItem } from "../queue/Menu.js";
import { statusLabel } from "../queue/queue-view.js";
import type { FileRoot, WorkbenchIntents } from "../workbench/intents.js";
import type { DevelopmentModel, DevelopmentSnapshot } from "./model.js";
import {
  CONTRACTS_FOOTNOTE, CONTRACT_DESCRIPTIONS, CONTRACT_STEP_TEXT, EXPERIMENTAL_BADGE, EXPERIMENTAL_HELP, FEATURE_EXPERIMENTAL_HELP, MODULE_FILE_DESCRIPTION, MODULE_STATUS_HINT, NO_MODULES_TEXT, STEP_HELP,
  aheadText, artifactDescription, artifactHelp, artifactLabel, artifactState, contractChip, contractOpenPath, generateLabel, guidelineChipLabel, markIncompleteOp, markerAdvanceOp, markerLabel, moduleTitle, noteHelp,
  phaseHelp, phaseProgress, stepArtifacts, stewardCaption, type NextAction,
} from "./view.js";

/** Everything a Process surface needs from the app. */
export type ProcessContext = {
  dev: DevelopmentModel;
  snap: DevelopmentSnapshot;
  data: DevelopmentGet;
  process: DevelopmentProcess;
  projectId: string;
  projectName: string;
  intents: WorkbenchIntents;
  /** Live queue tasks by uppercase key, for chips (status, agents). */
  tasksByKey: ReadonlyMap<string, QueueTask>;
  /** Shows a task in the queue rail (a chip click). */
  focusTask: (key: string) => void;
  now: number;
};

export const projectRoot = (ctx: ProcessContext): FileRoot => ({ kind: "project", project_id: ctx.projectId });
const busy = (ctx: ProcessContext) => ctx.snap.busy !== null;

export function openProjectDoc(ctx: ProcessContext, path: string): void {
  ctx.intents.openDocument(projectRoot(ctx), path);
}

function openGuideline(ctx: ProcessContext, name: string): void {
  ctx.intents.openGuideline?.(name);
}

// ----------------------------------------------------------------------- step rows

export function StepMarker(props: { ctx: ProcessContext; step: DevelopmentStep; disabled?: boolean }) {
  const { ctx, step } = props;
  const status = stepStatus(ctx.process, step);
  return (
    <MenuButton className={`dev-marker ${status}`} ariaLabel={markerLabel(step, status)} title={STEP_HELP[status]} disabled={props.disabled === true || busy(ctx)}
      label={<i aria-hidden="true" />}
      onPrimary={() => void ctx.dev.mutate(markerAdvanceOp(step.id, status))}
      items={() => [{ label: "Mark incomplete", onSelect: () => void ctx.dev.mutate(markIncompleteOp(step.id)) }]} />
  );
}

export function StatusLabel(props: { status: keyof typeof STEP_STATUS_LABELS }) {
  return <span className="dev-step-status">{STEP_STATUS_LABELS[props.status].toUpperCase()}</span>;
}

/** Marks the whole development process (Process view, project map, plan steps) as experimental; ExperimentalBadge marks one optional step. */
export function FeatureExperimentalBadge() {
  return <span className="dev-badge-experimental" title={FEATURE_EXPERIMENTAL_HELP}>EXPERIMENTAL</span>;
}

export function ExperimentalBadge() {
  return <span className="dev-badge-experimental" title={EXPERIMENTAL_HELP} aria-label="Experimental, optional step">{EXPERIMENTAL_BADGE}</span>;
}

/** One Focus Queue step row: marker, title and badge, summary, documents, guidelines, note, status. */
export function StepRow(props: { ctx: ProcessContext; step: DevelopmentStep; editable?: boolean }) {
  const { ctx, step } = props;
  const status = stepStatus(ctx.process, step);
  const state = ctx.process.steps[step.id];
  return (
    <div className="dev-step" data-step-id={step.id}>
      <StepMarker ctx={ctx} step={step} disabled={props.editable === false} />
      <div className="dev-step-body">
        <div className="dev-step-title">{step.title}{step.isExperimental ? <ExperimentalBadge /> : null}</div>
        <div className="dev-step-summary">{step.summary}</div>
        <StepDocuments ctx={ctx} step={step} />
        {state?.note !== undefined && state.note !== "" ? <StepNote source={state.source} note={state.note} /> : null}
      </div>
      <StatusLabel status={status} />
    </div>
  );
}

/** The contract line, the module files chip, or the artifact chips, then guideline chips. */
export function StepDocuments(props: { ctx: ProcessContext; step: DevelopmentStep; compact?: boolean }) {
  const { ctx, step } = props;
  const guidelines = ctx.process.planningGuidelines === true ? stepGuidelines(step) : [];
  let documents: ReactNode = null;
  if (step.id === "contract") documents = <div className="dev-caption">{CONTRACT_STEP_TEXT}</div>;
  else if (step.id === "modules" || step.id === "phase0-qa" || step.id === "build") documents = <ModuleFolderChip ctx={ctx} />;
  else {
    const artifacts = stepArtifacts(ctx.data, step);
    if (artifacts.length > 0) documents = <ArtifactChips ctx={ctx} step={step} artifacts={artifacts} compact={props.compact === true} />;
  }
  return (
    <>
      {documents}
      {guidelines.length > 0 ? (
        <div className="dev-chip-row">
          {guidelines.map((name) => (
            <button key={name} type="button" className="dev-chip guideline" title={`Open ${name}: the file's format, generator prompt, self-check, and your review checklist. Experimental.`}
              aria-label={`Open ${name}`} onClick={() => openGuideline(ctx, name)}>
              <IconBook /> {guidelineChipLabel(name, guidelines.length)}
            </button>
          ))}
        </div>
      ) : null}
    </>
  );
}

export function StepNote(props: { source: string | undefined; note: string }) {
  const automatic = props.source === "tasks" || props.source === "steward";
  return <div className="dev-note" title={noteHelp(props.source)}>{automatic ? <IconWand /> : <IconPerson />} <span>{props.note}</span></div>;
}

/** One chip per document, stacked: green once reviewed, accent while awaiting review, dimmed until the file exists. */
export function ArtifactChips(props: { ctx: ProcessContext; step: DevelopmentStep; artifacts: DevelopmentArtifactInfo[]; compact?: boolean }) {
  const { ctx, step } = props;
  return (
    <div className={props.compact === true ? "dev-chip-row" : "dev-chip-stack"}>
      {props.artifacts.map((a) => {
        const state = artifactState(a);
        return (
          <span key={a.artifact} className="dev-chip-pair">
            <button type="button" className={`dev-chip doc ${state}`} disabled={!a.exists} title={artifactHelp(a)} aria-label={artifactLabel(a)}
              data-artifact={a.artifact} onClick={() => { if (a.exists) openProjectDoc(ctx, a.file); }}>
              {state === "checked" ? <IconCheckCircle /> : state === "exists" ? <IconDocFill /> : <IconDoc />} {a.artifact}
            </button>
            <DocumentInfoMenu ctx={ctx} description={artifactDescription(a.artifact, step)} taskKeys={linkedTaskIDs(ctx.process, { step: step.id })}
              guidelines={ARTIFACT_GUIDELINES[a.artifact] !== undefined ? [ARTIFACT_GUIDELINES[a.artifact]!] : []} open={a.exists ? () => openProjectDoc(ctx, a.file) : null} name={a.file} />
          </span>
        );
      })}
    </div>
  );
}

/** Focus Queue's PlanningDocumentInformationMenu: description, Open, Linked tasks, Guideline files. */
export function DocumentInfoMenu(props: { ctx: ProcessContext; description: string; taskKeys: string[]; guidelines: string[]; open: (() => void) | null; name: string }) {
  const { ctx } = props;
  const items = (): MenuItem[] => [
    { kind: "note", label: props.description },
    { kind: "separator" },
    props.open !== null ? { label: "Open document", onSelect: props.open } : { kind: "note", label: "Document not created yet" },
    { kind: "section", label: "Linked tasks" },
    ...(props.taskKeys.length === 0 ? [{ kind: "note" as const, label: "No linked tasks" }]
      : props.taskKeys.map((key) => { const title = ctx.data.tickets.find((t) => t.id === key)?.title; return { label: title !== undefined ? `${key}: ${title}` : key, onSelect: () => ctx.focusTask(key) }; })),
    { kind: "section", label: "Guideline files" },
    ...(props.guidelines.length === 0 ? [{ kind: "note" as const, label: "No bundled guideline for this document" }]
      : props.guidelines.map((name) => ({ label: name, onSelect: () => openGuideline(ctx, name) }))),
  ];
  return <MenuButton className="dev-info" ariaLabel={`Document information: ${props.name}`} title={props.description} label={<IconEllipsis />} items={items} align="start" />;
}

// ----------------------------------------------------------------------- module files

function moduleFileTarget(ctx: ProcessContext, file: { file: string; path: string; location: "repository" | "project" }): { root: FileRoot; path: string } {
  if (file.location === "repository") return { root: { kind: "repository", project_id: ctx.projectId }, path: `${MODULE_REPOSITORY_FOLDER}/${file.file}` };
  const dir = ctx.data.project_dir.endsWith("/") ? ctx.data.project_dir : `${ctx.data.project_dir}/`;
  return { root: projectRoot(ctx), path: file.path.startsWith(dir) ? file.path.slice(dir.length) : `modules/${file.file}` };
}

export function openModuleFile(ctx: ProcessContext, file: { file: string; path: string; location: "repository" | "project" }): void {
  const target = moduleFileTarget(ctx, file);
  ctx.intents.openDocument(target.root, target.path);
}

/** "Module files · 4": toggles the module folder list beside the step. */
export function ModuleFolderChip(props: { ctx: ProcessContext }) {
  const { ctx } = props;
  const [open, setOpen] = useState(false);
  const count = ctx.data.module_files.length;
  return (
    <>
      <div className="dev-chip-row">
        <button type="button" className={`dev-chip ${count === 0 ? "missing" : "exists"}`} aria-expanded={open} title="Browse the module folder: each module's design (I/O) file."
          aria-label={`Module files, ${count} items`} onClick={() => setOpen((v) => !v)}>
          <IconFolder /> {count === 0 ? "Module files" : `Module files · ${count}`}
        </button>
      </div>
      {open ? <ModuleFilesGrid ctx={ctx} /> : null}
    </>
  );
}

/** The module folder, browsed like a task's Context: each module's design file plus shared files. */
export function ModuleFilesGrid(props: { ctx: ProcessContext }) {
  const { ctx } = props;
  const files = ctx.data.module_files;
  if (files.length === 0) return <div className="dev-caption">No module files yet. Module design files live in <code>modules/</code> in the project folder or <code>docs/modules/</code> in the repository.</div>;
  return (
    <div className="dev-module-files" role="list">
      {files.map((f) => (
        <button key={`${f.location}:${f.file}`} type="button" role="listitem" className="dev-module-file" title={f.path} onClick={() => openModuleFile(ctx, f)}>
          <span className="dev-module-file-title">{moduleFileDisplayTitle(f.module_id, f.title).replaceAll("`", "")}</span>
          <span className="dev-mono dev-faint">{f.location === "repository" ? "docs/modules" : "modules"}/{f.file}</span>
          {f.one_line !== "" ? <span className="dev-caption">{f.one_line}</span> : null}
        </button>
      ))}
    </div>
  );
}

// ----------------------------------------------------------------------- steward

export function StewardLine(props: { ctx: ProcessContext }) {
  const { ctx } = props;
  const run = ctx.process.steward;
  const running = ctx.snap.stewardRunning;
  const failed = run?.error !== undefined;
  return (
    <div className={`dev-steward${failed ? " failed" : ""}`}>
      <span className="dev-steward-icon" aria-hidden="true">{running ? <span className="dev-spinner" /> : failed ? "⚠" : <IconWand />}</span>
      <span className="dev-steward-text">{stewardCaption(run, running, ctx.now)}</span>
      <button type="button" className="dev-link" disabled={running || busy(ctx)} title="Link new tasks and project files to steps now with the placement model"
        aria-label="Sync development process from tasks and files" onClick={() => void ctx.dev.sync()}>
        <IconSync /> Sync
      </button>
    </div>
  );
}

// ----------------------------------------------------------------------- contracts

export function ContractsCard(props: { ctx: ProcessContext }) {
  const { ctx } = props;
  const contracts = ctx.snap.contracts;
  const generate = generateLabel(contracts);
  return (
    <div className="dev-subcard dev-contracts">
      <div className="dev-row">
        <IconSignature />
        <span className="dev-subcard-title">Agent contracts</span>
        <span className="spacer" />
        {ctx.snap.generating ? <span className="dev-caption"><span className="dev-spinner" /> Drafting…</span> : (
          <button type="button" className="dev-link" disabled={contracts === null || busy(ctx)} title={generate.help} aria-label={`${generate.label} agent contracts`}
            onClick={() => void ctx.dev.generateContracts()}><IconWand /> {generate.label}</button>
        )}
      </div>
      <div className="dev-chip-row">
        {contracts === null ? <span className="dev-caption">Contract status is not available from the coordinator yet.</span> : contracts.contracts.map((status) => <ContractChipView key={status.role} ctx={ctx} status={status} />)}
        {contracts?.review_file !== undefined ? (
          <button type="button" className="dev-link small" title="Lint results and the generator's notes from the last generation" onClick={() => openProjectDoc(ctx, contracts.review_file!)}>Review notes</button>
        ) : null}
      </div>
      <div className="dev-caption">{CONTRACTS_FOOTNOTE}</div>
    </div>
  );
}

function ContractChipView(props: { ctx: ProcessContext; status: ContractStatus }) {
  const { ctx, status } = props;
  const chip = contractChip(status, ctx.now);
  const path = contractOpenPath(status);
  const items = (): MenuItem[] => [
    ...(chip.openable ? [{ label: "Open", onSelect: () => openProjectDoc(ctx, path) }] : []),
    ...(status.has_draft ? [{ label: "Discard draft", onSelect: () => void ctx.dev.discardDraft(status.role) }] : []),
    ...(status.signoff !== undefined ? [{ label: "Revoke sign-off", danger: true, onSelect: () => void ctx.dev.revokeContract(status.role) }] : []),
  ];
  return (
    <span className="dev-chip-pair">
      <MenuButton className={`dev-chip contract ${chip.tone}`} ariaLabel={`${status.role === "engineering" ? "Engineering" : "Orchestrator"} contract, ${chip.label}${status.has_draft ? ", draft waiting" : ""}`}
        title={chip.help} disabled={!chip.openable && status.signoff === undefined}
        onPrimary={chip.openable ? () => openProjectDoc(ctx, path) : () => {}}
        items={items}
        label={<>
          <span className="dev-mono">{status.file}</span> <span>· {chip.label}</span>
          {status.has_draft && status.state !== "missing" ? <span className="dev-accent"> · draft</span> : null}
          {status.lint.length > 0 ? <span className="dev-warning"> · {status.lint.length} lint</span> : null}
        </>} />
      <DocumentInfoMenu ctx={ctx} description={CONTRACT_DESCRIPTIONS[status.role]} taskKeys={linkedTaskIDs(ctx.process, { step: "contract" })} guidelines={[]}
        open={chip.openable ? () => openProjectDoc(ctx, path) : null} name={status.file} />
    </span>
  );
}

// ----------------------------------------------------------------------- modules

export function moduleStatusOf(ctx: ProcessContext, module: DevelopmentModule): DevelopmentModuleStatus {
  const linked = linkedTaskIDs(ctx.process, { module: module.id });
  return moduleStatus(module, linked.some((key) => ctx.data.tickets.find((t) => t.id === key)?.isOpen === true));
}

export function ModuleStatusMenu(props: { ctx: ProcessContext; module: DevelopmentModule }) {
  const { ctx, module } = props;
  const status = moduleStatusOf(ctx, module);
  const blockedBy = moduleBlockedBy(ctx.process, module.id);
  const items = (): MenuItem[] => [
    { kind: "section", label: "Module status" },
    ...MODULE_STATUSES.map((option) => ({
      label: MODULE_STATUS_TITLES[option], checked: option === status, disabled: option === "criteriaAccepted" && blockedBy !== null,
      onSelect: () => void ctx.dev.mutate({ kind: "set_module_status", module_id: module.id, status: option }),
    })),
    { kind: "separator" },
    { kind: "note", label: blockedBy !== null ? `Accept ${blockedBy.name}'s criteria first; reviews are sequential.` : MODULE_STATUS_HINT },
  ];
  return (
    <MenuButton className={`dev-module-status status-${status}`} ariaLabel={`Status of ${module.name}: ${MODULE_STATUS_TITLES[status]}`} align="end"
      title="Module status. Click to choose a state; an earlier state undoes completion." disabled={busy(ctx)} items={items}
      label={<><span className="dev-dot" /> {MODULE_STATUS_TITLES[status]} <span aria-hidden="true">▾</span></>} />
  );
}

/** The Modules tab content: folder, review order, module rows, Not tracked yet, Add module. */
export function ModulesCard(props: { ctx: ProcessContext }) {
  const { ctx } = props;
  const [showFiles, setShowFiles] = useState(false);
  const [composer, setComposer] = useState<string | null>(null);
  const files = ctx.data.module_files;
  const modules = ctx.process.modules;
  const moduleFiles = files.filter((f) => f.module_id !== undefined);
  const untracked = moduleFiles.filter((f) => f.tracked_as === undefined && moduleForFile({ fileName: f.file, moduleID: f.module_id ?? null }, modules) === null);
  const shared = files.length - moduleFiles.length;
  const sequential = effectiveModuleReviewOrder(ctx.process) === "sequential";
  const add = () => {
    const name = (composer ?? "").trim();
    if (name === "") return;
    void ctx.dev.mutate({ kind: "add_module", name });
    setComposer(null);
  };
  return (
    <div className="dev-modules">
      <button type="button" className="dev-wide-button" aria-expanded={showFiles} title="Browse each module's design file: its I/O contract, success criteria, and debug logs"
        aria-label={`View module files, ${moduleFiles.length} modules, ${shared} shared files`} onClick={() => setShowFiles((v) => !v)}>
        <IconFolder /> View Module Files
        <span className="spacer" />
        <span className="dev-caption">{files.length === 0 ? "empty" : `${moduleFiles.length} ${moduleFiles.length === 1 ? "module" : "modules"}${shared > 0 ? ` · ${shared} shared` : ""}`}</span>
      </button>
      {showFiles ? <ModuleFilesGrid ctx={ctx} /> : null}
      <div className="dev-row">
        <span className="dev-caption">Module review</span>
        <span className="wb-segmented dev-segmented" role="group" aria-label="Module review order" title="Parallel accepts each module's success criteria on its own; sequential requires the modules listed before it first">
          <button type="button" aria-pressed={!sequential} disabled={busy(ctx)} onClick={() => { if (sequential) void ctx.dev.mutate({ kind: "set_module_review_order", order: "parallel" }); }}>Parallel</button>
          <button type="button" aria-pressed={sequential} disabled={busy(ctx)} onClick={() => { if (!sequential) void ctx.dev.mutate({ kind: "set_module_review_order", order: "sequential" }); }}>Sequential</button>
        </span>
      </div>
      {modules.length === 0 && untracked.length === 0 ? <div className="dev-caption">{NO_MODULES_TEXT}</div> : null}
      {modules.map((module) => <ModuleRow key={module.id} ctx={ctx} module={module} />)}
      {untracked.length > 0 ? (
        <div className="dev-untracked">
          <div className="dev-caption strong">Not tracked yet</div>
          {untracked.map((f) => {
            const title = moduleFileDisplayTitle(f.module_id, f.title).replaceAll("`", "");
            return (
              <div key={f.file} className="dev-row">
                <button type="button" className="dev-plain" title={f.path} aria-label={`Open ${title}`} onClick={() => openModuleFile(ctx, f)}>
                  <IconDoc /> <span className="dev-ellipsis">{title}</span>
                </button>
                <span className="spacer" />
                <span className="dev-mono dev-faint dev-ellipsis">{f.file}</span>
                <DocumentInfoMenu ctx={ctx} description={f.one_line === "" ? "The module's responsibilities, design, interfaces, and success criteria." : f.one_line} taskKeys={[]}
                  guidelines={[MODULE_GUIDELINE]} open={() => openModuleFile(ctx, f)} name={f.file} />
                <button type="button" className="dev-small-button" disabled={busy(ctx)} title={`Add ${title} to the success-criteria review`} aria-label={`Track ${title}`}
                  onClick={() => void ctx.dev.mutate({ kind: "track_module_file", file: f.file })}>Track</button>
              </div>
            );
          })}
          <div className="dev-caption">{sequential
            ? "Track modules in dependency order: success criteria are accepted in the order tracked."
            : "Track modules in any order; each module's success criteria can be accepted on its own."}</div>
        </div>
      ) : null}
      {composer !== null ? (
        <div className="dev-row">
          <input className="dev-input" aria-label="Module name" placeholder="Module name" value={composer} autoFocus onChange={(e) => setComposer(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") add(); else if (e.key === "Escape") setComposer(null); }} />
          <button type="button" className="dev-small-button" disabled={composer.trim() === ""} onClick={add}>Add</button>
          <button type="button" className="dev-link" onClick={() => setComposer(null)}>Cancel</button>
        </div>
      ) : (
        <button type="button" className="dev-link" aria-label="Add a module" onClick={() => setComposer("")}>＋ Add module</button>
      )}
    </div>
  );
}

function ModuleRow(props: { ctx: ProcessContext; module: DevelopmentModule }) {
  const { ctx, module } = props;
  return (
    <div className="dev-module-row" data-module-id={module.id}>
      <div className="dev-row">
        <span className="dev-module-title">{moduleTitle(module)}</span>
        <span className="spacer" />
        <ModuleStatusMenu ctx={ctx} module={module} />
      </div>
      <ModuleFileRow ctx={ctx} module={module} />
    </div>
  );
}

/** A module's design file: opens it when written, else names it faintly; the info menu explains it. */
export function ModuleFileRow(props: { ctx: ProcessContext; module: DevelopmentModule }) {
  const { ctx, module } = props;
  const fileName = module.file?.split("/").pop();
  const file = fileName === undefined ? undefined : ctx.data.module_files.find((f) => f.file === fileName || f.tracked_as === module.id);
  if (module.file === undefined || module.file === "") return null;
  return (
    <div className="dev-row">
      <button type="button" className={`dev-plain dev-mono ${file === undefined ? "dev-faint" : "dev-accent"}`} disabled={file === undefined}
        title={file !== undefined ? `Open ${file.path}` : `Not written yet: ${module.file}`} aria-label={file === undefined ? `${module.file}, not written yet` : `Open ${module.file}`}
        onClick={() => { if (file !== undefined) openModuleFile(ctx, file); }}>
        {file !== undefined ? `${file.location === "repository" ? "docs/modules" : "modules"}/${file.file}` : module.file}
      </button>
      <DocumentInfoMenu ctx={ctx} description={MODULE_FILE_DESCRIPTION} taskKeys={linkedTaskIDs(ctx.process, { module: module.id })} guidelines={[MODULE_GUIDELINE]}
        open={file !== undefined ? () => openModuleFile(ctx, file) : null} name={module.file} />
    </div>
  );
}

// ----------------------------------------------------------------------- phase track and next

/** Five segments, each filled by its accepted gating steps; the current one is highlighted; a click moves the phase. */
export function PhaseTrack(props: { ctx: ProcessContext; onMove: (phase: DevelopmentPhase) => void; trailing?: ReactNode }) {
  const { ctx } = props;
  return (
    <div className="dev-track" role="group" aria-label="Development phases">
      {DEVELOPMENT_PHASES.map((phase) => {
        const current = phase === ctx.process.currentPhase;
        const progress = phaseProgress(ctx.process, phase);
        const fill = progress.total === 0 ? 0 : progress.accepted / progress.total;
        return (
          <button key={phase} type="button" className={`dev-seg${current ? " current" : ""}${fill === 1 ? " complete" : ""}`} disabled={busy(ctx)}
            aria-label={`Move to ${PHASE_TITLES[phase]} phase${current ? " (current)" : ""}, ${progress.accepted} of ${progress.total} steps accepted`}
            title={joinDisplayParts([phaseHelp(ctx.process, phase), `${progress.accepted}/${progress.total} accepted`])} onClick={() => { if (!current) props.onMove(phase); }}>
            <span className="dev-seg-fill" style={{ width: `${Math.round(fill * 100)}%` }} />
            <span className="dev-seg-label">{PHASE_TITLES[phase]}</span>
          </button>
        );
      })}
      {props.trailing}
    </div>
  );
}

export function NextCallout(props: { ctx: ProcessContext; next: NextAction | null; onAction: (next: NextAction) => void }) {
  const { next } = props;
  if (next === null) return null;
  const action = next.kind === "review" ? "Open" : next.kind === "accept" ? "Accept" : next.kind === "sign" ? "Open" : next.kind === "advance" ? "Advance" : null;
  return (
    <div className="dev-next" role="note" aria-label="Next for you">
      <div className="dev-next-body">
        <div className="dev-next-label">Next for you</div>
        <div className="dev-next-title">{next.title}</div>
        <div className="dev-caption">{next.detail}</div>
      </div>
      {action !== null ? <button type="button" className="dev-next-go" disabled={busy(props.ctx)} onClick={() => props.onAction(next)}>{action}</button> : null}
    </div>
  );
}

/** Runs a Next for you action: Open the document, Accept the step, Advance (the caller confirms). */
export function runNext(ctx: ProcessContext, next: NextAction, confirmMove: (phase: DevelopmentPhase) => void): void {
  switch (next.kind) {
    case "review": openProjectDoc(ctx, next.artifact.file); return;
    case "accept": void ctx.dev.mutate({ kind: "set_step_status", step: next.step.id, status: "accepted" }); return;
    case "sign": openProjectDoc(ctx, contractOpenPath(next.contract)); return;
    case "advance": confirmMove(next.phase); return;
    case "current": return;
  }
}

export function AheadWarning(props: { ctx: ProcessContext }) {
  const ahead = tasksAhead(props.ctx.process, props.ctx.data.tickets);
  if (ahead === null) return null;
  return <div className="dev-ahead" role="status" title={`Open tasks linked to a later phase: ${ahead.taskIDs.join(", ")}. The phase itself stays your move.`}>⚠ {aheadText(ahead)}</div>;
}

export function PhaseBrief(props: { phase: DevelopmentPhase }) {
  return <div className="dev-brief">{PHASE_BRIEFS[props.phase]}</div>;
}

/** A phase's step rows, in catalog order; only the current phase's markers edit (Focus Queue). */
export function StepRows(props: { ctx: ProcessContext; phase?: DevelopmentPhase }) {
  const phase = props.phase ?? props.ctx.process.currentPhase;
  const editable = phase === props.ctx.process.currentPhase;
  return <div className="dev-steps">{stepsIn(phase).map((step) => <StepRow key={step.id} ctx={props.ctx} step={step} editable={editable} />)}</div>;
}

/**
 * Tabs to browse every phase (the maintainer, canvas feedback fb-1). The current
 * phase carries a dot; other phases are view-only, since status edits apply
 * to the current phase. Moving the phase stays on the track and timeline.
 */
export function PhaseTabs(props: { ctx: ProcessContext; viewed: DevelopmentPhase; onView: (phase: DevelopmentPhase) => void }) {
  const current = props.ctx.process.currentPhase;
  return (
    <div className="dev-phase-tabs" role="tablist" aria-label="View phase">
      {DEVELOPMENT_PHASES.map((phase) => (
        <button key={phase} type="button" role="tab" aria-selected={phase === props.viewed} className={`${phase === props.viewed ? "on" : ""}${phase === current ? " current" : ""}`}
          title={phase === current ? "Current phase" : `View ${PHASE_TITLES[phase]} (view only)`} onClick={() => props.onView(phase)}>{PHASE_TITLES[phase]}</button>
      ))}
    </div>
  );
}

export function ViewOnlyNote(props: { ctx: ProcessContext; viewed: DevelopmentPhase }) {
  if (props.viewed === props.ctx.process.currentPhase) return null;
  return <div className="dev-caption dev-faint">Viewing {PHASE_TITLES[props.viewed]}: status edits apply to the current phase ({PHASE_TITLES[props.ctx.process.currentPhase]}).</div>;
}

export function ErrorLine(props: { ctx: ProcessContext }) {
  const { ctx } = props;
  if (ctx.snap.message === null) return null;
  return (
    <div className="dev-error" role="status">
      <span>{ctx.snap.message}</span>
      <button type="button" className="dev-link" onClick={() => ctx.dev.dismissMessage()}>Dismiss</button>
    </div>
  );
}

// ----------------------------------------------------------------------- task chips

export const TASK_DRAG_TYPE = "application/x-kairos-dev-task";

/** A live task chip: status color, key, title, agent count; a click shows the task in the queue. */
export function TaskChip(props: { ctx: ProcessContext; taskKey: string; draggable?: boolean; tag?: string | null }) {
  const { ctx, taskKey } = props;
  const ticket = ctx.data.tickets.find((t) => t.id === taskKey);
  const live = ctx.tasksByKey.get(taskKey);
  const status = live?.status ?? ticket?.status ?? "backlog";
  const agents = live?.agents?.length ?? 0;
  const title = live?.title ?? ticket?.title ?? taskKey;
  const open = ticket?.isOpen ?? (status === "backlog" || status === "in-progress" || status === "qa");
  const drag = props.draggable === true ? {
    draggable: true,
    onDragStart: (e: DragEvent<HTMLButtonElement>) => { e.dataTransfer.setData(TASK_DRAG_TYPE, taskKey); e.dataTransfer.effectAllowed = "link"; },
  } : {};
  return (
    <button type="button" className={`dev-task-chip${open ? "" : " closed"}`} data-task-key={taskKey} title={joinDisplayParts([`${taskKey}: ${title}`, statusLabel(status), ...(agents > 0 ? [`${agents} agent${agents === 1 ? "" : "s"}`] : [])])}
      onClick={() => ctx.focusTask(taskKey)} {...drag}>
      <span className={`dev-status-dot status-${status}`} aria-hidden="true" />
      <span className="dev-mono dev-task-key">{taskKey}</span>
      <span className="dev-task-title">{title}</span>
      {props.tag != null ? <span className={`dev-task-tag${props.tag === "QA" ? " qa" : ""}`}>{props.tag}</span> : null}
      {agents > 0 ? <span className="dev-task-agents" aria-label={`${agents} agents`}>◉ {agents}</span> : null}
    </button>
  );
}

// ----------------------------------------------------------------------- icons (inline, currentColor)

const svg = (path: ReactNode, size = 12) => <svg className="dev-icon" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{path}</svg>;
export const IconWand = () => svg(<><path d="M3 13l7-7" /><path d="M11 2v2M14 5h-2M12.5 3.5l-1 1M9 2.5l.5 1M13.5 7l-1-.5" /></>);
export const IconPerson = () => svg(<><circle cx="8" cy="5.5" r="2.5" /><path d="M3 14c.6-2.6 2.6-4 5-4s4.4 1.4 5 4" /></>);
export const IconSync = () => svg(<><path d="M13 6a5 5 0 0 0-9-1.5M3 10a5 5 0 0 0 9 1.5" /><path d="M4 2v2.5h2.5M12 14v-2.5H9.5" /></>);
export const IconBook = () => svg(<><path d="M3 2.5h7.5a2 2 0 0 1 2 2V14H5a2 2 0 0 1-2-2z" /><path d="M3 12a2 2 0 0 1 2-2h7.5" /></>);
export const IconFolder = () => svg(<path d="M2 4.5A1.5 1.5 0 0 1 3.5 3H6l1.5 1.5h5A1.5 1.5 0 0 1 14 6v5.5A1.5 1.5 0 0 1 12.5 13h-9A1.5 1.5 0 0 1 2 11.5z" />);
export const IconDoc = () => svg(<><path d="M4 1.5h5l3 3V14a.5.5 0 0 1-.5.5h-7.5a.5.5 0 0 1-.5-.5v-12a.5.5 0 0 1 .5-.5z" /><path d="M9 1.5v3h3" /></>);
export const IconDocFill = () => <svg className="dev-icon" width={12} height={12} viewBox="0 0 16 16" aria-hidden="true"><path d="M4 1.5h5l3 3V14a.5.5 0 0 1-.5.5h-7.5a.5.5 0 0 1-.5-.5v-12a.5.5 0 0 1 .5-.5z" fill="currentColor" /></svg>;
export const IconCheckCircle = () => <svg className="dev-icon" width={12} height={12} viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.5" fill="currentColor" /><path d="M5 8.2l2 2 4-4.2" stroke="var(--fq-surface)" strokeWidth="1.6" fill="none" strokeLinecap="round" strokeLinejoin="round" /></svg>;
export const IconSignature = () => svg(<><path d="M2 12c2-1 3-5 4.5-5S6 12 8 12s1.5-3 3-3 1 2 3 2" /><path d="M2 14.5h12" /></>);
export const IconExpand = () => svg(<><path d="M9.5 2.5h4v4M6.5 13.5h-4v-4" /><path d="M13.5 2.5l-4.5 4.5M2.5 13.5l4.5-4.5" /></>);
export const IconMap = () => svg(<><circle cx="3.5" cy="4" r="1.5" /><circle cx="12.5" cy="4" r="1.5" /><circle cx="8" cy="12" r="1.5" /><path d="M5 4h6M4.3 5.3l2.9 5.4M11.7 5.3l-2.9 5.4" strokeDasharray="1.5 1.5" /></>);
export const IconEllipsis = () => <svg className="dev-icon" width={12} height={12} viewBox="0 0 16 16" aria-hidden="true"><circle cx="3.5" cy="8" r="1.3" fill="currentColor" /><circle cx="8" cy="8" r="1.3" fill="currentColor" /><circle cx="12.5" cy="8" r="1.3" fill="currentColor" /></svg>;
