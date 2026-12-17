// M9 section 7.6: remote Git (KAI-088 lane C; plan.md "Focus Queue-style agent placement and Git
// lifecycle", the maintainer 2026-11-26). Three explicit operations, each run only on a user command:
// `fetch`, `pushBranch` for an agent's own `kairos/...` branch, and the opt-in, lease-guarded
// `deleteRemoteBranch` (HR1: C). Section 4.1's rules hold: no shell, no `-c`, porcelain only,
// classification by preflight, exit status, and the porcelain flag, never stderr text. Nothing here
// pushes an integration or protected branch, force-pushes, or rewrites a remote ref it did not
// observe at the expected commit.
import { join } from "node:path";
import { GitError, redactStderr } from "./errors.js";
import { assertNotOption, type Git, type GitRun } from "./git.js";
import { BRANCH_PREFIX } from "./names.js";

/** Section 7.6 `[Proposed]`: a fetch or push talks to a network, so it gets more than the 30 s mutation timeout. */
export const NETWORK_TIMEOUT_MS = 120_000;

/** Names no Kairos operation pushes to or deletes, whatever the integration ref is. */
export const PROTECTED_BRANCHES: readonly string[] = ["HEAD", "main", "master", "trunk", "develop", "development", "staging", "production", "release"];
export const PROTECTED_PREFIXES: readonly string[] = ["release/", "hotfix/"];

const REMOTE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

export interface RemoteRepo {
  primary: string;
  commonDir: string;
  /** The repository's `integration_ref`, fully qualified (default `refs/heads/main`). */
  integrationRef: string;
}

export type PushStatus = "new" | "fast-forward" | "up-to-date";

export interface PushResult {
  remote: string;
  branch: string;
  oid: string;
  status: PushStatus;
  /** The remote-tracking ref `--set-upstream` now names. */
  upstream: string;
}

export interface FetchResult {
  remote: string;
  created: { ref: string; oid: string }[];
  updated: { ref: string; from: string; to: string }[];
  pruned: { ref: string; oid: string }[];
}

export interface RemoteDeleteResult {
  remote: string;
  branch: string;
  /** False when the remote had no such branch: the delete is idempotent and pushes nothing. */
  deleted: boolean;
  expected_oid: string;
}

/** One porcelain line of `git push --porcelain`: `<flag>\t<from>:<to>\t<summary>`. */
export interface PushLine {
  flag: string;
  from: string;
  to: string;
  summary: string;
}

/** Parses `git push --porcelain` stdout. Lines that are not ref lines (`To <url>`, `Done`) are skipped. */
export function parsePushPorcelain(stdout: string): PushLine[] {
  const lines: PushLine[] = [];
  for (const line of stdout.split("\n")) {
    const parts = line.split("\t");
    if (parts.length < 3 || parts[0]!.length !== 1) continue;
    const refs = parts[1]!;
    const colon = refs.lastIndexOf(":");
    if (colon === -1) continue;
    lines.push({ flag: parts[0]!, from: refs.slice(0, colon), to: refs.slice(colon + 1), summary: parts.slice(2).join("\t") });
  }
  return lines;
}

function assertOid(oid: string, field: string): void {
  if (!OID.test(oid)) throw new GitError("E_INVALID_ARGUMENT", `${field} must be a full object ID`, { field });
}

export function assertRemoteName(remote: string): void {
  assertNotOption(remote, "remote");
  if (!REMOTE_NAME.test(remote)) throw new GitError("E_INVALID_ARGUMENT", "remote must be a plain remote name", { field: "remote" });
}

/** `refs/heads/main` to `main`; anything outside `refs/heads/` is refused (a PR base and a protected-name check need a branch). */
export function shortBranch(ref: string): string {
  if (!ref.startsWith("refs/heads/") || ref.length === "refs/heads/".length) throw new GitError("E_INVALID_ARGUMENT", "the integration ref must be a branch under refs/heads/", { integration_ref: ref });
  return ref.slice("refs/heads/".length);
}

/**
 * Refuses any name a push or remote delete must never touch: not an agent branch (`kairos/...`),
 * the integration ref, or a protected name. E_REF_PROTECTED, before Git runs.
 */
export function assertAgentBranch(branch: string, integrationRef: string): void {
  assertNotOption(branch, "branch");
  const integration = integrationRef.startsWith("refs/heads/") ? integrationRef.slice("refs/heads/".length) : integrationRef;
  const bare = branch.startsWith(BRANCH_PREFIX) ? branch.slice(BRANCH_PREFIX.length) : null;
  const reason =
    bare === null || bare === "" ? "only an agent's own kairos/... branch may be pushed or deleted"
    : branch === integration || `refs/heads/${branch}` === integrationRef ? "the integration branch is never pushed or deleted by Kairos"
    : PROTECTED_BRANCHES.includes(branch) || PROTECTED_PREFIXES.some((p) => branch.startsWith(p)) ? "the branch name is protected"
    : null;
  if (reason !== null) throw new GitError("E_REF_PROTECTED", reason, { branch, integration_ref: integrationRef });
}

