// KAI-328: which commits of a worktree's history are its agent's own. `base_oid..HEAD` alone is
// not that: an agent merges or rebases onto the integration branch, which brings in everyone
// else's commits, and once its own work is merged the history no longer tells them apart. So:
//
// - A live worktree: a commit counts when this worktree's own HEAD reflog made it (commit, amend,
//   rebase pick, cherry-pick, revert, am), when an earlier cleanup recorded it, when its subject
//   names the task (a lane this agent merged), or when it is in no integration target yet.
// - A removed worktree: exactly the commits its cleanup recorded (`own_commits` in the
//   workspace.cleanup payload). A cleanup from before KAI-328 recorded none, and the reflog is gone:
//   then the last two rules decide, and when they find nothing, every commit in the range counts.
// - The last two rules skip a commit that names another task, and a root commit (a rewritten or
//   unrelated history that was merged in).
//
// Reads only: `log`, `log -g`, `rev-list`, `rev-parse`.
import { GitError } from "./errors.js";
import type { Git, GitRun } from "./git.js";

export interface OwnCommit {
  oid: string;
  /** The first parent; null for a root commit. */
  parent: string | null;
  /** Paths the commit touched, a rename as both its paths. */
  files: string[];
  /** In an integration target. */
  merged: boolean;
}

interface RangeCommit extends OwnCommit {
  subject: string;
}

export interface OwnCommitsOptions {
  /** The live worktree, or the repository's primary checkout once the worktree is gone. */
  cwd: string;
  base: string;
  tip: string;
  /** Integration refs; one that does not resolve is skipped. */
  targets: readonly string[];
  taskKey: string | null;
  /** True for a live worktree: `cwd`'s HEAD reflog is the agent's. */
  live: boolean;
  /** What a cleanup recorded, or null. */
  recorded: readonly string[] | null;
}

const OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
/** Starts each commit in the log output (`%x01`); an object ID must follow, so a file name cannot pass for one. */
const MARK = "\u0001";
/** Reflog actions that make a commit here. A merge, reset, checkout or fast-forward only moves HEAD. */
const MADE = /^(?:commit\b|cherry-pick\b|revert\b|am\b|(?:rebase|pull)\b[^:]*\((?:pick|reword|edit|squash|fixup|continue)\))/;

/** Whether text names the task: `KAI-32` is not named by `KAI-328`. */
export function namesTask(text: string, key: string): boolean {
  return new RegExp(`(?:^|[^A-Za-z0-9-])${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9])`, "i").test(text);
}

/** Whether a subject names some other task: a key with this task's prefix, or any key in parentheses (`UTF-8` is no task). */
function namesAnother(subject: string, key: string | null): boolean {
  if (key !== null && namesTask(subject, key)) return false;
  if (/\([A-Z][A-Z0-9]{1,9}-\d+\b/.test(subject)) return true;
  const prefix = key?.replace(/-\d+$/, "");
  return prefix !== undefined && prefix !== key && new RegExp(`(?:^|[^A-Za-z0-9-])${prefix.replace(/[^A-Za-z0-9]/g, "\\$&")}-\\d+`).test(subject);
}

function must(what: string, run: GitRun): string {
  if (run.code === 0) return run.stdout;
  throw new GitError("E_GIT_FAILED", `git ${what} ${run.timedOut ? "timed out" : `exited ${String(run.code)}`}`, { exit_code: run.code, error_class: run.timedOut ? "timeout" : "exit", stderr: run.stderr });
}

/** Parses `log -z --name-only --format=%x01%H%x00%P%x00%s`. */
export function parseRange(stdout: string): Omit<RangeCommit, "merged">[] {
  const out: Omit<RangeCommit, "merged">[] = [];
  const parts = stdout.split("\0");
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!.replace(/^\n/, "");
    if (part.startsWith(MARK) && OID.test(part.slice(1))) {
      out.push({ oid: part.slice(1), parent: (parts[i + 1] ?? "").split(" ")[0] || null, subject: parts[i + 2] ?? "", files: [] });
      i += 2;
      continue;
    }
    if (part !== "") out[out.length - 1]?.files.push(part);
  }
  return out;
}

/** The commits HEAD's reflog in this worktree says were made here. */
async function madeHere(git: Git, cwd: string): Promise<Set<string>> {
  const out = new Set<string>();
  const run = await git.run(["log", "-g", "--no-color", "--format=%H %gs", "HEAD"], { cwd, read: true });
  if (run.timedOut) must("log -g", run);
  if (run.code !== 0) return out; // No reflog: the other rules still hold.
  for (const line of run.stdout.split("\n")) {
    const at = line.indexOf(" ");
    if (at > 0 && MADE.test(line.slice(at + 1))) out.add(line.slice(0, at));
  }
  return out;
}

/** The agent's own commits in `base..tip`, parents before children. Merge commits are left out. */
export async function ownCommits(git: Git, o: OwnCommitsOptions): Promise<OwnCommit[]> {
  for (const [field, oid] of [["base", o.base], ["tip", o.tip]] as const) if (!OID.test(oid)) throw new GitError("E_INVALID_ARGUMENT", `${field} must be a full object ID`, { field });
  if (o.base === o.tip) return [];
  const read = (args: string[]) => git.run(args, { cwd: o.cwd, read: true });
  const targets = (await Promise.all(o.targets.map((ref) => git.refOid(o.cwd, ref)))).filter((oid): oid is string => oid !== null);
  const [log, pending, made] = await Promise.all([
    read(["log", "--no-merges", "--topo-order", "--reverse", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", "--format=%x01%H%x00%P%x00%s", o.tip, `^${o.base}`, "--"]),
    read(["rev-list", "--no-merges", o.tip, `^${o.base}`, ...targets.map((oid) => `^${oid}`), "--"]),
    o.live ? madeHere(git, o.cwd) : new Set<string>(),
  ]);
  const unmerged = new Set(must("rev-list", pending).split("\n"));
  const range: RangeCommit[] = parseRange(must("log", log)).map((c) => ({ ...c, merged: !unmerged.has(c.oid) }));
  const recorded = new Set(o.recorded ?? []);
  const named = (c: RangeCommit) => o.taskKey !== null && namesTask(c.subject, o.taskKey);
  const plausible = (c: RangeCommit) => c.parent !== null && !namesAnother(c.subject, o.taskKey);
  let own: RangeCommit[];
  if (!o.live && o.recorded !== null) own = range.filter((c) => recorded.has(c.oid));
  else {
    own = range.filter((c) => made.has(c.oid) || recorded.has(c.oid) || named(c) || (!c.merged && plausible(c)));
    if (own.length === 0 && !o.live) own = range.filter(plausible);
  }
  return own.map(({ oid, parent, files, merged }) => ({ oid, parent, files, merged }));
}
