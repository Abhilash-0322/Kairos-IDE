#!/usr/bin/env node
// QA for task-completion cleanup, end to end, on a throwaway kairosd (KAI-088 lane B).
//
// One command walks M9's cleanup through the real binaries: a kairosd on a temporary support
// root, a project with a git repository, a task, and four generic-provider agents, each in the
// worktree and branch kairosd provisioned for it:
//   A exits at once (branch merged: an ancestor of main),
//   B commits, then leaves an uncommitted edit and an untracked file (unintegrated and dirty),
//   C commits work that this script then squash-merges into main (integrated by tree),
//   D keeps running (a live session).
// It previews the cleanup, resolves the task with `kairos task status`, and checks what kairosd
// did under KAI-189's rule (M9 section 6.4): A and C (integrated, clean) removed at once with
// their branches deleted and nothing in the trash, C's commits kept by its archive ref; B
// (unintegrated, dirty) held in place for 48 hours (R_HELD); D refused while live. It then ends
// D and runs `kairos cleanup execute --task` (a manual cleanup holds nothing): B is archived,
// restorable from that ref with its branch kept, and trashed; D is removed. It shows B's 5-day
// purge hold, restarts kairosd, reads the SQLite rows, and deletes the root.
//
// It never touches real Kairos or Focus Queue data: the root must be under a temp or scratchpad
// folder, and the script refuses the real support folder.
//
//   pnpm exec tsc -b services/kairosd apps/cli
//   pnpm exec node scripts/qa/cleanup-e2e.mjs [--root <dir>] [--host-bin <kairos-pty>] [--keep]
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { rootProblem } from "./scoped-data-e2e.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const IDENTITY = { GIT_AUTHOR_NAME: "QA", GIT_AUTHOR_EMAIL: "qa@example.invalid", GIT_COMMITTER_NAME: "QA", GIT_COMMITTER_EMAIL: "qa@example.invalid" };

