// KAI-103 sanity run (not part of the suite): a throwaway kairosd with the REAL installed claude CLI
// as the core agents' model. Desktop-role prompt.record names a task and agent and extracts facts;
// the real hook client then reports a Claude-shaped UserPromptSubmit for a generic agent; the
// settings toggle turns extraction off. Prints evidence; exits non-zero on a failed check.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ksp } from "@kairos/ksp";
import { DOMAIN_HANDLER_MODULE } from "@kairos/domain";
import { openStorage } from "@kairos/storage";
import { startDaemon } from "../dist/daemon.js";
import { client, socketPath } from "./helpers.mjs";
import { meta, TEST_MODULE } from "./identity-helpers.mjs";
import { seedIdentityStore } from "./identity-store.mjs";
import { migrationsWithPending } from "./migrations-pending.mjs";
import { CODEX_HOOK_CLIENT_SOURCE } from "@kairos/providers";

const pending = migrationsWithPending();
const support = mkdtempSync(join(tmpdir(), "kairos-sanity-"));
const seed = await seedIdentityStore(support, { tasks: 2 });
const task = seed.tasks[0];
const lock = { path: join(support, "run", "kairosd.lock"), acquiredAt: Date.now() };
// A running generic (Claude) agent on the task, as a launch through the generic adapter leaves it.
const storage = await openStorage({ supportDir: support, lock, appVersion: "sanity", handlerModules: [DOMAIN_HANDLER_MODULE, TEST_MODULE], migrationsDir: pending.dir });
const args = { task_id: task.task_id, agent_id: null, provider: "generic" };
const session = (await storage.command("session.create", args, meta("session.create", args))).result;
for (const kind of ["spawn_sent", "host_running"]) await storage.apply("session.apply_trigger", { session_id: session.session_id, runtime_epoch: session.runtime_epoch, trigger: { kind }, pid: 4242 });
await storage.close();

const traces = [];
const hookToken = randomBytes(32).toString("hex");
const tokens = new Map([[createHash("sha256").update(hookToken).digest("hex"), { kind: "hook", task_id: task.task_id, agent_id: session.agent_id, session_id: session.session_id, runtime_epoch: session.runtime_epoch }]]);
const daemon = await startDaemon({ support, supportOverridden: true, version: "sanity", strictKsp: true, testNoContextWatch: true, migrationsDir: pending.dir,
  runtimeTokens: { runtimeToken: (hash) => tokens.get(hash) ?? null }, echo: (line) => traces.push(JSON.parse(line)) });
