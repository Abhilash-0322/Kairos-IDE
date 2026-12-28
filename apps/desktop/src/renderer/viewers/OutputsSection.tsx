// KAI-156 lane D: the task's outputs/ folder at the top of the Evidence tab (the task view in
// Review). Mobile counterpart: mobile/OutputsView.tsx (the Plans screen's Outputs segment). Agents write deliverables there (the ECC PR bot's REPORT.md); the list shows every file,
// subfolders included, newest first with size and modified time, and stays current by polling
// file.outputs.list while the tab is visible (OutputsPoller, viewers/outputs.ts). Markdown opens
// rendered in the document panel; document and media types open in their default app; anything
// else, and each row's folder button, reveals the file in Finder (file.outputs.open, run by kairosd
// on this Mac and confined to outputs/).
import { useEffect, useMemo, useRef, useState } from "react";
import { useBridge, type KairosBridge } from "../bridge.js";
import { errorCode, errorDetails, errorMessage, listOutputs, openOutput, type OutputEntry, type OutputsAction, type OutputsListing } from "../api/files.js";
import { uuidv7 } from "../uuid.js";
import { useWorkbenchIntents, type FileRoot, type WorkbenchIntents } from "../workbench/intents.js";
import { formatBytes } from "./evidence.js";
import { OUTPUTS_DIR, OutputsPoller, formatModified, fullModified, outputClick, outputFolder, outputRows } from "./outputs.js";
import { isMissingService } from "./service-note.js";

function Icon(props: { d: string }) {
  return (
    <svg className="viewer-ev-icon" width={14} height={14} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.4} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={props.d} />
    </svg>
  );
}
const DOC_PATH = "M4 1.5h5.5L12.5 4.5v10h-8.5zM9.5 1.5v3h3M6 8h4.5M6 10.5h4.5";
const FOLDER_PATH = "M1.5 4.5v8.5h13V5.5H8L6.5 3.5h-5z";
const OPEN_PATH = "M9 2.5h4.5V7M13.5 2.5L7.5 8.5M12 9.5v4H2.5V4h4";

const CLICK_HINT = { document: "Open rendered in Kairos", open: "Open in its default app", reveal: "Reveal in Finder" } as const;

/** KAI-354: the empty list's headline. It names the task (its key), so switching Review to a task with no files is unmistakable. */
export function emptyOutputsMessage(exists: boolean, taskLabel?: string): string {
  const label = taskLabel !== undefined && taskLabel !== "" ? taskLabel : null;
  if (exists) return `No outputs in ${label ?? "this task's"} ${OUTPUTS_DIR}/ folder.`;
  return label === null ? "No outputs yet." : `No outputs for ${label} yet.`;
}

