// `file.repo_status` (KAI-241, M14 Review's project view): a project's primary checkout and its
// main branch (the repository's integration ref) against that branch on origin.
//
// - Without `fetch` every Git command only reads, under diff.ts's rules (literal paths, fsmonitor
//   off, a private index copy). Ahead and behind then compare with the last fetched origin branch,
//   and `fetched_at_ms` says how old that is.
// - With `fetch` true it first runs M9 section 7.6's `fetch --prune` of origin, which moves
//   remote-tracking refs only: never a local branch, the index, or a work tree. Concurrent
//   requests share one fetch. A failed fetch is reported in `fetch_error`, never as a failure of
//   the request, so an offline Mac still shows its checkout.
// - Nothing here pulls: the primary checkout is the user's.
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { fetchRemote, isGitError, type Git } from "@kairos/git";
import { kspError } from "@kairos/ksp/ksp";
import { failWith, KspFailure } from "../ksp/handlers.js";
import { READ_ENV, type DiffEntry } from "./diff.js";
import type { RootResolver } from "./service.js";

const REMOTE = "origin";
/** The incoming and outgoing lists' length, and the recent list's (the schema's maxItems). */
export const REPO_COMMITS_MAX = 30;
export const REPO_RECENT_MAX = 15;
const SUBJECT_MAX = 200;
const AUTHOR_MAX = 80;

export interface RepoCommit { oid: string; subject: string; author: string; committed_at_ms: number }
export interface RepoStatus {
  path: string;
  main_branch: string;
  checked_out: string | null;
  main_oid: string | null;
  head_oid: string | null;
  upstream: string | null;
  ahead: number | null;
  behind: number | null;
  fetched_at_ms: number | null;
  fetch_error: string | null;
  incoming: RepoCommit[];
  outgoing: RepoCommit[];
  recent: RepoCommit[];
  files: DiffEntry[];
  files_truncated: boolean;
}

export interface RepoStatusOptions {
  resolver: RootResolver;
  git: Git | null;
  /** The checkout's uncommitted changes against HEAD (diff.ts `uncommitted`). */
  uncommitted(path: string): Promise<{ files: DiffEntry[]; truncated: boolean }>;
}

/** One line of text at most `max` UTF-16 units, control characters as spaces, never cut inside a pair. */
function oneLine(text: string, max: number): string {
  // oxlint-disable-next-line no-control-regex
  const clean = text.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return clean.length <= max ? clean : clean.slice(0, max).replace(/[\ud800-\udbff]$/, "");
}

/** Parses `log -z --format=%H%x1f%ct%x1f%an%x1f%s`. */
export function parseCommits(stdout: string): RepoCommit[] {
  const out: RepoCommit[] = [];
  for (const record of stdout.split("\0")) {
    const [oid, seconds, author, ...subject] = record.trim().split("\x1f");
    if (oid === undefined || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(oid)) continue;
    out.push({ oid, subject: oneLine(subject.join(" "), SUBJECT_MAX), author: oneLine(author ?? "", AUTHOR_MAX), committed_at_ms: Math.max(0, Number(seconds) * 1000 || 0) });
  }
  return out;
}

export function createRepoStatus(options: RepoStatusOptions): (body: Record<string, unknown>) => Promise<RepoStatus> {
  const fetching = new Map<string, Promise<string | null>>();

  /** Runs (or joins) the repository's fetch; the failure's message, or null. */
  function fetchOnce(git: Git, primary: string, commonDir: string, integrationRef: string): Promise<string | null> {
    const running = fetching.get(commonDir);
    if (running !== undefined) return running;
    const run = fetchRemote(git, { primary, commonDir, integrationRef }, REMOTE)
      .then(() => null, (error: unknown) => (error instanceof Error ? error.message : String(error)))
      .finally(() => fetching.delete(commonDir));
    fetching.set(commonDir, run);
    return run;
  }

  return async (body) => {
    const git = options.git;
    if (git === null) return failWith(kspError("E_GIT_UNSUPPORTED", "kairosd has no Git configured for file.repo_status"));
    const root = await options.resolver.resolve({ kind: "repository", project_id: body["project_id"] });
    const cwd = root.path;
    const integrationRef = root.integrationRef ?? "refs/heads/main";
    const branch = integrationRef.replace(/^refs\/heads\//, "");
    const remoteRef = `refs/remotes/${REMOTE}/${branch}`;
    const read = (args: string[]) => git.run(args, { cwd, read: true, env: { ...READ_ENV } });
    const commits = async (range: string, max: number): Promise<RepoCommit[]> => {
      const run = await read(["log", "-z", `--max-count=${max}`, "--no-show-signature", "--format=%H%x1f%ct%x1f%an%x1f%s", range, "--"]);
      return run.code === 0 ? parseCommits(run.stdout) : [];
    };
    try {
      const info = await git.repoInfo(cwd);
      const fetchError = body["fetch"] === true ? await fetchOnce(git, cwd, info.commonDir, integrationRef) : null;
      const [symbolic, mainOid, upstreamOid, changes, fetchedAt] = await Promise.all([
        read(["symbolic-ref", "--quiet", "--short", "HEAD"]),
        git.refOid(cwd, integrationRef),
        git.refOid(cwd, remoteRef),
        options.uncommitted(cwd),
        // Every fetch, whoever ran it, rewrites FETCH_HEAD in the checkout it ran from.
        stat(join(info.gitDir, "FETCH_HEAD")).then((s) => Math.floor(s.mtimeMs), () => null),
      ]);
      const counts = mainOid !== null && upstreamOid !== null ? await git.aheadBehind(cwd, mainOid, remoteRef) : null;
      const [incoming, outgoing, recent] = await Promise.all([
        counts !== null && counts.behind > 0 ? commits(`${mainOid}..${upstreamOid}`, REPO_COMMITS_MAX) : [],
        counts !== null && counts.ahead > 0 ? commits(`${upstreamOid}..${mainOid}`, REPO_COMMITS_MAX) : [],
        mainOid !== null ? commits(mainOid, REPO_RECENT_MAX) : [],
      ]);
      return {
        path: cwd,
        main_branch: branch,
        checked_out: symbolic.code === 0 ? symbolic.stdout.trim() || null : null,
        main_oid: mainOid,
        head_oid: info.head,
        upstream: upstreamOid === null ? null : `${REMOTE}/${branch}`,
        ahead: counts?.ahead ?? null,
        behind: counts?.behind ?? null,
        fetched_at_ms: fetchedAt,
        fetch_error: fetchError,
        incoming, outgoing, recent,
        files: changes.files,
        files_truncated: changes.truncated,
      };
    } catch (error) {
      if (error instanceof KspFailure) throw error;
      if (isGitError(error)) return failWith(kspError(error.code, error.message, error.details));
      throw error;
    }
  };
}