function failed(what: string, run: GitRun): GitError {
  const how = run.timedOut ? "timed out" : run.spawnError !== undefined ? `could not start (${run.spawnError})` : `exited ${String(run.code)}`;
  return new GitError("E_GIT_FAILED", `git ${what} ${how}`, {
    exit_code: run.code,
    error_class: run.timedOut ? "timeout" : run.spawnError !== undefined ? "spawn" : "exit",
    ...(run.spawnError === undefined ? {} : { spawn_error: run.spawnError }),
    stderr: run.stderr,
  });
}

/** The remote's configured URL, redacted (section 4.1 rule 5). E_INVALID_ARGUMENT when no such remote exists. */
export async function remoteUrl(git: Git, repo: RemoteRepo, remote: string): Promise<string> {
  assertRemoteName(remote);
  const run = await git.run(["config", "--get", `remote.${remote}.url`], { cwd: repo.primary, read: true });
  if (run.code === 1 && !run.timedOut) throw new GitError("E_INVALID_ARGUMENT", `the repository has no remote named ${remote}`, { remote });
  if (run.code !== 0) throw failed("config --get", run);
  return redactStderr(run.stdout.trim());
}

/** Every `refs/remotes/<remote>/` ref and its commit (for-each-ref with NUL separators, rule 3). */
export async function remoteTrackingRefs(git: Git, repo: RemoteRepo, remote: string): Promise<Map<string, string>> {
  assertRemoteName(remote);
  const run = await git.run(["for-each-ref", "--format=%(refname)%00%(objectname)", `refs/remotes/${remote}/`], { cwd: repo.primary, read: true });
  if (run.code !== 0) throw failed("for-each-ref", run);
  const refs = new Map<string, string>();
  for (const line of run.stdout.split("\n")) {
    const [ref, oid] = line.split("\0");
    if (ref && oid) refs.set(ref, oid);
  }
  return refs;
}

/** `fetch --quiet --prune --no-tags <remote>`, reporting which remote-tracking refs it created, moved, and pruned. */
export async function fetchRemote(git: Git, repo: RemoteRepo, remote: string): Promise<FetchResult> {
  await git.requireSupported();
  await remoteUrl(git, repo, remote);
  const before = await remoteTrackingRefs(git, repo, remote);
  await git.withLocks([join(repo.commonDir, "packed-refs.lock"), join(repo.commonDir, "shallow.lock")], async () => {
    const run = await git.run(["fetch", "--quiet", "--prune", "--no-tags", remote], { cwd: repo.primary, read: false, timeoutMs: NETWORK_TIMEOUT_MS });
    return run.code === 0 ? { ok: true as const, value: undefined } : { ok: false as const, error: failed("fetch", run) };
  });
  const after = await remoteTrackingRefs(git, repo, remote);
  const result: FetchResult = { remote, created: [], updated: [], pruned: [] };
  for (const [ref, oid] of after) {
    const was = before.get(ref);
    if (was === undefined) result.created.push({ ref, oid });
    else if (was !== oid) result.updated.push({ ref, from: was, to: oid });
  }
  for (const [ref, oid] of before) if (!after.has(ref)) result.pruned.push({ ref, oid });
  return result;
}

/** The remote's current commit for `refs/heads/<branch>`, asked over the network (`ls-remote`); null when absent. */
export async function remoteHead(git: Git, repo: RemoteRepo, remote: string, branch: string): Promise<string | null> {
  assertRemoteName(remote);
  assertNotOption(branch, "branch");
  const ref = `refs/heads/${branch}`;
  const run = await git.run(["ls-remote", "--heads", remote, ref], { cwd: repo.primary, read: true, timeoutMs: NETWORK_TIMEOUT_MS });
  if (run.code !== 0) throw failed("ls-remote", run);
  for (const line of run.stdout.split("\n")) {
    const [oid, name] = line.split("\t");
    if (name === ref && oid !== undefined && OID.test(oid)) return oid;
  }
  return null;
}

const PUSH_STATUS: Readonly<Record<string, PushStatus>> = { "*": "new", " ": "fast-forward", "=": "up-to-date" };

/**
 * Pushes an agent's own branch to `remote` and sets its upstream:
 * `push --porcelain --set-upstream <remote> refs/heads/<b>:refs/heads/<b>`. The refspec has no `+`
 * and no force flag is ever passed, so the remote refuses a non-fast-forward (E_PUSH_REJECTED).
 * The user's pre-push hooks and credential helpers stay in force (rule 2).
 */