/** Pure list, also used by tests and the static preview. `now` fixes the time labels. */
export function OutputsList(props: {
  listing: OutputsListing | null;
  now?: number;
  /** KAI-354: the task's key, for the empty message. */
  taskLabel?: string;
  onOpen: (entry: OutputEntry) => void;
  onReveal: (path: string) => void;
}) {
  const listing = props.listing;
  const rows = useMemo(() => outputRows(listing?.entries ?? []), [listing]);
  return (
    <section className="viewer-out" aria-label="Outputs" data-section="outputs">
      <h3 className="viewer-ev-heading viewer-out-heading">
        Outputs <span className="viewer-ev-count">{rows.length}{listing?.truncated ? "+" : ""}</span>
        <span className="viewer-out-dir muted">{OUTPUTS_DIR}/</span>
        <span className="spacer" />
        {listing?.exists ? (
          <button type="button" className="viewer-out-folder" onClick={() => props.onReveal("")} title="Show the outputs folder in Finder">Show in Finder</button>
        ) : null}
      </h3>
      {listing === null ? <div className="viewer-out-empty muted">Loading outputs…</div> : rows.length === 0 ? (
        <div className="viewer-out-empty muted">
          <strong>{emptyOutputsMessage(listing.exists, props.taskLabel)}</strong> Files an agent writes to the task's {OUTPUTS_DIR}/ folder show here, newest first.
        </div>
      ) : (
        <ul className="viewer-ev-rows viewer-out-rows">
          {rows.map((entry) => {
            const click = outputClick(entry.path);
            return (
              <li key={entry.path} className="viewer-out-item" data-click={click}>
                <button type="button" className="viewer-ev-row viewer-out-row" onClick={() => props.onOpen(entry)} title={`${OUTPUTS_DIR}/${entry.path}\n${CLICK_HINT[click]} · modified ${fullModified(entry.mtime_ms)}`}>
                  <Icon d={click === "reveal" ? FOLDER_PATH : click === "open" ? OPEN_PATH : DOC_PATH} />
                  <span className="viewer-ev-name"><span className="viewer-out-sub muted">{outputFolder(entry.path)}</span>{entry.name}</span>
                  <span className="viewer-ev-meta muted viewer-out-size">{formatBytes(entry.size)}</span>
                  <span className="viewer-ev-meta muted viewer-out-time">{formatModified(entry.mtime_ms, props.now)}</span>
                </button>
                <button type="button" className="viewer-out-reveal" onClick={() => props.onReveal(entry.path)} title="Reveal in Finder" aria-label={`Reveal ${entry.name} in Finder`}>
                  <Icon d={FOLDER_PATH} />
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {listing?.truncated ? <div className="viewer-doc-notice">The folder has more files than the list shows; Show in Finder lists them all.</div> : null}
    </section>
  );
}

export type OpenOutputDeps = {
  bridge: Pick<KairosBridge, "ksp">;
  taskId: string;
  intents: Pick<WorkbenchIntents, "openDocument">;
  notify: (message: string | null) => void;
};

/** Runs a reveal or open on the Mac; an open kairosd will not do (not_openable) falls back to reveal. */
export async function runOutputAction(deps: OpenOutputDeps, path: string, action: OutputsAction): Promise<void> {
  deps.notify(null);
  try {
    await openOutput(deps.bridge as KairosBridge, uuidv7(), deps.taskId, path, action);
  } catch (error) {
    if (action === "open" && errorCode(error) === "E_INVALID_ARGUMENT" && errorDetails(error)["reason"] === "not_openable") {
      return runOutputAction(deps, path, "reveal");
    }
    const what = path === "" ? `the ${OUTPUTS_DIR} folder` : path;
    deps.notify(isMissingService(error) ? "Reveal and open need the updated Kairos service." : `Could not ${action} ${what}: ${errorMessage(error)}`);
  }
}

/** Where a row click goes: Markdown to the document panel (rendered), the rest through runOutputAction. */
export function openOutputEntry(entry: OutputEntry, deps: OpenOutputDeps): Promise<void> {
  const click = outputClick(entry.path);
  if (click === "document") {
    const root: FileRoot = { kind: "task", task_id: deps.taskId };
    deps.intents.openDocument(root, `${OUTPUTS_DIR}/${entry.path}`);
    return Promise.resolve();
  }
  return runOutputAction(deps, entry.path, click);
}

/** Keyed by the task it was listed for, so switching tasks shows "Loading" without resetting state in an effect. */
type State = { taskId: string | null; listing: OutputsListing | null; error: unknown };

/** `refresh` changes when the Evidence tab's Refresh button is pressed: list now. */
export function OutputsSection(props: { taskId: string; visible: boolean; refresh?: number; taskLabel?: string }) {
  const bridge = useBridge();
  const intents = useWorkbenchIntents();
  const [stored, setState] = useState<State>({ taskId: null, listing: null, error: null });
  const state: State = stored.taskId === props.taskId ? stored : { taskId: props.taskId, listing: null, error: null };
  const [notice, setNotice] = useState<string | null>(null);
  const poller = useRef<OutputsPoller | null>(null);

  useEffect(() => {
    const taskId = props.taskId;
    const p = new OutputsPoller({
      list: () => listOutputs(bridge, taskId),
      onListing: (listing) => setState({ taskId, listing, error: null }),
      onError: (error) => setState((s) => ({ taskId, listing: s.taskId === taskId ? s.listing : null, error })),
    });
    poller.current = p;
    return () => { p.dispose(); poller.current = null; };
  }, [bridge, props.taskId]);

  useEffect(() => { poller.current?.setVisible(props.visible); }, [props.visible, bridge, props.taskId]);
  const firstRefresh = useRef(props.refresh);
  useEffect(() => {
    if (props.refresh !== firstRefresh.current) poller.current?.refresh();
  }, [props.refresh]);

  const deps: OpenOutputDeps = { bridge, taskId: props.taskId, intents, notify: setNotice };
  if (state.listing === null && state.error !== null) {
    return (
      <section className="viewer-out" aria-label="Outputs" data-section="outputs">
        <h3 className="viewer-ev-heading">Outputs</h3>
        <div className="viewer-out-empty muted">
          {isMissingService(state.error) ? "The outputs list needs the updated Kairos service." : `Could not list the outputs folder: ${errorMessage(state.error)}`}
          {" "}<button type="button" className="viewer-ev-more" onClick={() => poller.current?.refresh()}>Retry</button>
        </div>
      </section>
    );
  }
  return (
    <>
      <OutputsList listing={state.listing} {...(props.taskLabel !== undefined ? { taskLabel: props.taskLabel } : {})} onOpen={(entry) => void openOutputEntry(entry, deps)} onReveal={(path) => void runOutputAction(deps, path, "reveal")} />
      {state.listing !== null && state.error !== null ? <div className="viewer-doc-notice muted">Could not refresh the outputs list: {errorMessage(state.error)}</div> : null}
      {notice !== null ? <div className="viewer-doc-notice viewer-ev-notice" role="status">{notice}</div> : null}
    </>
  );
}
