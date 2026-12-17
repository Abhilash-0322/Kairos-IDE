// KAI-241 (the maintainer, 2026-12-16): Review's Main branch tab, shown when no task is picked or the user
// picked the project: the main branch against origin (commits to pull and to push), the checkout's
// uncommitted files, and the latest commits. It reads at once, then checks origin when the last
// check is over a minute old; it loads on mount, on Refresh and when its tab shows again, never on
// a timer. It never pulls: the project folder is the user's.
import { useCallback, useEffect, useRef, useState } from "react";
import { formatAge } from "@kairos/domain/format-status";
import type { KairosBridge } from "../bridge.js";
import type { WorkbenchIntents } from "../workbench/intents.js";
import { splitPath, STATUS_LABEL, STATUS_LETTER, type ErrorLike } from "./changes-model.js";
import type { DiffEntry } from "./diff-api.js";
import { RefreshIcon } from "./icons.js";
import { branchSummary, checkedLabel, checkoutNote, describeRepoError, fetchIsStale, readRepoStatus, type RepoCommit, type RepoStatus } from "./repo-api.js";

export type BranchState =
  | { phase: "loading" }
  | { phase: "error"; message: string }
  /** readAt is when the status was read; ages count from it, so rendering reads no clock. */
  | { phase: "ready"; status: RepoStatus; readAt: number; checking: boolean; refreshError: string | null };

function Commits({ label, commits, total, now }: { label: string; commits: readonly RepoCommit[]; total: number | null; now: number }) {
  if (commits.length === 0) return null;
  return (
    <section className="review-group" aria-label={label}>
      <h4 className="review-group-head"><span>{label}</span>{total !== null ? <span className="review-group-count">{total}</span> : null}</h4>
      <ul className="review-list">
        {commits.map((c) => (
          <li key={c.oid} className="review-commit" title={`${c.subject}\n${c.author}, ${new Date(c.committed_at_ms).toLocaleString()}\n${c.oid}`}>
            <span className="review-commit-subject">{c.subject}</span>
            <span className="review-commit-meta"><span className="mono">{c.oid.slice(0, 7)}</span> {c.author}, {formatAge(now - c.committed_at_ms)} ago</span>
          </li>
        ))}
      </ul>
      {total !== null && total > commits.length ? <div className="review-more">and {total - commits.length} more</div> : null}
    </section>
  );
}

