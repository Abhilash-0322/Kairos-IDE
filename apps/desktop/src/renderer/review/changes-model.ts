// KAI-091 lane 9: the Changes panel's pure model. Groups an agent's changed files by status,
// totals the +/- counts, and words the errors a review can hit. No React, so it tests under node.
import type { ChangeState, DiffEntry, DiffList, DiffStatus } from "./diff-api.js";

/** Group order: what the agent edited first, then what it created, moved, and removed. */
export const STATUS_ORDER: readonly DiffStatus[] = ["modified", "added", "renamed", "deleted"];
export const STATUS_LABEL: Record<DiffStatus, string> = { modified: "Modified", added: "Added", renamed: "Renamed", deleted: "Deleted" };
export const STATUS_LETTER: Record<DiffStatus, string> = { modified: "M", added: "A", renamed: "R", deleted: "D" };

/** KAI-328: committed and merged files show muted; an uncommitted one, or one from an older kairosd, does not. */
export const isCommitted = (entry: Pick<DiffEntry, "state">): boolean => entry.state === "committed" || entry.state === "merged";
export const STATE_LABEL: Record<ChangeState, string> = { uncommitted: "Not committed", committed: "Committed", merged: "Merged" };

/** "3 not committed, 2 committed, 5 merged", leaving out zeros; null when no file carries a state. */
export function stateSummary(files: readonly DiffEntry[]): string | null {
  const parts = (["uncommitted", "committed", "merged"] as const)
    .map((state) => ({ state, n: files.filter((f) => f.state === state).length }))
    .filter((p) => p.n > 0)
    .map((p) => `${p.n} ${STATE_LABEL[p.state].toLowerCase()}`);
  return parts.length === 0 ? null : parts.join(", ");
}

/** KAI-328: says why a removed worktree's changes cannot be edited. */
export const RETIRED_NOTE = "This agent's worktree was removed. These are the changes it left, read-only.";

export type ChangeGroup = { status: DiffStatus; label: string; files: DiffEntry[] };
export type ChangeTotals = { files: number; additions: number; deletions: number; binary: number };

export function groupChanges(files: readonly DiffEntry[]): ChangeGroup[] {
  return STATUS_ORDER.map((status) => ({ status, label: STATUS_LABEL[status], files: files.filter((f) => f.status === status) }))
    .filter((g) => g.files.length > 0);
}

export function totals(files: readonly DiffEntry[]): ChangeTotals {
  let additions = 0;
  let deletions = 0;
  let binary = 0;
  for (const f of files) {
    additions += f.additions;
    deletions += f.deletions;
    if (f.binary) binary += 1;
  }
  return { files: files.length, additions, deletions, binary };
}

/** `src/app/` and `main.ts` for display: the folder dimmed, the name bright. */
export function splitPath(path: string): { dir: string; name: string } {
  const at = path.lastIndexOf("/");
  return at < 0 ? { dir: "", name: path } : { dir: path.slice(0, at + 1), name: path.slice(at + 1) };
}

export const shortOid = (oid: string | null): string => (oid === null ? "unborn" : oid.slice(0, 7));

/** The words for a header like "base 1a2b3c4 → HEAD 5d6e7f8 + working tree". */
export function rangeLabel(list: Pick<DiffList, "base_oid" | "head_oid" | "retired">): string {
  if (list.retired === true) return `${shortOid(list.base_oid)} → ${shortOid(list.head_oid)}`;
  return `${shortOid(list.base_oid)} → ${list.head_oid === null ? "working tree" : `${shortOid(list.head_oid)} + working tree`}`;
}

export type ErrorLike = { code?: string; message?: string; details?: Record<string, unknown> };

/** A review error as one actionable sentence. */
export function describeError(error: ErrorLike): string {
  const reason = error.details?.["reason"];
  switch (error.code) {
    case "E_NOT_FOUND":
      if (reason === "no_base") return "This agent's workspace records no base commit, so there is nothing to compare against.";
      if (reason === "base_missing") return "The workspace's base commit is no longer in the repository.";
      if (reason === "head_missing") return "The removed worktree's commits are no longer in the repository.";
      if (reason === "no_workspace") return "This agent has no workspace yet.";
      return error.message ?? "Not found.";
    case "E_WORKSPACE_UNAVAILABLE": return "The agent's workspace is not available on this machine right now.";
    case "E_GIT_FAILED": return error.details?.["error_class"] === "timeout" ? "Git took too long to answer. Try Refresh." : `Git failed: ${error.message ?? "unknown error"}`;
    case "E_GIT_UNSUPPORTED": return "Kairos could not run Git for this review.";
    case "E_IPC_DENIED": return "This build does not allow file.diff yet.";
    default: return error.message ?? "The review could not load.";
  }
}

