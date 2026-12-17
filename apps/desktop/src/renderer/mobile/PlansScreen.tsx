// Draft mobile screen for M18 (plan, evidence, and library viewers). Plans
// render through the desktop's Markdown renderer (viewers/MarkdownView, the
// same one the document panel uses; KAI-111), with a source toggle. The
// evidence list and plan data are still demo data until the phone reads them
// through the gateway; flip parity.ts then. Rules kept from M18: evidence
// leads with data.md; hash mismatches render flagged. KAI-122 lane G: evidence groups into
// the desktop Evidence tab's sections (viewers/evidence.ts).
// KAI-115: a Library segment shows the task's view of its project's M7 library through the
// desktop's LibraryList (viewers/LibraryPanel.tsx): its module's design doc and resources, the
// project-wide ones, and what it committed. It reads library.list live, the one library row the
// phone may call (M12 observe, scoped to the task's project); the demo bridge and a phone with no
// task show the draft listing. The phone lists and flags; previews, opening design docs, the
// whole-project view, and export stay on the desktop.
// KAI-156 lane D: an Outputs segment lists the task's outputs/ folder live (OutputsView.tsx) and
// renders its Markdown read-only; the desktop counterpart leads the Evidence tab (viewers/OutputsSection.tsx).
import { useEffect, useState } from "react";
import type { KairosBridge } from "../bridge.js";
import { listLibrary, type LibraryListing } from "../api/library.js";
import { LibraryList } from "../viewers/LibraryPanel.js";
import { MarkdownView } from "../viewers/MarkdownView.js";
import { SECTION_LABELS, SECTION_ORDER, classifyEvidence, type SectionId } from "../viewers/evidence.js";
import type { EvidenceItem, PlanDoc } from "./draft-sources.js";
import { OutputsView } from "./OutputsView.js";
import { DraftBanner, Empty, Segmented, formatBytes } from "./common.js";

function PlanView(props: { plan: PlanDoc }) {
  const [source, setSource] = useState(false);
  return (
    <article className="m-card">
      <div className="m-card-head">
        <span className="m-task-title">{props.plan.title}</span>
        <button className="m-small" onClick={() => setSource((v) => !v)}>{source ? "Rendered" : "Source"}</button>
      </div>
      <div className="muted m-path">{props.plan.path}</div>
      {source ? <pre className="m-code">{props.plan.markdown}</pre> : <div className="m-md"><MarkdownView source={props.plan.markdown} documentPath={props.plan.path} /></div>}
    </article>
  );
}

/** The desktop Evidence tab's section of one draft item (KAI-122 lane G: viewers/evidence.ts). */
export function mobileEvidenceSection(item: EvidenceItem): SectionId {
  if (item.kind === "data") return "task";
  if (item.kind === "link") return "links";
  const rel = item.path.startsWith("evidence/") ? item.path.slice("evidence/".length) : item.path;
  return classifyEvidence(rel);
}

function EvidenceList(props: { items: EvidenceItem[] }) {
  // data.md first, then the recorded order (M18), in the desktop tab's sections.
  const items = [...props.items.filter((e) => e.kind === "data"), ...props.items.filter((e) => e.kind !== "data")];
  if (items.length === 0) return <Empty>No evidence recorded yet.</Empty>;
  const sections = SECTION_ORDER.map((id) => ({ id, items: items.filter((e) => mobileEvidenceSection(e) === id) })).filter((s) => s.items.length > 0);
  return (
    <>
      {sections.map((section) => (
        <section key={section.id} className="m-ev-section" data-section={section.id}>
          <h3 className="m-ev-heading">{SECTION_LABELS[section.id]}</h3>
          <ul className="m-list">
            {section.items.map((e) => (
              <li key={e.path} className={e.hashMismatch === true ? "flagged" : ""}>
                <div className="m-list-row">
                  <span className={`m-list-icon ${e.kind}`} aria-hidden="true" />
                  <span className="m-list-main">
                    <span>{e.label}</span>
                    <span className="muted m-path">{e.path}</span>
                    {e.hashMismatch === true ? <span className="m-pill bad">Hash mismatch</span> : null}
                  </span>
                  <span className="muted">{formatBytes(e.sizeBytes)}{e.sha256 !== undefined ? ` · ${e.sha256}` : ""}</span>
                </div>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </>
  );
}

type LibraryState = { phase: "loading" } | { phase: "error"; message: string } | { phase: "ready"; listing: LibraryListing };

/** The live library view of one task (library.list with verify, so mismatches flag): its module's design doc and resources, the project-wide ones, and its own; keyed by task, so a new task remounts it. */
function LiveLibrary(props: { bridge: KairosBridge; taskId: string }) {
  const [state, setState] = useState<LibraryState>({ phase: "loading" });
  useEffect(() => {
    let current = true;
    void listLibrary(props.bridge, { taskId: props.taskId }, { verify: true }).then(
      (listing) => current && setState({ phase: "ready", listing }),
      (error: unknown) => current && setState({ phase: "error", message: (error as Error)?.message ?? String(error) }),
    );
    return () => { current = false; };
  }, [props.bridge, props.taskId]);
  if (state.phase === "loading") return <Empty>Loading library…</Empty>;
  if (state.phase === "error") return <Empty>Could not read the library: {state.message}</Empty>;
  return <LibraryList listing={state.listing} selected={null} onSelect={() => {}} />;
}

type PlansView = "plan" | "evidence" | "library" | "outputs";

export function PlansScreen(props: {
  plans: PlanDoc[];
  evidence: EvidenceItem[];
  library?: LibraryListing;
  live?: { bridge: KairosBridge; taskId: string } | null;
  /** KAI-156 lane D: the task whose outputs/ the Outputs segment lists (the demo bridge answers with demo files). */
  outputs?: { bridge: KairosBridge; taskId: string } | null;
  initialView?: PlansView;
}) {
  const [view, setView] = useState<PlansView>(props.initialView ?? "plan");
  const library = props.live
    ? <LiveLibrary key={props.live.taskId} bridge={props.live.bridge} taskId={props.live.taskId} />
    : props.library ? <LibraryList listing={props.library} selected={null} onSelect={() => {}} /> : <Empty>No library yet.</Empty>;
  return (
    <div className="m-screen">
      {view === "outputs" ? null : <DraftBanner tab="plans" />}
      <Segmented label="Plan, evidence, library, or outputs" value={view} onChange={setView} options={[{ value: "plan", label: "Plan" }, { value: "evidence", label: "Evidence" }, { value: "library", label: "Library" }, { value: "outputs", label: "Outputs" }]} />
      {view === "plan"
        ? (props.plans.length === 0 ? <Empty>No plan yet.</Empty> : props.plans.map((p) => <PlanView key={p.path} plan={p} />))
        : view === "evidence" ? <EvidenceList items={props.evidence} />
        : view === "library" ? library
        : props.outputs ? <OutputsView key={props.outputs.taskId} bridge={props.outputs.bridge} taskId={props.outputs.taskId} /> : <Empty>No task to show outputs for.</Empty>}
    </div>
  );
}