function defaultHostBin() {
  const common = spawnSync("git", ["-C", REPO, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" }).stdout.trim();
  return common ? join(dirname(common), "target", "release", "kairos-pty") : "";
}

async function main() {
  const { values } = parseArgs({ options: { root: { type: "string" }, "host-bin": { type: "string" }, keep: { type: "boolean", default: false } } });
  const node = process.execPath;
  const kairosdMain = join(REPO, "services", "kairosd", "dist", "main.js");
  const cliMain = join(REPO, "apps", "cli", "dist", "main.js");
  for (const built of [kairosdMain, cliMain]) if (!existsSync(built)) throw new Error(`missing ${built}; run: pnpm exec tsc -b services/kairosd apps/cli`);
  const hostBin = values["host-bin"] ?? process.env.KAIROS_PTY_BIN ?? defaultHostBin();
  if (!hostBin || !existsSync(hostBin)) throw new Error(`no kairos-pty at ${hostBin || "(unset)"}; pass --host-bin or set KAIROS_PTY_BIN`);
  const root = values.root ? resolve(values.root) : mkdtempSync(join(realpathSync(tmpdir()), "kqa-c-"));
  const problem = rootProblem(root);
  if (problem) throw new Error(`refusing --root: ${problem}`);
  mkdirSync(root, { recursive: true });
  const support = join(root, "support");
  const checks = [];
  const check = (name, ok, detail = "") => {
    checks.push({ name, ok: Boolean(ok) });
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `: ${detail}` : ""}`);
  };
  const heading = (text) => console.log(`\n== ${text}`);
  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("KAIROS_")));
  const kairos = (args, { json = false, show = true } = {}) => {
    const cut = args.indexOf("--") === -1 ? args.length : args.indexOf("--");
    const argv = [...args.slice(0, cut), "--support", support, ...(json ? ["--json"] : []), ...args.slice(cut)];
    const r = spawnSync(node, [cliMain, ...argv], { encoding: "utf8", env: cleanEnv });
    if (show) {
      console.log(`$ kairos ${argv.map((a) => (/[\s"'$;&|>]/.test(a) ? JSON.stringify(a) : a)).join(" ")}`);
      if (r.stdout) process.stdout.write(json ? `${r.stdout.trim().slice(0, 400)}${r.stdout.trim().length > 400 ? " ..." : ""}\n` : r.stdout);
      if (r.stderr) process.stdout.write(r.stderr.split("\n").map((l) => (l ? `  stderr: ${l}` : l)).join("\n"));
      console.log(`  (exit ${r.status})`);
    }
    return { code: r.status, out: r.stdout, err: r.stderr, json: () => JSON.parse(r.stdout) };
  };
  const repo = join(root, "repo");
  const git = (cwd, ...args) => spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: { ...cleanEnv, ...IDENTITY } });
  const out = (cwd, ...args) => git(cwd, ...args).stdout.trim();

  console.log(`QA root (throwaway; deleted at the end${values.keep ? " unless --keep" : ""}): ${root}`);
  let daemon = null;
  let exited = null;
  const stderrLog = join(root, "kairosd.stderr.log"); // only a failed start or a crash
  const daemonLog = join(support, "logs", "kairosd.log");
  const startDaemon = async () => {
    const fd = openSync(stderrLog, "a");
    daemon = spawn(node, [kairosdMain, "--support", support], { env: { ...cleanEnv, KAIROS_PTY_BIN: hostBin }, stdio: ["ignore", fd, fd] });
    exited = new Promise((r) => daemon.once("exit", (code, signal) => r({ code, signal })));
    for (const deadline = Date.now() + 30_000; Date.now() < deadline; await sleep(250)) {
      if (daemon.exitCode !== null) return false;
      if (kairos(["project", "list"], { json: true, show: false }).code === 0) return true;
    }
    return false;
  };
  const stopDaemon = async () => {
    daemon.kill("SIGTERM");
    const stop = await Promise.race([exited, sleep(15_000).then(() => null)]);
    if (stop !== null) daemon = null;
    return stop;
  };
  const sessionState = (id) => {
    const listed = kairos(["session", "list", "--all"], { json: true, show: false });
    return listed.code === 0 ? listed.json().sessions.find((s) => s.session_id === id)?.state ?? null : null;
  };
  try {
    heading("1. Start a throwaway kairosd on the temp support root");
    const ready = await startDaemon();
    check("kairosd answers on the temp root", ready, `pid ${daemon?.pid}, log ${daemonLog}`);
    if (!ready) throw new Error(`kairosd did not become ready; see ${daemonLog} and ${stderrLog}`);

    heading("2. Create a project, a git repository, and a task");
    const projectId = kairos(["project", "create", "--name", "QA cleanup"], { json: true }).json().response.body.project_id;
    mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "README.md"), "# QA cleanup repository\n");
    git(repo, "add", "README.md");
    git(repo, "commit", "-q", "-m", "init");
    kairos(["project", "add-repository", projectId, "--path", repo]);
    const task = kairos(["task", "create", "--project", projectId, "--title", "Cleanup QA", "--key", "QA-2"], { json: true }).json().response.body;
    check("project, repository, and task QA-2 exist", Boolean(projectId && task.task_id && task.key === "QA-2"));

    heading("3. Launch four agents; each works in its own provisioned worktree");
    const commitCmd = `git -c user.name=QA -c user.email=qa@example.invalid commit -q -m`;
    const scripts = {
      A: `touch "${root}/A.done"`,
      B: `printf 'feature\\n' > feature.txt && git add feature.txt && ${commitCmd} feature && printf 'uncommitted edit\\n' >> README.md && printf 'untracked notes\\n' > notes.md; touch "${root}/B.done"`,
      C: `printf 'one\\n' > one.txt && git add one.txt && ${commitCmd} one && printf 'two\\n' > two.txt && git add two.txt && ${commitCmd} two; touch "${root}/C.done"`,
      D: `touch "${root}/D.done"; exec sleep 600`,
    };
    const agents = {};
    for (const [name, script] of Object.entries(scripts)) {
      const created = kairos(["session", "create", "--task", task.task_id, "--provider", "generic", "--", "/bin/sh", "-c", script], { json: true });
      const body = created.json().response?.body;
      agents[name] = body;
      check(`agent ${name} launched`, created.code === 0 && body?.session_id, body ? `session ${body.session_id}` : created.err);
    }
    for (const deadline = Date.now() + 30_000; Date.now() < deadline && !Object.keys(scripts).every((n) => existsSync(join(root, `${n}.done`))); ) await sleep(200);
    check("every agent script ran", Object.keys(scripts).every((n) => existsSync(join(root, `${n}.done`))));
    for (const deadline = Date.now() + 20_000; Date.now() < deadline && !["A", "B", "C"].every((n) => sessionState(agents[n].session_id) === "exited"); ) await sleep(300);
    const sessionStates = Object.fromEntries(Object.entries(agents).map(([n, a]) => [n, sessionState(a.session_id)]));
    // An instant exit can leave session.list showing `terminating` (the in-memory view lags SQLite); cleanup reads SQLite.
    check("agents B and C exited; D is running", ["B", "C"].every((n) => sessionStates[n] === "exited") && sessionStates.D === "running", JSON.stringify(sessionStates));
    console.log("$ git worktree list");
    console.log(out(repo, "worktree", "list"));
    const branchOf = {};
    for (const line of out(repo, "worktree", "list", "--porcelain").split("\n\n")) {
      const path = /^worktree (.*)$/m.exec(line)?.[1];
      const branch = /^branch refs\/heads\/(.*)$/m.exec(line)?.[1];
      for (const [n, a] of Object.entries(agents)) if (path?.endsWith(`/agents/${a.agent_id}`)) branchOf[n] = { path, branch };
    }
    check("four agent worktrees on kairos/qa-2-<agent> branches", Object.values(branchOf).length === 4 && Object.values(branchOf).every((b) => b.branch.startsWith("kairos/qa-2-")));

    heading("4. Squash-merge agent C's branch into main from the primary checkout");
    git(repo, "merge", "-q", "--squash", branchOf.C.branch);
    git(repo, "commit", "-q", "-m", "squash C");
    const cTip = out(repo, "rev-parse", branchOf.C.branch);
    const bTip = out(repo, "rev-parse", branchOf.B.branch);
    console.log(out(repo, "log", "--oneline", "--graph", "--all", "-8"));

    heading("5. Preview the task's cleanup (read only)");
    const refsBefore = out(repo, "for-each-ref");
    const preview = kairos(["cleanup", "preview", "--task", "QA-2"]);
    const plan = kairos(["cleanup", "preview", "--task", "QA-2"], { json: true, show: false }).json();
    const byAgent = Object.fromEntries(Object.entries(agents).map(([n, a]) => [n, plan.items.find((i) => i.path.endsWith(`/agents/${a.agent_id}`))]));
    check("preview exits 0 and changes no ref", preview.code === 0 && out(repo, "for-each-ref") === refsBefore);
    check("A: merged by ancestry and clean, no archive, removed at once, branch deleted", byAgent.A?.integrated_via === "ancestor" && byAgent.A.archive_ref === null && byAgent.A.disposal === "remove" && byAgent.A.steps.join(">") === "remove_worktree>delete_branch>end_sessions");
    check("B: unintegrated and dirty, archived, trashed, branch kept", byAgent.B?.merged === false && byAgent.B.archive_ref !== null && byAgent.B.disposal === "trash" && byAgent.B.branch_kept === "unintegrated");
    check("C: integrated by tree or patch and clean, archived, removed at once, branch deleted", ["merge-tree", "cherry"].includes(byAgent.C?.integrated_via) && byAgent.C.archive_ref !== null && byAgent.C.disposal === "remove" && byAgent.C.steps.includes("delete_branch"));
    check("D: refused while its session is live", byAgent.D?.refused === "R_LIVE_SESSION");

    heading("6. Resolve the task; kairosd removes the integrated, clean worktrees and holds the rest");
    const resolved = kairos(["task", "status", "QA-2", "resolved"]);
    const resolvedJson = kairos(["task", "list"], { json: true, show: false }).json().tasks.find((t) => t.key === "QA-2");
    check("task status exits 0 and the task is resolved", resolved.code === 0 && resolvedJson?.status === "resolved");
    check("the response lists A and C done, B skipped R_HELD, D skipped R_LIVE_SESSION", (resolved.out.match(/^ {2}cleanup .* done$/gm) ?? []).length === 2 && /skipped R_HELD/.test(resolved.out) && /skipped R_LIVE_SESSION/.test(resolved.out));
    console.log("$ git worktree list");
    console.log(out(repo, "worktree", "list"));
    console.log("$ git for-each-ref refs/heads/kairos refs/kairos");
    console.log(out(repo, "for-each-ref", "--format=%(refname) %(objectname:short)", "refs/heads/kairos", "refs/kairos"));
    // The resolve trigger previews again, so its trash paths and archive refs carry its own plan's stamp.
    const trash = (n) => new RegExp(`^worktree (.*/\\.worktrees/\\.trash/qa-2/${agents[n].agent_id}-\\d{8}T\\d{6}Z)$`, "m").exec(out(repo, "worktree", "list", "--porcelain"))?.[1] ?? "(none)";
    const archiveOf = (n) => out(repo, "for-each-ref", "--format=%(refname)", `refs/kairos/archive/qa-2/${agents[n].agent_id}/`).split("\n").filter(Boolean)[0] ?? "(none)";
    check("A and C are removed at once: gone from disk and from Git, nothing in .worktrees/.trash", ["A", "C"].every((n) => !existsSync(branchOf[n].path) && trash(n) === "(none)") && !existsSync(join(repo, ".worktrees", ".trash")));
    check("B stays in place for 48 hours, dirty work and all", existsSync(join(branchOf.B.path, "notes.md")) && archiveOf("B") === "(none)");
    check("A's and C's branches are deleted; B's is kept at its tip", out(repo, "rev-parse", "--verify", "--quiet", branchOf.A.branch) === "" && out(repo, "rev-parse", "--verify", "--quiet", branchOf.C.branch) === "" && out(repo, "rev-parse", branchOf.B.branch) === bTip);
    check("C's archive ref keeps its original commits", out(repo, "rev-parse", archiveOf("C")) === cTip, archiveOf("C"));
    check("A has no archive ref (merged and clean)", archiveOf("A") === "(none)");
    check("D's worktree is untouched", existsSync(branchOf.D.path));
    check("the primary checkout is clean and on main", out(repo, "status", "--porcelain") === "" && out(repo, "rev-parse", "--abbrev-ref", "HEAD") === "main");
    check("agent A's relaunch into its removed workspace is refused (E_WORKSPACE_UNAVAILABLE)", /E_WORKSPACE_UNAVAILABLE/.test(kairos(["session", "create", "--task", task.task_id, "--provider", "generic", "--agent", agents.A.agent_id, "--", "/bin/true"]).err));

    heading("7. End agent D, then a manual cleanup (no hold): B is archived and trashed, D removed");
    kairos(["session", "terminate", agents.D.session_id, "--grace-ms", "500"]);
    for (const deadline = Date.now() + 15_000; Date.now() < deadline && sessionState(agents.D.session_id) !== "exited"; ) await sleep(300);
    const second = kairos(["cleanup", "execute", "--task", "QA-2"]);
    check("cleanup execute retires B and D", second.code === 0 && (second.out.match(/^ {2}cleanup .* done$/gm) ?? []).length === 2 && !existsSync(branchOf.D.path) && !existsSync(branchOf.B.path));
    check("B moved to .worktrees/.trash with a manifest; D did not", existsSync(trash("B")) && existsSync(`${trash("B")}.manifest.json`) && trash("D") === "(none)");
    const restored = join(root, "restored-B");
    git(repo, "worktree", "add", "-q", "--detach", restored, archiveOf("B"));
    check("B restores from its archive ref: committed, uncommitted, and untracked work",
      readFileSync(join(restored, "feature.txt"), "utf8") === "feature\n" && readFileSync(join(restored, "README.md"), "utf8").endsWith("uncommitted edit\n") && readFileSync(join(restored, "notes.md"), "utf8") === "untracked notes\n",
      `git worktree add --detach ${restored} ${archiveOf("B")}`);
    git(repo, "worktree", "remove", "--force", restored);

    heading("8. The 5-day hold: purge keeps B's trashed worktree");
    const purge = kairos(["cleanup", "purge"], { json: true });
    const purgeItems = purge.json().response?.body?.items ?? [];
    const holdOk = purgeItems.length === 1 && purgeItems.every((i) => i.outcome === "held" && Date.parse(i.purge_after) - Date.now() > 4.9 * 24 * 3_600_000 && Date.parse(i.purge_after) - Date.now() <= 5 * 24 * 3_600_000);
    check("purge holds B for 5 days", purge.code === 0 && holdOk, purgeItems.map((i) => `${i.outcome} until ${i.purge_after}`).join(", "));

    heading("9. Restart kairosd: startup recovery, step 10 sweep, and purge run cleanly");
    const stop1 = await stopDaemon();
    check("kairosd stopped on SIGTERM", stop1 !== null);
    const again = await startDaemon();
    check("kairosd restarts on the same root", again);
    await sleep(1_500);
    const log = existsSync(join(support, "logs", "kairosd.log")) ? readFileSync(join(support, "logs", "kairosd.log"), "utf8") : "";
    check("startup step 10 ran the sweep", /deferred_cleanup/.test(log) && /cleanup\.swept/.test(log));
    const stop2 = await stopDaemon();
    check("kairosd stopped again", stop2 !== null);

    heading("10. SQLite rows (read-only, after kairosd released the database)");
    const db = join(support, "data", "kairos.db");
    const sql = (q, mode = "-column") => spawnSync("/usr/bin/sqlite3", ["-header", mode, `file:${db}?immutable=1`, q], { encoding: "utf8" });
    console.log(sql("SELECT substr(id,1,13) AS workspace, state, substr(branch,1,30) AS branch, substr(trash_path, length(trash_path)-40) AS trash FROM workspaces ORDER BY id;").stdout);
    console.log(sql("SELECT kind, phase, step, count(*) AS n FROM operations WHERE kind IN ('cleanup.execute','workspace.cleanup','workspace.purge') GROUP BY kind, phase, step;").stdout);
    console.log(sql("SELECT substr(id,1,13) AS session, state, ended FROM sessions ORDER BY id;").stdout);
    const states = JSON.parse(sql("SELECT state, count(*) AS n FROM workspaces GROUP BY state;", "-json").stdout || "[]");
    check("three workspaces purged (removed at once) and one trashed in SQLite", states.find((s) => s.state === "purged")?.n === 3 && states.find((s) => s.state === "trashed")?.n === 1, JSON.stringify(states));
    const ops = JSON.parse(sql("SELECT kind, phase FROM operations WHERE kind IN ('cleanup.execute','workspace.cleanup');", "-json").stdout || "[]");
    check("every cleanup operation ended applied", ops.length >= 6 && ops.every((o) => o.phase === "applied"), `${ops.length} operations`);
    const ended = JSON.parse(sql("SELECT ended, count(*) AS n FROM sessions GROUP BY ended;", "-json").stdout || "[]");
    check("sessions of retired workspaces end workspace_trashed", (ended.find((e) => e.ended === "workspace_trashed")?.n ?? 0) >= 3, JSON.stringify(ended));
  } finally {
    heading("11. Clean up");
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
    console.error(`cleanup QA stopped: ${error.message}`);
    process.exit(1);
  });
}