const token = client.readToken(support);
for (const deadline = Date.now() + 15_000; ;) {
  try { (await client.waitForReady(socketPath(support), token, { deadlineMs: 2_000 })).client.close(); break; } catch (e) { if (Date.now() > deadline) throw e; }
}
const desk = await ksp.KspClient.connect(socketPath(support), { strict: true });
assert.equal((await desk.hello({ token, role: "desktop", capabilities: [] })).ok, true);
const call = async (type, body) => { const r = await desk.request(type, body); if (!r.ok) throw new Error(`${type}: ${JSON.stringify(r.error)}`); return r.body; };
const uuid = () => { const b = randomBytes(16); const t = Date.now(); for (let i = 5; i >= 0; i--) b[i] = Math.floor(t / 256 ** (5 - i)) % 256; b[6] = (b[6] & 15) | 0x70; b[8] = (b[8] & 63) | 0x80; const h = b.toString("hex"); return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`; };
const waitFor = async (pred, what, ms = 120_000) => { const end = Date.now() + ms; while (!pred()) { if (Date.now() > end) throw new Error(`timed out: ${what}`); await new Promise((r) => setTimeout(r, 250)); } };
const ev = (name) => traces.filter((l) => l.event === name);
const show = (label, value) => console.log(`\n== ${label}\n${typeof value === "string" ? value : JSON.stringify(value, null, 2)}`);

try {
  show("settings.get (defaults)", await call("settings.get", {}));
  const prompt = "Fix the flaky login test in the auth module. For every task in this project, always end your replies with a one-line summary. I also need to decide later whether we switch to passkeys, but not now.";
  const t0 = Date.now();
  show("prompt.record response", await call("prompt.record", { command_id: uuid(), task_id: task.task_id, agent_id: session.agent_id, prompt, task_created: true, name_task: ["title", "summary", "priority"], name_agent: ["title", "description"] }));
  await waitFor(() => ev("core.naming").length >= 1 && ev("core.extraction").length >= 1, "naming and extraction");
  show(`core.naming + core.extraction traces (${Date.now() - t0} ms)`, [...ev("core.naming"), ...ev("core.extraction")]);
  const after = (await call("task.get", { task_id: task.task_id })).task;
  show("task after naming", { before: { title: task.title, summary: task.summary ?? null }, after: { key: after.key, title: after.title, summary: after.summary, priority: after.priority } });
  const agent = (await call("agent.get", { agent_id: session.agent_id })).agent;
  show("agent after naming", { title: agent.title, description: agent.description });
  assert.equal(ev("core.naming")[0].outcome, "ok");
  assert.notEqual(after.title, task.title, "the model renamed the task");
  assert.ok(after.summary, "the model wrote a summary");
  assert.ok(agent.title && agent.description, "the model named the agent");
  assert.equal(ev("core.extraction")[0].outcome, "ok");
  const projectData = join(support, "projects", task.project_id, "data.md");
  show("project data.md", existsSync(projectData) ? readFileSync(projectData, "utf8") : "(missing)");
  const tasks = await call("task.list", { project_id: task.project_id, limit: 50 });
  show("tasks in project", tasks.tasks.map((t) => `${t.key} | ${t.status} | ${t.title} — ${t.summary ?? ""}`));
  assert.ok(ev("core.extraction")[0].accepted >= 1, "at least one durable fact accepted");

  // The real hook client, fed the payload shape Claude Code sends (captured from claude 2.1.332).
  const typed = "Also, in this project always run the linter before you commit.";
  const payload = { session_id: "54a538f7-5b77-4a41-b394-84331b887ded", transcript_path: "/x", cwd: "/w", prompt_id: "p", permission_mode: "default", hook_event_name: "UserPromptSubmit", prompt: typed };
  const runHook = (body) => new Promise((resolve) => {
    const child = spawn(process.execPath, [CODEX_HOOK_CLIENT_SOURCE, "--socket", socketPath(support), "--token", hookToken, "--session", session.session_id, "--epoch", String(session.runtime_epoch)], { stdio: ["pipe", "pipe", "pipe"] });
    child.on("close", (code) => resolve(code));
    child.stdin.end(JSON.stringify(body));
  });
  assert.equal(await runHook(payload), 0);
  await waitFor(() => ev("core.extraction").length >= 2, "hooked prompt extraction");
  show("hooked prompt extraction trace", ev("core.extraction")[1]);
  show("project data.md after hook", readFileSync(projectData, "utf8"));

  show("settings.update capture.enabled=false", await call("settings.update", { command_id: uuid(), changes: { "capture.enabled": false } }));
  assert.equal(await runHook({ ...payload, prompt: "Always use tabs for indentation in this project." }), 0);
  await waitFor(() => ev("core.extraction").length >= 3, "skipped extraction");
  show("extraction with the setting off", ev("core.extraction")[2]);
  assert.equal(ev("core.extraction")[2].outcome, "skipped");
  show("tasks/<KEY>/prompts.md", readFileSync(join(support, "tasks", after.key.toUpperCase(), "prompts.md"), "utf8"));
  show("prompt text in traces?", JSON.stringify(traces).includes("passkeys") ? "LEAKED" : "no");
  console.log("\nSANITY PASS");
} finally {
  desk.close();
  daemon.stop();
  await daemon.stopped;
  pending.cleanup();
}
