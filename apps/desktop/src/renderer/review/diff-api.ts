// KAI-091 lane 9: typed wrappers for `file.diff` (contract Wave 2). Without a path it lists an
// agent's own changed files (KAI-328: also after they are committed or merged, and after its
// worktree is removed); with a path it returns one file's base and work texts. The daemon runs only Git reads.
import type { KairosBridge } from "../bridge.js";

export type DiffStatus = "added" | "modified" | "deleted" | "renamed";
/** KAI-328: whether the worktree still has uncommitted edits to the file, else whether its commits are merged. */
export type ChangeState = "uncommitted" | "committed" | "merged";
export type DiffEntry = {
  path: string; old_path: string | null; status: DiffStatus; additions: number; deletions: number; binary: boolean;
  /** Absent from an older kairosd. */
  state?: ChangeState;
};
export type DiffList = {
  base_oid: string;
  head_oid: string | null;
  files: DiffEntry[];
  /** More than 5,000 files, or more than the 240,000-byte body budget. */
  truncated: boolean;
  /** Some untracked files went uncounted (their additions read 0). */
  counts_truncated?: boolean;
  /** KAI-328: the worktree is removed; the list comes from its recorded commits and is read-only. */
  retired?: boolean;
};
export type DiffFile = {
  path: string;
  old_path?: string | null;
  base_oid?: string;
  /** Null when the base has no such file (added). */
  base_text: string | null;
  /** Null when the worktree has no such file (deleted). */
  work_text: string | null;
  binary: boolean;
  too_large: boolean;
  /** Line endings differ (CRLF and LF look alike in the view). */
  eol_changed?: boolean;
  /** One side has a UTF-8 BOM and the other does not (both texts drop it). */
  bom_changed?: boolean;
  /** KAI-328: the worktree is removed, so there is no file to edit. */
  retired?: boolean;
};

const workspace = (agentId: string) => ({ kind: "workspace" as const, agent_id: agentId });

export async function listChanges(bridge: KairosBridge, agentId: string): Promise<DiffList> {
  return (await bridge.ksp.call("file.diff", { root: workspace(agentId) })) as DiffList;
}

export async function readDiff(bridge: KairosBridge, agentId: string, path: string, oldPath: string | null = null): Promise<DiffFile> {
  const body: Record<string, unknown> = { root: workspace(agentId), path };
  if (oldPath !== null && oldPath !== path) body["old_path"] = oldPath;
  return (await bridge.ksp.call("file.diff", body)) as DiffFile;
}
