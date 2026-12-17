// M9 section 4.1 rule 3: NUL-delimited porcelain only. Human-readable output is never parsed.

export interface WorktreeEntry {
  path: string;
  head: string | null;
  /** Fully qualified, such as `refs/heads/main`; null when detached or bare. */
  branch: string | null;
  detached: boolean;
  bare: boolean;
  locked: boolean;
  lockedReason: string | null;
  prunable: boolean;
  prunableReason: string | null;
}

/**
 * `git worktree list --porcelain -z`. Each attribute ends with NUL; an empty attribute ends a
 * record. Paths and reasons may hold spaces, tabs, newlines, and non-ASCII bytes (M9-C8).
 */
export function parseWorktreeList(output: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  let current: WorktreeEntry | null = null;
  const fields = output.split("\0");
  // A complete output ends "...\0\0", so the split leaves two trailing empty strings.
  for (const field of fields) {
    if (field === "") {
      if (current !== null) entries.push(current);
      current = null;
      continue;
    }
    const space = field.indexOf(" ");
    const key = space === -1 ? field : field.slice(0, space);
    const value = space === -1 ? null : field.slice(space + 1);
    if (key === "worktree") {
      if (current !== null) entries.push(current);
      current = { path: value ?? "", head: null, branch: null, detached: false, bare: false, locked: false, lockedReason: null, prunable: false, prunableReason: null };
      continue;
    }
    if (current === null) {
      throw new Error(`worktree list: attribute ${JSON.stringify(key)} before any worktree line`);
    }
    switch (key) {
      case "HEAD":
        current.head = value;
        break;
      case "branch":
        current.branch = value;
        break;
      case "detached":
        current.detached = true;
        break;
      case "bare":
        current.bare = true;
        break;
      case "locked":
        current.locked = true;
        current.lockedReason = value;
        break;
      case "prunable":
        current.prunable = true;
        current.prunableReason = value;
        break;
      default:
        // A newer Git may add attributes; they are ignored, never guessed at.
        break;
    }
  }
  if (current !== null) entries.push(current);
  return entries;
}

export interface StatusSummary {
  oid: string | null;
  /** The branch short name, or null when detached. */
  head: string | null;
  staged: number;
  unstaged: number;
  untracked: number;
  conflicted: number;
  /** Paths in order, for the dirty-state hash and fixtures. */
  paths: string[];
}

/**
 * `git status --porcelain=v2 -z --untracked-files=all --branch`. Ordinary (`1`), renamed or
 * copied (`2`, followed by one more NUL field, the original path), unmerged (`u`), untracked
 * (`?`), and ignored (`!`) entries.
 */
export function parseStatusV2(output: string): StatusSummary {
  const summary: StatusSummary = { oid: null, head: null, staged: 0, unstaged: 0, untracked: 0, conflicted: 0, paths: [] };
  const fields = output.split("\0");
  for (let i = 0; i < fields.length; i += 1) {
    const field = fields[i]!;
    if (field === "") continue;
    if (field.startsWith("# ")) {
      const [, key, ...rest] = field.split(" ");
      const value = rest.join(" ");
      if (key === "branch.oid") summary.oid = value === "(initial)" ? null : value;
      if (key === "branch.head") summary.head = value === "(detached)" ? null : value;
      continue;
    }
    const kind = field[0];
    if (kind === "1" || kind === "2") {
      const xy = field.slice(2, 4);
      // "1 XY sub mH mI mW hH hI path": the path starts after 8 space-separated fields; "2" adds a score.
      const parts = kind === "1" ? 8 : 9;
      summary.paths.push(nthRest(field, parts));
      if (xy[0] !== ".") summary.staged += 1;
      if (xy[1] !== ".") summary.unstaged += 1;
      if (kind === "2") i += 1; // the original path
    } else if (kind === "u") {
      summary.conflicted += 1;
      summary.paths.push(nthRest(field, 10));
    } else if (kind === "?") {
      summary.untracked += 1;
      summary.paths.push(field.slice(2));
    } else if (kind === "!") {
      continue;
    } else {
      throw new Error(`status: unknown entry ${JSON.stringify(field.slice(0, 16))}`);
    }
  }
  return summary;
}

/** The text after the first `n` space-separated fields; paths may themselves contain spaces. */
function nthRest(field: string, n: number): string {
  let at = 0;
  for (let k = 0; k < n; k += 1) {
    at = field.indexOf(" ", at);
    if (at === -1) throw new Error(`status: short entry ${JSON.stringify(field.slice(0, 32))}`);
    at += 1;
  }
  return field.slice(at);
}
