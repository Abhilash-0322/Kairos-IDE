// KAI-110 lane 4: the development process on task cards, ported from Focus
// Queue's QueueView: the phase chip (here "Phase 0 · Scaffolding & environment")
// whose menu links the task to a step or marks it outside the process, the
// "Waits on" line, and the card menu's "Link to step…" and "Dependencies…"
// sheets. Shown only while the selected project's process is enabled.
import { useState, type ReactNode } from "react";
import {
  DEVELOPMENT_PHASES, OUTSIDE_PROCESS_TITLE, PHASE_TITLES, UNPHASED_TITLE, phaseGroup, stepById, stepsIn,
  type DevelopmentPhase, type DevelopmentProcess,
} from "@kairos/domain/development";
import type { QueueTask } from "../api/tasks.js";
import { MenuButton, type MenuItem } from "../queue/Menu.js";
import type { DevelopmentModel } from "./model.js";
import { dependencyMessage, linkOp, openPrerequisites, phaseTone, stepChipLabel } from "./view.js";

export type CardDevelopment = {
  process: DevelopmentProcess;
  dev: DevelopmentModel;
  /** The project's open tasks in the shown queue order (prerequisite candidates and the Waits on order). */
  openTasks: readonly QueueTask[];
};

const keyOf = (task: QueueTask): string | null => (typeof task.key === "string" && task.key !== "" ? task.key.toUpperCase() : null);

/** Focus Queue's phase menu: each phase's steps, then "Outside the process". */
export function linkMenuItems(process: DevelopmentProcess, taskKey: string, link: (step: string | null) => void): MenuItem[] {
  const current = process.links[taskKey.toUpperCase()];
  const items: MenuItem[] = [];
  for (const phase of DEVELOPMENT_PHASES) {
    items.push({ kind: "section", label: PHASE_TITLES[phase] });
    for (const step of stepsIn(phase)) items.push({ label: step.title, checked: current?.step === step.id, onSelect: () => link(step.id) });
  }
  items.push({ kind: "separator" }, { label: OUTSIDE_PROCESS_TITLE, checked: current !== undefined && current.step === null, onSelect: () => link(null) });
  return items;
}

/** The step chip on a card: the linked step, "No phase yet", or "Outside the process"; its menu links the task. */
export function StepChip(props: { task: QueueTask; development: CardDevelopment; disabled?: boolean }) {
  const { process, dev } = props.development;
  const key = keyOf(props.task);
  if (key === null) return null;
  const group = phaseGroup(key, process);
  const label = stepChipLabel(process, key) ?? UNPHASED_TITLE;
  const tone = phaseTone(process, group.kind === "phase" ? group.phase : null);
  const link = process.links[key];
  return (
    <MenuButton className={`fq-badge dev-step-chip tone-${tone}${group.kind === "phase" ? "" : " quiet"}`} ariaLabel={`Development step: ${label}`} disabled={props.disabled === true}
      title={link?.step != null ? `Step: ${stepById(link.step, link.phase)?.title ?? link.step}. Click to change the phase and step.` : "Click to set the development phase and step"}
      label={label} items={() => linkMenuItems(process, key, (step) => void dev.mutate(linkOp(key, step), "Linking…"))} />
  );
}

/** "↳ Waits on KAI-3 → KAI-5": the open tasks this one waits on, in queue order. */
export function WaitsOnLine(props: { task: QueueTask; development: CardDevelopment }) {
  const prerequisites = openPrerequisites(props.development.process, keyOf(props.task), props.development.openTasks, keyOf);
  if (prerequisites.length === 0) return null;
  return (
    <div className="dev-waits" aria-label={`Waits on ${prerequisites.map(keyOf).join(", ")}`}>
      <span aria-hidden="true">↳</span> <strong>Waits on</strong>
      {prerequisites.map((t, i) => <span key={t.task_id}>{i > 0 ? <span aria-hidden="true"> → </span> : " "}<span className="dev-mono" title={t.title}>{keyOf(t)}</span></span>)}
    </div>
  );
}

function SheetFrame(props: { title: string; onClose: () => void; children: ReactNode }) {
  return (
    <div className="fq-sheet-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) props.onClose(); }}>
      <div className="fq-sheet dev-sheet" role="dialog" aria-modal="true" aria-label={props.title} onKeyDown={(e) => { if (e.key === "Escape") props.onClose(); }}>
        <h2>{props.title}</h2>
        {props.children}
      </div>
    </div>
  );
}