/** Pure view, tested with renderToStaticMarkup. */
export function BranchView(props: { state: BranchState; onRefresh: () => void; onOpen: (entry: DiffEntry) => void }) {
  const { state } = props;
  const status = state.phase === "ready" ? state.status : null;
  const now = state.phase === "ready" ? state.readAt : 0;
  const busy = state.phase === "loading" || (state.phase === "ready" && state.checking);
  const summary = status === null ? null : branchSummary(status);
  const checked = status === null ? null : checkedLabel(status, busy, now);
  const note = status === null ? null : checkoutNote(status);
  return (
    <div className="review-changes review-branch" role="region" aria-label="Main branch" aria-busy={busy}>
      <div className="review-toolbar">
        <div className="review-heading">
          <span className="review-title mono">{status?.main_branch ?? "Main branch"}</span>
          {status?.main_oid != null ? <span className="review-range mono" title={`${status.main_oid}\n${status.path}`}>{status.main_oid.slice(0, 7)}</span> : null}
        </div>
        <button type="button" className="review-icon-button" title="Check origin for new commits" aria-label="Check origin for new commits" disabled={busy} onClick={props.onRefresh}>
          <RefreshIcon />
        </button>
      </div>
      {state.phase === "loading" ? <div className="review-empty">Reading the main branch…</div> : null}
      {state.phase === "error" ? <div className="review-notice review-notice-danger" role="alert">{state.message}</div> : null}
      {status !== null && summary !== null ? (
        <>
          <div className="review-branch-summary" role="status">
            <span className={`review-branch-state tone-${summary.tone}`}><span className="review-branch-dot" aria-hidden="true" />{summary.text}</span>
            {checked !== null ? <span className="review-branch-checked">{checked}</span> : null}
          </div>
          {state.phase === "ready" && state.refreshError !== null ? <div className="review-notice review-notice-danger" role="alert">Refresh failed: {state.refreshError}</div> : null}
          {status.fetch_error !== null && status.upstream !== null ? <div className="review-notice review-notice-warning" role="status" title={status.fetch_error}>Origin could not be reached, so this compares with the last check.</div> : null}
          {note !== null ? <div className="review-notice review-notice-warning" role="status">{note}</div> : null}
          <div className="review-groups">
            <Commits label="To pull" commits={status.incoming} total={status.behind} now={now} />
            <Commits label="To push" commits={status.outgoing} total={status.ahead} now={now} />
            {status.files.length > 0 ? (
              <section className="review-group" aria-label="Uncommitted files">
                <h4 className="review-group-head"><span>Uncommitted</span><span className="review-group-count">{status.files.length}{status.files_truncated ? "+" : ""}</span></h4>
                <ul className="review-list">
                  {status.files.map((entry) => {
                    const { dir, name } = splitPath(entry.path);
                    return (
                      <li key={entry.path}>
                        <button type="button" className={`review-row status-${entry.status}`} title={entry.path} disabled={entry.status === "deleted"} onClick={() => props.onOpen(entry)}>
                          <span className={`review-letter status-${entry.status}`} aria-label={STATUS_LABEL[entry.status]}>{STATUS_LETTER[entry.status]}</span>
                          <span className="review-path"><span className="review-name">{name}</span>{dir !== "" ? <span className="review-dir">{dir}</span> : null}</span>
                          {entry.binary ? <span className="review-counts"><span className="review-tag">bin</span></span>
                            : <span className="review-counts"><span className="review-add">+{entry.additions}</span><span className="review-del">−{entry.deletions}</span></span>}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ) : null}
            <Commits label={`Latest on ${status.main_branch}`} commits={status.recent} total={null} now={now} />
          </div>
        </>
      ) : null}
    </div>
  );
}

export type BranchPanelProps = {
  bridge: KairosBridge;
  projectId: string;
  intents: WorkbenchIntents;
  /** True while the tab shows; a hidden-then-shown panel reloads once. */
  visible?: boolean;
};

export function BranchPanel(props: BranchPanelProps) {
  const { bridge, projectId, intents } = props;
  const [state, setState] = useState<BranchState>({ phase: "loading" });
  const generation = useRef(0);

  const load = useCallback((force: boolean) => {
    const mine = ++generation.current;
    const current = () => mine === generation.current;
    const show = (status: RepoStatus, checking: boolean) => setState({ phase: "ready", status, readAt: Date.now(), checking, refreshError: null });
    const fail = (error: ErrorLike) => {
      if (!current()) return;
      const message = describeRepoError(error);
      setState((s) => (s.phase === "ready" ? { ...s, checking: false, refreshError: message } : { phase: "error", message }));
    };
    setState((s) => (s.phase === "ready" ? { ...s, checking: true, refreshError: null } : { phase: "loading" }));
    void (async () => {
      try {
        // The local read answers at once; origin may take seconds, so it follows.
        const local = await readRepoStatus(bridge, projectId, false);
        if (!current()) return;
        const check = force || fetchIsStale(local, Date.now());
        show(local, check);
        if (!check) return;
        const checked = await readRepoStatus(bridge, projectId, true);
        if (current()) show(checked, false);
      } catch (error) {
        fail(error as ErrorLike);
      }
    })();
  }, [bridge, projectId]);

  const shown = props.visible ?? true;
  const wasShown = useRef<boolean | null>(null);
  useEffect(() => {
    if (shown && wasShown.current !== true) load(false);
    wasShown.current = shown;
  }, [shown, load]);
  useEffect(() => () => { generation.current += 1; wasShown.current = null; }, []);

  const open = (entry: DiffEntry) => intents.openDocument({ kind: "repository", project_id: projectId }, entry.path);
  return <BranchView state={state} onRefresh={() => load(true)} onOpen={open} />;
}
