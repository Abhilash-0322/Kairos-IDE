// KAI-110 lane 4: the development process in the document viewer and editor,
// ported from Focus Queue's SideDocumentPane. A project document that is a step
// artifact of an enabled process shows "Mark reviewed" / "Reviewed" with the
// step title; a contract file (or its draft) shows "Live" or "Sign off" (signs
// exactly the displayed text); the editor's Save becomes "Save & sign off".
// Outside a workbench (tests, the phone) the bar renders nothing.
import { useContext, useMemo } from "react";
import { BridgeContext } from "../bridge.js";
import { WorkbenchServicesContext } from "../workbench/services.js";
import { developmentFor, useDevelopment, type DevelopmentModel, type DevelopmentSnapshot } from "./model.js";
import { artifactReviewFor, contractForPath, CONTRACT_TITLES, reviewHelp, signOffHelp, signOffLabel } from "./view.js";
import type { ListModel } from "../load.js";
import type { KairosBridge } from "../bridge.js";

function useDev(): DevelopmentModel | null {
  const services = useContext(WorkbenchServicesContext);
  const bridge = useContext(BridgeContext) as KairosBridge | null;
  return useMemo(() => (services === null || bridge === null ? null : developmentFor(bridge, services.model as ListModel)), [services, bridge]);
}

const NONE: DevelopmentSnapshot | null = null;
function useSnap(dev: DevelopmentModel | null): DevelopmentSnapshot | null {
  // Hooks run unconditionally; a missing model reads as no process.
  const fallback = useMemo(() => ({ subscribe: () => () => {}, current: NONE }), []);
  const snap = useDevelopment((dev ?? fallback) as DevelopmentModel);
  return dev === null ? null : snap;
}

export function DevelopmentReviewBar(props: { projectId: string; path: string; text: string | null }) {
  const dev = useDev();
  const snap = useSnap(dev);
  return <ReviewBarView dev={dev} snap={snap} projectId={props.projectId} path={props.path} text={props.text} />;
}

/** The pure bar, for tests: reads the snapshot, writes through the model. */
export function ReviewBarView(props: { dev: DevelopmentModel | null; snap: DevelopmentSnapshot | null; projectId: string; path: string; text: string | null }) {
  const { dev, snap } = props;
  if (dev === null || snap === null || snap.projectId !== props.projectId || snap.data?.process?.enabled !== true) return null;
  const busy = snap.busy !== null;
  const contract = contractForPath(snap.contracts, props.path);
  if (contract !== null) {
    const { status, isDraft } = contract;
    if (!isDraft && status.state === "live") {
      return <span className="dev-live" title={`Signed off. ${CONTRACT_TITLES[status.role]} agents get its Essentials on their next launch or chat turn.`}
        aria-label={`${CONTRACT_TITLES[status.role]} contract is signed off and live`}>✓ Live</span>;
    }
    return (
      <button type="button" className="dev-signoff" disabled={busy || props.text === null} title={signOffHelp(isDraft, status)} aria-label={`Sign off ${props.path}`}
        onClick={() => { if (props.text !== null) void dev.signContract(status.role, props.text, isDraft); }}>
        ✍ {signOffLabel(isDraft, status)}
      </button>
    );
  }
  const review = artifactReviewFor(snap.data, props.path);
  if (review === null) return null;
  return (
    <button type="button" className={`dev-review${review.checked ? " checked" : ""}`} disabled={busy} title={reviewHelp(review.step.title)}
      aria-label={review.checked ? `Reviewed: ${props.path}` : `Mark ${props.path} reviewed`} aria-pressed={review.checked}
      onClick={() => void dev.mutate({ kind: "set_artifact_checked", step: review.step.id, artifact: review.artifact, checked: !review.checked })}>
      {review.checked ? "✓ Reviewed" : "○ Mark reviewed"}
    </button>
  );
}

/** For the editor: when the file is a contract, Save becomes "Save & sign off" and signs the saved text. */
export function useContractSigner(root: { kind: string; project_id?: string }, path: string): { label: string; help: string; sign: (text: string) => Promise<boolean> } | null {
  const dev = useDev();
  const snap = useSnap(dev);
  if (dev === null || snap === null || root.kind !== "project" || snap.projectId !== root.project_id || snap.data?.process?.enabled !== true) return null;
  const contract = contractForPath(snap.contracts, path);
  if (contract === null) return null;
  return {
    label: "Save & sign off",
    help: contract.isDraft ? "Save this draft, replace the live contract with it, and sign it off" : "Save and sign off: the next launch or chat turn gets this version",
    sign: (text) => dev.signContract(contract.status.role, text, contract.isDraft),
  };
}