export async function pushBranch(git: Git, repo: RemoteRepo, options: { branch: string; remote: string }): Promise<PushResult> {
  const { branch, remote } = options;
  assertAgentBranch(branch, repo.integrationRef);
  await git.requireSupported();
  if (!(await git.checkRefFormat(branch))) throw new GitError("E_INVALID_ARGUMENT", "the branch name fails check-ref-format", { branch });
  await remoteUrl(git, repo, remote);
  const ref = `refs/heads/${branch}`;
  const oid = await git.refOid(repo.primary, ref);
  if (oid === null) throw new GitError("E_INVALID_ARGUMENT", "the agent branch does not exist", { branch });
  const run = await git.withLocks([join(repo.commonDir, "config.lock")], async () => {
    const r = await git.run(["push", "--porcelain", "--set-upstream", remote, `${ref}:${ref}`], { cwd: repo.primary, read: false, timeoutMs: NETWORK_TIMEOUT_MS });
    return { ok: true as const, value: r };
  });
  const line = parsePushPorcelain(run.stdout).find((l) => l.to === ref);
  if (line?.flag === "!") throw new GitError("E_PUSH_REJECTED", "the remote refused the push; it is never forced", { branch, remote, exit_code: run.code, summary: redactStderr(line.summary), stderr: run.stderr });
  if (run.code !== 0 || line === undefined) throw failed("push", run);
  const status = PUSH_STATUS[line.flag];
  if (status === undefined) throw new GitError("E_GIT_FAILED", `git push reported flag ${JSON.stringify(line.flag)} for a push that is never forced`, { branch, flag: line.flag });
  return { remote, branch, oid, status, upstream: `refs/remotes/${remote}/${branch}` };
}

export interface RemoteDeleteOptions {
  remote: string;
  branch: string;
  /** The commit the caller believes the remote branch is at: the lease. */
  expectedOid: string;
  /** The repository's opt-in (HR1: C). False refuses with E_REMOTE_DELETE_OFF before anything runs. */
  optedIn: boolean;
  /**
   * Whether a commit is integrated into the integration ref. Defaults to ancestry (`isMerged`);
   * outline 5.1's cleanup passes its fuller `isIntegrated` (ancestor, `git cherry`, merge-tree).
   */
  isIntegrated?: (oid: string) => Promise<boolean>;
}

/**
 * Deletes an integrated agent branch on the remote with a lease:
 * `push --porcelain --force-with-lease=refs/heads/<b>:<expected> <remote> :refs/heads/<b>`.
 * Preflight, in order: the opt-in, the branch rules, the expected commit is integrated, and the
 * remote's current head (ls-remote) equals the lease. Git's lease then refuses a remote that moved
 * between that read and the push (E_LEASE_MISMATCH). An absent remote branch is `deleted: false`.
 */
export async function deleteRemoteBranch(git: Git, repo: RemoteRepo, options: RemoteDeleteOptions): Promise<RemoteDeleteResult> {
  const { remote, branch, expectedOid } = options;
  if (!options.optedIn) throw new GitError("E_REMOTE_DELETE_OFF", "remote branch deletion is off for this repository (a per-repository opt-in)", { branch });
  assertAgentBranch(branch, repo.integrationRef);
  assertOid(expectedOid, "expected_oid");
  await git.requireSupported();
  await remoteUrl(git, repo, remote);
  const integrated = options.isIntegrated ?? ((oid: string) => git.isMerged(repo.primary, oid, repo.integrationRef));
  if ((await git.refOid(repo.primary, expectedOid)) === null || !(await integrated(expectedOid))) {
    throw new GitError("E_NOT_INTEGRATED", "the remote head is not integrated into the integration ref; it is kept", { branch, expected_oid: expectedOid, integration_ref: repo.integrationRef });
  }
  const ref = `refs/heads/${branch}`;
  const observed = await remoteHead(git, repo, remote, branch);
  if (observed === null) return { remote, branch, deleted: false, expected_oid: expectedOid };
  if (observed !== expectedOid) throw new GitError("E_LEASE_MISMATCH", "the remote branch is not at the expected commit; nothing was deleted", { branch, expected_oid: expectedOid, observed_oid: observed });
  const run = await git.run(["push", "--porcelain", `--force-with-lease=${ref}:${expectedOid}`, remote, `:${ref}`], { cwd: repo.primary, read: false, timeoutMs: NETWORK_TIMEOUT_MS });
  const line = parsePushPorcelain(run.stdout).find((l) => l.to === ref);
  if (line?.flag === "!") {
    let now: string | null = null;
    try {
      now = await remoteHead(git, repo, remote, branch);
    } catch {
      // The refusal stands without the second read.
    }
    throw new GitError("E_LEASE_MISMATCH", "the remote branch moved before the delete; the lease refused it", { branch, expected_oid: expectedOid, observed_oid: now, summary: redactStderr(line.summary) });
  }
  if (run.code !== 0 || line?.flag !== "-") throw failed("push (delete)", run);
  return { remote, branch, deleted: true, expected_oid: expectedOid };
}
