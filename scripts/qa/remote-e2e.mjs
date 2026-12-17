#!/usr/bin/env node
// QA for remote Git and the GitHub CLI, end to end, on a throwaway kairosd (KAI-088 lane C).
//
// One command walks M9 section 7.6 through the real binaries: a kairosd on a temporary support
// root (shipped plus pending migrations), a project whose repository has a local bare `origin`,
// a generic-provider agent that commits in the worktree kairosd provisioned for it, then
// `kairos workspace inspect | push | fetch | pr | pr-view | remote-delete` and
// `kairos project configure-repository`, with a fake `gh` on kairosd's PATH. It checks the
// refusals (pr before push, gh logged out, remote delete off, an unintegrated branch), the
// effects on `origin`, the receipts, and the journal rows in SQLite. Then cleanup's remote step:
// a second agent's branch, pushed and integrated in an opted-in repository, shows
// `delete_remote_branch` in `kairos cleanup preview`, and `kairos cleanup execute` deletes it
// locally and on `origin`. Nothing reaches GitHub.
//
// It never touches real Kairos or Focus Queue data: the root must be under a temp or scratchpad
// folder, and the script refuses the real support folder.
//
//   pnpm exec tsc -b services/kairosd apps/cli
//   pnpm exec node scripts/qa/remote-e2e.mjs [--root <dir>] [--host-bin <kairos-pty>] [--keep]
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { rootProblem } from "./scoped-data-e2e.mjs";
import { installFakeGh } from "../../packages/git/test/fake-gh.mjs";
import { branchMigrations } from "../../services/kairosd/test/pending-migrations.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const QA_IDENTITY = { GIT_AUTHOR_NAME: "QA", GIT_AUTHOR_EMAIL: "qa@example.invalid", GIT_COMMITTER_NAME: "QA", GIT_COMMITTER_EMAIL: "qa@example.invalid" };