/** The Diff panel's message when it shows no texts. Null when it shows the merge view. */
export function diffNotice(file: { binary: boolean; too_large: boolean; base_text: string | null; work_text: string | null }): string | null {
  if (file.binary) return "Binary file. Kairos shows no text diff for it.";
  if (file.too_large) return "This file is too large to diff here (over 240,000 bytes). Open the file to read it.";
  return null;
}

type Invisible = { base_text: string | null; work_text: string | null; eol_changed?: boolean; bom_changed?: boolean };

/** Texts as the view shows them: CodeMirror treats CRLF, CR, and LF line breaks alike. */
const shown = (text: string): string => text.replace(/\r\n?/g, "\n");

/** True when the texts differ only in what the view cannot show (line breaks). */
export function sameOnScreen(file: Invisible): boolean {
  return file.base_text !== null && file.work_text !== null && shown(file.base_text) === shown(file.work_text);
}

/** What happened to the file, for the Diff header. */
export function diffKind(file: Invisible, oldPath: string | null): string {
  if (file.base_text === null && file.work_text === null) return "unchanged";
  if (file.base_text === null) return "added";
  if (file.work_text === null) return "deleted";
  if (oldPath !== null) return "renamed";
  if (file.eol_changed === true || file.bom_changed === true) return "modified";
  return sameOnScreen(file) ? "unchanged" : "modified";
}

/**
 * Review nit (909eba9): a change the merge view cannot draw (line endings, the BOM) gets a
 * sentence, so a "modified" file with no highlighted lines is never a mystery.
 */
export function invisibleChangeNotice(file: Invisible): string | null {
  const parts: string[] = [];
  if (file.eol_changed === true) parts.push("line endings (CRLF and LF)");
  if (file.bom_changed === true) parts.push("the byte-order mark");
  if (parts.length === 0) return null;
  const what = parts.join(" and ");
  return sameOnScreen(file) ? `Only ${what} changed. The text is the same, so no lines are highlighted.` : `Also changed: ${what}, which the view does not highlight.`;
}

/** A text's lines as the view numbers them; a final line break ends the last line instead of starting an empty one. */
function textLines(text: string): string[] {
  const t = shown(text);
  if (t === "") return [];
  const lines = t.split("\n");
  if (t.endsWith("\n")) lines.pop();
  return lines;
}

type Diffable = Invisible & { binary?: boolean; too_large?: boolean };

/**
 * KAI-118, KAI-122 lane A: when the worktree only adds to the file (a new file, or every base
 * line still there in order), the 0-based worktree lines the base lacks. Null for any other change.
 * A missing or added final line break does not count as an edit, so appending "c" to "a\nb\n"
 * without a newline is still only an addition, as Git counts it. The Diff panel then shows the
 * worktree alone with these lines marked, because a base side would add nothing.
 */
export function addedLines(file: Diffable): number[] | null {
  if (file.binary === true || file.too_large === true || file.work_text === null) return null;
  const work = textLines(file.work_text);
  if (file.base_text === null || file.base_text === "") return work.length > 0 ? work.map((_, i) => i) : null;
  if (file.eol_changed === true || file.bom_changed === true) return null;
  const base = textLines(file.base_text);
  if (work.length <= base.length) return null;
  // Greedy subsequence match: exact for "every base line survives in order", O(base + work).
  const added: number[] = [];
  let at = 0;
  work.forEach((line, i) => {
    if (at < base.length && line === base[at]) at += 1;
    else added.push(i);
  });
  return at === base.length ? added : null;
}

export function additionsOnly(file: Diffable): boolean {
  return addedLines(file) !== null;
}

/**
 * The unchanged stretches to fold in an additions-only view, as 1-based inclusive line ranges of
 * a `lineCount`-line document, the way @codemirror/merge's collapseUnchanged folds them: keep
 * `margin` lines of context beside each added run, none at the file's ends, and fold only runs
 * of at least `minSize` lines. `added` holds 0-based line indexes in ascending order.
 */
export function collapsedRuns(lineCount: number, added: readonly number[], margin: number, minSize: number): { from: number; to: number }[] {
  const runs: { from: number; to: number }[] = [];
  const fold = (from: number, to: number) => { if (to - from + 1 >= minSize) runs.push({ from, to }); };
  let after = 0; // The first unchanged line after the previous added run; 0 before the first run.
  let i = 0;
  while (i < added.length) {
    const start = added[i]! + 1;
    let end = start;
    while (i + 1 < added.length && added[i + 1] === added[i]! + 1) { i += 1; end += 1; }
    i += 1;
    fold(after === 0 ? 1 : after + margin, start - 1 - margin);
    after = end + 1;
  }
  fold(after === 0 ? 1 : after + margin, lineCount);
  return runs;
}
