// KAI-091 Lane 5 (M17 file tree): the pure model behind FileTreePanel. The
// tree loads lazily, one directory level per expand (file.list depth 1);
// this module turns the loaded directories, the expanded set, and the filter
// into visible rows, and maps keys to selection moves and actions.
import type { FileEntry } from "../api/files.js";

export type DirState = { entries: FileEntry[]; truncated: boolean; loading: boolean; error: string | null };

export type TreeRow =
  | { type: "entry"; entry: FileEntry; depth: number; expanded: boolean; loading: boolean }
  | { type: "notice"; key: string; depth: number; text: string; tone: "muted" | "warning" | "danger" };

/** The central plan file that heads a task or project context tree (KAI-112). */
export const PINNED_PLAN = "plan.md";

/** Directories first, then names in the server's order (stable). A root-level plan.md, when pinned, comes before everything. */
export function sortEntries(entries: FileEntry[], pinPlan = false): FileEntry[] {
  const rank = (e: FileEntry) => (pinPlan && e.path === PINNED_PLAN && e.kind === "file" ? 0 : e.kind === "dir" ? 1 : 2);
  return entries.map((e, i) => ({ e, i })).sort((a, b) => rank(a.e) - rank(b.e) || a.i - b.i).map(({ e }) => e);
}

/**
 * KAI-221: a worktree row's change mark, as in VS Code: a changed file shows its status, and a
 * folder holding any change (a deleted or moved-away file included) shows "folder".
 */
export type ChangeMark = "modified" | "added" | "renamed" | "deleted" | "folder";

/** The marks for an agent's changed files (file.diff list) and every folder above them. */
export function changeMarks(files: readonly { path: string; old_path: string | null; status: Exclude<ChangeMark, "folder"> }[]): Map<string, ChangeMark> {
  const marks = new Map<string, ChangeMark>();
  const markFolders = (path: string) => {
    for (let dir = parentPath(path); dir !== "" && marks.get(dir) !== "folder"; dir = parentPath(dir)) marks.set(dir, "folder");
  };
  for (const file of files) {
    marks.set(file.path, file.status);
    markFolders(file.path);
    if (file.old_path !== null) markFolders(file.old_path);
  }
  return marks;
}

export function parentPath(path: string): string {
  const at = path.lastIndexOf("/");
  return at < 0 ? "" : path.slice(0, at);
}

export function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

function noticeRows(dir: string, state: DirState | undefined, depth: number): TreeRow[] {
  if (state === undefined) return [];
  const rows: TreeRow[] = [];
  if (state.error !== null) rows.push({ type: "notice", key: `${dir}#error`, depth, text: state.error, tone: "danger" });
  else if (state.loading && state.entries.length === 0) rows.push({ type: "notice", key: `${dir}#loading`, depth, text: "Loading…", tone: "muted" });
  else if (!state.loading && state.entries.length === 0) rows.push({ type: "notice", key: `${dir}#empty`, depth, text: "Empty folder", tone: "muted" });
  if (state.truncated) rows.push({ type: "notice", key: `${dir}#truncated`, depth, text: `Showing the first ${state.entries.length.toLocaleString("en-US")} entries; the folder has more.`, tone: "warning" });
  return rows;
}

/** True when `entry` or a loaded descendant matches the lower-cased needle. */
function matches(entry: FileEntry, needle: string, dirs: Map<string, DirState>, seen = new Set<string>()): boolean {
  if (entry.name.toLowerCase().includes(needle)) return true;
  if (entry.kind !== "dir" || seen.has(entry.path)) return false;
  seen.add(entry.path);
  const state = dirs.get(entry.path);
  return state !== undefined && state.entries.some((child) => matches(child, needle, dirs, seen));
}

/**
 * The visible rows. Without a filter, children show under expanded folders.
 * With a filter, every loaded folder is searched and only matches and their
 * ancestors show (unloaded folders are not fetched by filtering).
 */
export function visibleRows(dirs: Map<string, DirState>, expanded: ReadonlySet<string>, filter: string, pinPlan = false): TreeRow[] {
  const needle = filter.trim().toLowerCase();
  const rows: TreeRow[] = [];
  const walk = (dir: string, depth: number) => {
    const state = dirs.get(dir);
    if (state === undefined) return;
    for (const entry of sortEntries(state.entries, pinPlan && dir === "")) {
      if (needle !== "" && !matches(entry, needle, dirs)) continue;
      const isDir = entry.kind === "dir";
      const child = dirs.get(entry.path);
      const open = isDir && (needle === "" ? expanded.has(entry.path) : child !== undefined && (expanded.has(entry.path) || !entry.name.toLowerCase().includes(needle)));
      rows.push({ type: "entry", entry, depth, expanded: open, loading: child?.loading ?? false });
      if (open) {
        walk(entry.path, depth + 1);
        if (needle === "") rows.push(...noticeRows(entry.path, child, depth + 1));
      }
    }
  };
  walk("", 0);
  rows.push(...noticeRows("", dirs.get(""), 0).filter((r) => needle === "" || (r.type === "notice" && r.tone !== "muted")));
  if (needle !== "" && !rows.some((r) => r.type === "entry")) rows.push({ type: "notice", key: "#nomatch", depth: 0, text: "No loaded file matches. The filter searches folders you have opened.", tone: "muted" });
  return rows;
}

export type TreeAction = { kind: "expand"; path: string } | { kind: "collapse"; path: string } | { kind: "open"; entry: FileEntry } | null;

/** Keyboard navigation over the visible rows: arrows, Home, End, Enter. */
export function navigate(rows: TreeRow[], selected: string | null, key: string): { selected: string | null; action: TreeAction } {
  const entries = rows.filter((r): r is Extract<TreeRow, { type: "entry" }> => r.type === "entry");
  if (entries.length === 0) return { selected, action: null };
  const index = entries.findIndex((r) => r.entry.path === selected);
  const current = index >= 0 ? entries[index]! : null;
  const at = (i: number) => entries[Math.max(0, Math.min(entries.length - 1, i))]!.entry.path;
  switch (key) {
    case "ArrowDown":
      return { selected: index < 0 ? at(0) : at(index + 1), action: null };
    case "ArrowUp":
      return { selected: index < 0 ? at(entries.length - 1) : at(index - 1), action: null };
    case "Home":
      return { selected: at(0), action: null };
    case "End":
      return { selected: at(entries.length - 1), action: null };
    case "ArrowRight": {
      if (current === null) return { selected: at(0), action: null };
      if (current.entry.kind !== "dir") return { selected, action: null };
      if (!current.expanded) return { selected, action: { kind: "expand", path: current.entry.path } };
      const next = entries[index + 1];
      return { selected: next !== undefined && next.depth > current.depth ? next.entry.path : selected, action: null };
    }
    case "ArrowLeft": {
      if (current === null) return { selected: at(0), action: null };
      if (current.entry.kind === "dir" && current.expanded) return { selected, action: { kind: "collapse", path: current.entry.path } };
      for (let i = index - 1; i >= 0; i -= 1) if (entries[i]!.depth < current.depth) return { selected: entries[i]!.entry.path, action: null };
      return { selected, action: null };
    }
    case "Enter": {
      if (current === null) return { selected, action: null };
      if (current.entry.kind === "dir") return { selected, action: { kind: current.expanded ? "collapse" : "expand", path: current.entry.path } };
      return { selected, action: { kind: "open", entry: current.entry } };
    }
    default:
      return { selected, action: null };
  }
}