function defaultHostBin() {
  const common = spawnSync("git", ["-C", REPO, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" }).stdout.trim();
  return common ? join(dirname(common), "target", "release", "kairos-pty") : "";
}

async function main() {
  const { values } = parseArgs({ options: { root: { type: "string" }, "host-bin": { type: "string" }, keep: { type: "boolean", default: false } } });
  const node = process.execPath;
  const kairosdMain = join(REPO, "services", "kairosd", "dist", "main.js");
  const cliMain = join(REPO, "apps", "cli", "dist", "main.js");
  for (const built of [kairosdMain, cliMain]) {
    if (!existsSync(built)) throw new Error(`missing ${built}; run: pnpm exec tsc -b services/kairosd apps/cli`);
  }
  const hostBin = values["host-bin"] ?? process.env.KAIROS_PTY_BIN ?? defaultHostBin();
  if (!hostBin || !existsSync(hostBin)) throw new Error(`no kairos-pty at ${hostBin || "(unset)"}; pass --host-bin or set KAIROS_PTY_BIN`);
  // macOS's per-user temp folder is long enough that the KSP socket path passes 100 bytes, so the
  // default root is a short folder under /private/tmp.
  const root = values.root ? resolve(values.root) : mkdtempSync(join(realpathSync(existsSync("/private/tmp") ? "/private/tmp" : tmpdir()), "kqa-remote-"));
  const problem = rootProblem(root);
  if (problem) throw new Error(`refusing --root: ${problem}`);
  mkdirSync(root, { recursive: true });
  const support = join(root, "support");
  const checks = [];
  const check = (name, ok, detail = "") => {
    checks.push({ name, ok });
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `: ${detail}` : ""}`);
  };
  const heading = (text) => console.log(`\n== ${text}`);

  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("KAIROS_") && !key.startsWith("GH_") && key !== "GITHUB_TOKEN"));
  const kairos = (args, { json = false, show = true } = {}) => {
    // Flags go before any `--`: after it they would be the child command's, and the CLI would use the default support root.
    const cut = args.indexOf("--") === -1 ? args.length : args.indexOf("--");
    const argv = [...args.slice(0, cut), "--support", support, ...(json ? ["--json"] : []), ...args.slice(cut)];
    const r = spawnSync(node, [cliMain, ...argv], { encoding: "utf8", env: cleanEnv });
    if (show) {
      console.log(`$ kairos ${argv.map((a) => (/[\s"'$]/.test(a) ? JSON.stringify(a) : a)).join(" ")}`);
      if (r.stdout) process.stdout.write(json ? `${r.stdout.trim().slice(0, 500)}${r.stdout.trim().length > 500 ? " ..." : ""}\n` : r.stdout);
      if (r.stderr) process.stdout.write(r.stderr.split("\n").map((l) => (l ? `  stderr: ${l}` : l)).join("\n"));
      console.log(`  (exit ${r.status})`);
    }
    return { code: r.status, out: r.stdout, err: r.stderr, json: () => JSON.parse(r.stdout) };
  };
  const gitIn = (cwd, ...args) => spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: { ...cleanEnv, ...QA_IDENTITY } });

  console.log(`QA root (throwaway; deleted at the end${values.keep ? " unless --keep" : ""}): ${root}`);
  console.log(`kairos-pty: ${hostBin}`);
  const migrations = branchMigrations();
  const fake = installFakeGh(root, { auth: true, prs: [] });
  console.log(`fake gh: ${fake.gh} (state ${fake.state})`);

  let daemon = null;
  let exited = null;
  const sessions = [];
  try {
    heading("1. Start a throwaway kairosd (shipped + pending migrations, fake gh on its PATH)");
    const stderrLog = join(root, "kairosd.stderr.log"); // only a failed start or a crash
    const daemonLog = join(support, "logs", "kairosd.log");
    const logFd = openSync(stderrLog, "a");
    daemon = spawn(node, [kairosdMain, "--support", support, "--test-migrations-dir", migrations.dir], {
      env: { ...cleanEnv, KAIROS_PTY_BIN: hostBin, PATH: `${fake.bin}:${cleanEnv.PATH ?? "/usr/bin:/bin"}`, ...fake.env },
      stdio: ["ignore", logFd, logFd],
    });
    exited = new Promise((r) => daemon.once("exit", (code, signal) => r({ code, signal })));
    let ready = false;
    for (const deadline = Date.now() + 30_000; Date.now() < deadline && !ready; await sleep(250)) {
      if (daemon.exitCode !== null) break;
      ready = kairos(["project", "list"], { json: true, show: false }).code === 0;
    }
    check("kairosd answers on the temp root", ready, `pid ${daemon.pid}, log ${daemonLog}`);
    if (!ready) throw new Error(`kairosd did not become ready; see ${daemonLog} and ${stderrLog}`);

    heading("2. A project, a repository with a bare origin, and a task");
    const projectId = kairos(["project", "create", "--name", "QA remote"], { json: true }).json().response.body.project_id;
    const repo = join(root, "repo");
    const origin = join(root, "origin.git");
    mkdirSync(repo);
    gitIn(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "README.md"), "# QA remote repository\n");
    gitIn(repo, "add", "README.md");
    gitIn(repo, "commit", "-q", "-m", "init");
    spawnSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    gitIn(repo, "remote", "add", "origin", origin);
    gitIn(repo, "push", "-q", "origin", "main");
    const originRef = (ref) => {
      const r = spawnSync("git", ["--git-dir", origin, "rev-parse", "--verify", "--quiet", ref], { encoding: "utf8" });
      return r.status === 0 ? r.stdout.trim() : null;
    };
    const added = kairos(["project", "add-repository", projectId, "--path", repo], { json: true }).json().response.body;
    const task = kairos(["task", "create", "--project", projectId, "--title", "Remote QA", "--key", "QA-2"], { json: true }).json().response.body;
    check("project, repository with origin, and task exist", Boolean(projectId && added.repository_id && task.key === "QA-2" && originRef("refs/heads/main")));

    heading("3. Launch an agent that commits in its own worktree");
    const marker = join(root, "agent-committed.txt");
    const agentScript = `echo "agent work" > agent.txt && git add agent.txt && git -c user.name=QA -c user.email=qa@example.invalid commit -q -m "agent work" && git rev-parse HEAD > "${marker}.tmp" && mv "${marker}.tmp" "${marker}"; exec sleep 600`;
    const launched = kairos(["session", "create", "--task", task.task_id, "--provider", "generic", "--", "/bin/sh", "-c", agentScript], { json: true });
    const body = launched.json().response?.body;
    check("agent launched", launched.code === 0 && Boolean(body?.agent_id), body ? `agent ${body.agent_id}` : launched.err);
    if (body) sessions.push(body.session_id);
    const agent = body.agent_id;
    for (const deadline = Date.now() + 30_000; Date.now() < deadline && !existsSync(marker); ) await sleep(200);
    const tip = existsSync(marker) ? readFileSync(marker, "utf8").trim() : null;
    check("the agent committed on its branch", tip !== null && /^[0-9a-f]{40}$/.test(tip), tip ?? "no commit within 30 s");

    heading("4. kairos workspace inspect --agent");
    const inspected = kairos(["workspace", "inspect", "--agent", agent]);
    const view = kairos(["workspace", "inspect", "--agent", agent], { json: true, show: false }).json().workspace;
    const branch = view.branch;
    check("inspect shows the agent branch one commit ahead, ownership ok", inspected.code === 0 && branch.startsWith("kairos/qa-2-") && view.ahead === 1 && view.ownership.ok === true && view.head_oid === tip, `branch ${branch}, ahead ${view.ahead}`);

    heading("5. Refusals before any effect: pr before push, then gh logged out");
    const early = kairos(["workspace", "pr", "--agent", agent]);
    check("pr before push is refused (exit 3) and names push", early.code === 3 && /E_INVALID_ARGUMENT/.test(early.err) && /workspace push/.test(early.err));

    heading("6. kairos workspace push --agent (twice)");
    const pushed = kairos(["workspace", "push", "--agent", agent]);
    check("push sends the agent branch (status new)", pushed.code === 0 && /status {6}new/.test(pushed.out) && originRef(`refs/heads/${branch}`) === tip, `origin ${originRef(`refs/heads/${branch}`)}`);
    const upstream = gitIn(repo, "config", "--get", `branch.${branch}.remote`).stdout.trim();
    check("push set the upstream", upstream === "origin", upstream);
    const again = kairos(["workspace", "push", "--agent", agent]);
    check("a second push is up-to-date", again.code === 0 && /status {6}up-to-date/.test(again.out));
    check("main on origin is unchanged by push", originRef("refs/heads/main") === gitIn(repo, "rev-parse", "main").stdout.trim());

    heading("7. kairos workspace fetch --agent after someone else pushes main");
    const other = join(root, "other");
    spawnSync("git", ["clone", "-q", origin, other]);
    gitIn(other, "commit", "-q", "--allow-empty", "-m", "upstream moves");
    gitIn(other, "push", "-q", "origin", "main");
    const localMain = gitIn(repo, "rev-parse", "main").stdout.trim();
    const originMain = originRef("refs/heads/main");
    const fetched = kairos(["workspace", "fetch", "--agent", agent]);
    check("fetch reports origin/main updated and leaves local main alone", fetched.code === 0 && /refs\/remotes\/origin\/main/.test(fetched.out) && gitIn(repo, "rev-parse", "main").stdout.trim() === localMain);

    heading("8. kairos workspace pr --agent with the fake gh: logged out, then created, then reused");
    fake.set({ auth: false, prs: [] });
    const loggedOut = kairos(["workspace", "pr", "--agent", agent]);
    check("gh logged out is refused with E_GH_AUTH (exit 3)", loggedOut.code === 3 && /E_GH_AUTH/.test(loggedOut.err));
    fake.set({ auth: true, prs: [] });
    const pr = kairos(["workspace", "pr", "--agent", agent]);
    check("pr opens #1 with base main and the agent branch as head", pr.code === 0 && /pr {10}#1 /.test(pr.out) && /created {5}true/.test(pr.out));
    const ghState = JSON.parse(readFileSync(fake.state, "utf8"));
    check("the title came from the task", ghState.prs[0]?.title === "QA-2: Remote QA" && ghState.prs[0]?.baseRefName === "main" && ghState.prs[0]?.headRefName === branch, ghState.prs[0]?.title);
    const prAgain = kairos(["workspace", "pr", "--agent", agent]);
    check("a second pr reuses the open one", prAgain.code === 0 && /created {5}false/.test(prAgain.out) && JSON.parse(readFileSync(fake.state, "utf8")).prs.length === 1);

    heading("9. kairos workspace pr-view --agent, open then merged");
    const viewOpen = kairos(["workspace", "pr-view", "--agent", agent]);
    check("pr-view shows OPEN, not merged", viewOpen.code === 0 && /state {7}OPEN/.test(viewOpen.out) && /merged {6}false/.test(viewOpen.out));
    const merged = JSON.parse(readFileSync(fake.state, "utf8"));
    merged.prs[0].state = "MERGED";
    merged.prs[0].mergedAt = "2026-11-26T00:00:00Z";
    fake.set(merged);
    const viewMerged = kairos(["workspace", "pr-view", "--agent", agent]);
    check("pr-view shows MERGED", viewMerged.code === 0 && /merged {6}true/.test(viewMerged.out));

    heading("10. Opt-in remote branch deletion");
    const off = kairos(["workspace", "remote-delete", "--agent", agent]);
    check("remote-delete is off by default (E_REMOTE_DELETE_OFF, exit 3)", off.code === 3 && /E_REMOTE_DELETE_OFF/.test(off.err) && originRef(`refs/heads/${branch}`) === tip);
    const on = kairos(["project", "configure-repository", view.repository_id, "--remote-branch-delete", "on"]);
    check("configure-repository turns the opt-in on", on.code === 0 && /remote branch delete {2}on/.test(on.out));
    const unmerged = kairos(["workspace", "remote-delete", "--agent", agent]);
    check("an unintegrated branch is kept (E_NOT_INTEGRATED, exit 3)", unmerged.code === 3 && /E_NOT_INTEGRATED/.test(unmerged.err) && originRef(`refs/heads/${branch}`) === tip);
    gitIn(repo, "merge", "-q", "--ff-only", branch);
    const deleted = kairos(["workspace", "remote-delete", "--agent", agent]);
    check("after integration, remote-delete removes origin's branch with the lease", deleted.code === 0 && /deleted {5}true/.test(deleted.out) && originRef(`refs/heads/${branch}`) === null && new RegExp(`lease {7}${tip}`).test(deleted.out));
    check("origin main is exactly where the other clone left it (Kairos never pushed it)", originRef("refs/heads/main") === originMain, `${originMain}`);

    heading("11. Cleanup's remote step: a second agent, pushed and integrated, retired by kairos cleanup");
    const task3 = kairos(["task", "create", "--project", projectId, "--title", "Cleanup remote QA", "--key", "QA-3"], { json: true }).json().response.body;
    const marker3 = join(root, "agent3-committed.txt");
    const script3 = `echo "agent three" > agent3.txt && git add agent3.txt && git -c user.name=QA -c user.email=qa@example.invalid commit -q -m "agent three" && git rev-parse HEAD > "${marker3}.tmp" && mv "${marker3}.tmp" "${marker3}"; exec sleep 600`;
    const launched3 = kairos(["session", "create", "--task", task3.task_id, "--provider", "generic", "--", "/bin/sh", "-c", script3], { json: true });
    const body3 = launched3.json().response?.body;
    check("second agent launched", launched3.code === 0 && Boolean(body3?.agent_id), body3 ? `agent ${body3.agent_id}` : launched3.err);
    for (const deadline = Date.now() + 30_000; Date.now() < deadline && !existsSync(marker3); ) await sleep(200);
    const tip3 = existsSync(marker3) ? readFileSync(marker3, "utf8").trim() : null;
    const branch3 = kairos(["workspace", "inspect", "--agent", body3.agent_id], { json: true, show: false }).json().workspace.branch;
    const pushed3 = kairos(["workspace", "push", "--agent", body3.agent_id]);
    check("the second agent's branch is on origin", pushed3.code === 0 && tip3 !== null && originRef(`refs/heads/${branch3}`) === tip3, `${branch3} at ${originRef(`refs/heads/${branch3}`)}`);
    gitIn(repo, "merge", "-q", "--ff-only", branch3);
    kairos(["session", "terminate", body3.session_id, "--grace-ms", "500"]);
    let previewed = null;
    for (const deadline = Date.now() + 15_000; Date.now() < deadline; await sleep(250)) {
      const r = kairos(["cleanup", "preview", "--task", task3.task_id], { json: true, show: false });
      const j = r.code === 0 ? r.json() : null;
      previewed = j?.response?.body ?? j;
      if (previewed?.items?.[0] && previewed.items[0].refused !== "R_LIVE_SESSION") break;
    }
    kairos(["cleanup", "preview", "--task", task3.task_id]);
    const steps3 = previewed?.items?.[0]?.steps ?? [];
    check("cleanup preview shows delete_remote_branch after delete_branch (opted in, pushed, integrated)", JSON.stringify(steps3) === JSON.stringify(["move_to_trash", "detach", "delete_branch", "delete_remote_branch", "end_sessions"]), steps3.join(" > "));
    check("preview changed nothing on origin", originRef(`refs/heads/${branch3}`) === tip3);
    const executed = kairos(["cleanup", "execute", "--task", task3.task_id]);
    check("cleanup execute retires the workspace", executed.code === 0 && /done/.test(executed.out));
    check("the local branch is deleted", gitIn(repo, "for-each-ref", `refs/heads/${branch3}`).stdout.trim() === "");
    let gone = false;
    for (const deadline = Date.now() + 30_000; Date.now() < deadline && !gone; await sleep(200)) gone = originRef(`refs/heads/${branch3}`) === null;
    check("the branch is deleted on origin after the cleanup commits", gone);
    check("origin main is still where the other clone left it", originRef("refs/heads/main") === originMain);

    heading("12. Receipts and the fake gh log");
    const receipts = kairos(["receipt", "list"], { json: true, show: false }).json().entries;
    const types = receipts.map((e) => e.type);
    for (const t of ["workspace.push", "workspace.fetch", "workspace.pr_create", "workspace.remote_delete", "repository.configure"]) check(`a ${t} receipt is journaled`, types.includes(t));
    const ghLog = readFileSync(fake.log, "utf8");
    check("no token argument ever reached gh", !ghLog.split("\n").filter(Boolean).some((l) => JSON.parse(l).args.some((a) => /token/i.test(a))));

    heading("13. Stop the agent and kairosd");
    for (const id of sessions) kairos(["session", "terminate", id, "--grace-ms", "500"]);
    daemon.kill("SIGTERM");
    const stop = await Promise.race([exited, sleep(15_000).then(() => null)]);
    check("kairosd stopped on SIGTERM", stop !== null, stop ? `exit ${stop.code ?? stop.signal}` : "still running after 15 s");
    daemon = stop === null ? daemon : null;

    heading("14. SQLite: the journal rows (read-only, after kairosd released the database)");
    const db = join(support, "data", "kairos.db");
    const sql = (q, mode = "-column") => spawnSync("/usr/bin/sqlite3", ["-header", mode, `file:${db}?immutable=1`, q], { encoding: "utf8" });
    const ops = sql("SELECT kind, phase, step, CASE WHEN command_id IS NULL THEN '' ELSE substr(command_id,1,13) END AS command, json_extract(outcome_json,'$.code') AS code FROM operations WHERE kind LIKE 'workspace.%' ORDER BY created_at, id;");
    console.log(ops.stdout || ops.stderr);
    const rows = JSON.parse(sql("SELECT kind, phase FROM operations WHERE kind IN ('workspace.fetch','workspace.push','workspace.pr_create','workspace.remote_delete') ORDER BY created_at, id;", "-json").stdout || "[]");
    const applied = (k) => rows.filter((r) => r.kind === k && r.phase === "applied").length;
    check("journal: 3 push, 1 fetch, 2 pr_create, 2 remote_delete, all applied; refusals opened none", applied("workspace.push") === 3 && applied("workspace.fetch") === 1 && applied("workspace.pr_create") === 2 && applied("workspace.remote_delete") === 2 && rows.every((r) => r.phase === "applied"), JSON.stringify(rows.map((r) => `${r.kind}:${r.phase}`)));
    const fromCleanup = JSON.parse(sql("SELECT command_id, json_extract(recovery_payload,'$.source') AS source FROM operations WHERE kind = 'workspace.remote_delete' ORDER BY created_at, id;", "-json").stdout || "[]");
    check("cleanup's remote delete is an operation without a command, marked source cleanup", fromCleanup.length === 2 && fromCleanup[1].command_id === null && fromCleanup[1].source === "cleanup", JSON.stringify(fromCleanup));
    const setting = sql("SELECT id, remote_branch_delete FROM repositories;");
    console.log(setting.stdout || setting.stderr);
  } finally {
    heading("15. Clean up");
    if (daemon) {
      daemon.kill("SIGKILL");
      console.log(`killed kairosd ${daemon.pid}`);
    }
    const ps = spawnSync("/bin/ps", ["-axo", "pid=,args="], { encoding: "utf8" }).stdout.split("\n");
    for (const line of ps) {
      const [pid, ...args] = line.trim().split(/\s+/);
      if (pid && args.join(" ").includes(join(support, "run", "pty.sock"))) {
        try { process.kill(Number(pid), "SIGTERM"); console.log(`stopped kairos-pty ${pid}`); } catch { /* already gone */ }
      }
    }
    await sleep(500);
    migrations.remove();
    if (values.keep) console.log(`kept ${root}`);
    else {
      rmSync(root, { recursive: true, force: true });
      console.log(`removed ${root}`);
    }
  }
  const failed = checks.filter((c) => !c.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed${failed.length ? `; failed: ${failed.map((c) => c.name).join("; ")}` : ""}`);
  return failed.length === 0 ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then((code) => process.exit(code), (error) => {
    console.error(`remote QA stopped: ${error.message}`);
    process.exit(1);
  });
}