/** "Link to step…": pick the phase and step this task serves, or mark it outside the process. */
export function LinkStepSheet(props: { task: QueueTask; development: CardDevelopment; onClose: () => void }) {
  const { process, dev } = props.development;
  const key = keyOf(props.task)!;
  const current = process.links[key];
  const [phase, setPhase] = useState<DevelopmentPhase>(current?.phase ?? process.currentPhase);
  const [message, setMessage] = useState<string | null>(null);
  const choose = async (step: string | null) => {
    const ok = await dev.mutate(linkOp(key, step), "Linking…");
    if (ok) props.onClose(); else setMessage(dev.current.message);
  };
  return (
    <SheetFrame title={`Link ${key} to a step`} onClose={props.onClose}>
      <p className="muted">{props.task.title}</p>
      <div className="dev-phase-tabs" role="tablist" aria-label="Phase">
        {DEVELOPMENT_PHASES.map((p) => <button key={p} type="button" role="tab" aria-selected={p === phase} className={`${p === phase ? "on" : ""}${p === process.currentPhase ? " current" : ""}`} onClick={() => setPhase(p)}>{PHASE_TITLES[p]}</button>)}
      </div>
      <div className="dev-sheet-list" role="listbox" aria-label={`${PHASE_TITLES[phase]} steps`}>
        {stepsIn(phase).map((step) => (
          <button key={step.id} type="button" role="option" aria-selected={current?.step === step.id} className={`dev-sheet-option${current?.step === step.id ? " on" : ""}`} onClick={() => void choose(step.id)}>
            <strong>{step.title}</strong><span className="dev-caption">{step.summary}</span>
          </button>
        ))}
      </div>
      {message !== null ? <div className="fq-card-message" role="alert">{message}</div> : null}
      <div className="fq-row-end">
        {current !== undefined ? <button type="button" onClick={() => void dev.mutate({ kind: "unlink", task_key: key }, "Unlinking…").then((ok) => { if (ok) props.onClose(); })}>Unlink</button> : null}
        <button type="button" aria-pressed={current !== undefined && current.step === null} onClick={() => void choose(null)}>{OUTSIDE_PROCESS_TITLE}</button>
        <span className="spacer" />
        <button type="button" onClick={props.onClose}>Done</button>
      </div>
    </SheetFrame>
  );
}

/** "Dependencies…": the other open tasks of the project, checked when this one waits on them. */
export function DependenciesSheet(props: { task: QueueTask; development: CardDevelopment; onClose: () => void }) {
  const { process, dev, openTasks } = props.development;
  const key = keyOf(props.task)!;
  const candidates = openTasks.filter((t) => t.task_id !== props.task.task_id && keyOf(t) !== null);
  const prerequisites = process.dependencies[key] ?? [];
  const [message, setMessage] = useState<string | null>(null);
  const toggle = async (other: string, enabled: boolean) => {
    const next = enabled ? [...prerequisites, other] : prerequisites.filter((p) => p !== other);
    const ok = await dev.mutate({ kind: "set_dependencies", task_key: key, prerequisites: next }, "Saving…");
    setMessage(ok ? dependencyMessage(key, other, enabled) : dev.current.message);
  };
  return (
    <SheetFrame title={`${key} depends on`} onClose={props.onClose}>
      <p className="muted">{props.task.title}</p>
      <div className="dev-sheet-list">
        {candidates.length === 0 ? <p className="muted">No other open tasks</p> : candidates.map((t) => {
          const other = keyOf(t)!;
          const on = prerequisites.includes(other);
          return (
            <label key={t.task_id} className="dev-sheet-check">
              <input type="checkbox" checked={on} onChange={(e) => void toggle(other, e.target.checked)} />
              <span className="dev-mono">{other}</span> <span>· {t.title}</span>
            </label>
          );
        })}
      </div>
      {message !== null ? <div className="fq-card-message" role="status">{message}</div> : null}
      <div className="fq-row-end"><button type="button" className="primary" onClick={props.onClose}>Done</button></div>
    </SheetFrame>
  );
}

/** The queue's phase heading between groups in Phase order (Focus Queue PhaseHeading). */
export function PhaseHeading(props: { title: string; count: number }) {
  return <div className="dev-phase-heading" role="heading" aria-level={3}><span>{props.title.toUpperCase()}</span><span className="dev-phase-rule" /><span>{props.count}</span></div>;
}
