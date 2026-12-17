// KAI-110 lane 4: the parts the full-screen Process view (ProcessView.tsx)
// reuses — the heading, Focus Queue's off state with Enable and Import from
// Focus Queue, and the phase-move confirm. The queue rail's Process tab moved
// to a toolbar button beside the mode switcher (the maintainer, 2026-12-02), which
// opens the full view; this file no longer renders a tab of its own.
// Mobile counterpart: none. The phone's Process tab was removed (KAI-186, the maintainer 2026-12-10).
import { joinDisplayParts } from "@kairos/domain/format-status";
import { PHASE_TITLES, type DevelopmentPhase } from "@kairos/domain/development";
import { MenuButton } from "../queue/Menu.js";
import { FeatureExperimentalBadge, type ProcessContext } from "./parts.js";
import { OFF_TEXT } from "./view.js";
import type { DevelopmentModel, DevelopmentSnapshot } from "./model.js";

export function ProcessHeading(props: { detail: string }) {
  return <div className="dev-heading"><span>Development process <FeatureExperimentalBadge /></span><span>{props.detail}</span></div>;
}

/** Focus Queue's off state, Enable, and (lane 5) Import from Focus Queue. */
export function ProcessOff(props: { dev: DevelopmentModel; snap: DevelopmentSnapshot; projectName: string }) {
  const { dev, snap } = props;
  return (
    <>
      <p className="dev-caption">{OFF_TEXT}</p>
      <div className="dev-row">
        <button type="button" className="primary dev-enable" disabled={snap.busy !== null} aria-label={`Enable development process for ${props.projectName}`}
          onClick={() => void dev.mutate({ kind: "set_enabled", enabled: true }, "Enabling…")}>Enable development process</button>
        {snap.fqProjects.length > 0 ? (
          <MenuButton className="dev-link" ariaLabel="Import from Focus Queue" title="Stage a Focus Queue project's development process here" label="Import from Focus Queue…"
            items={() => snap.fqProjects.map((p) => ({ label: joinDisplayParts([p.name, PHASE_TITLES[p.phase] ?? p.phase]), hint: `${p.links} links`, onSelect: () => void dev.importFromFocusQueue(p.fq_project_id) }))} />
        ) : null}
      </div>
      {snap.message !== null ? <div className="dev-error" role="status"><span>{snap.message}</span><button type="button" className="dev-link" onClick={() => dev.dismissMessage()}>Dismiss</button></div> : null}
    </>
  );
}

/** "Move Kairos to Modules?" inline, so a stray click on the track never moves the phase. */
export function MoveConfirm(props: { ctx: ProcessContext; phase: DevelopmentPhase | null; onDone: () => void }) {
  const { ctx, phase } = props;
  if (phase === null) return null;
  return (
    <div className="dev-confirm" role="alertdialog" aria-label="Move phase">
      <span>Move {ctx.projectName === "" ? "the project" : ctx.projectName} to {PHASE_TITLES[phase]}? Agents' briefs follow the new phase.</span>
      <span className="spacer" />
      <button type="button" onClick={props.onDone}>Cancel</button>
      <button type="button" className="primary" onClick={() => { props.onDone(); void ctx.dev.mutate({ kind: "set_phase", phase }, "Moving…"); }}>Move</button>
    </div>
  );
}
