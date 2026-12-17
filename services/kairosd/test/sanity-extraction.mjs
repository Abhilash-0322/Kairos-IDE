// KAI-240 sanity run (not part of the suite): a throwaway kairosd with its own support folder and a
// REAL model. Messages arrive through the agent's hook, as typed ones do; the check reads the data
// files that later agents receive. Usage: node sanity-extraction.mjs [claude|codex]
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

const provider = process.argv[2] ?? "claude";
const files = { user: join(support, "user", "data.md"), project: join(support, "projects", task.project_id, "data.md"), task: join(support, "tasks", task.key.toUpperCase(), "data.md") };
const facts = () => Object.entries(files).flatMap(([scope, file]) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((l) => l.startsWith("- ")).map((l) => `${scope}: ${l.slice(2)}`) : []));
const hook = (prompt) => new Promise((resolve) => {
  const child = spawn(process.execPath, [CODEX_HOOK_CLIENT_SOURCE, "--socket", socketPath(support), "--token", hookToken, "--session", session.session_id, "--epoch", String(session.runtime_epoch)], { stdio: ["pipe", "pipe", "pipe"] });
  child.on("close", resolve);
  child.stdin.end(JSON.stringify({ session_id: "54a538f7-5b77-4a41-b394-84331b887ded", transcript_path: "/x", cwd: "/w", prompt_id: uuid(), permission_mode: "default", hook_event_name: "UserPromptSubmit", prompt }));
});
/** Types one message and returns the facts it added. */
async function say(prompt) {
  const before = facts(), seen = ev("core.extraction").length;
  assert.equal(await hook(prompt), 0);
  await waitFor(() => ev("core.extraction").length > seen, `extraction of: ${prompt}`);
  const last = ev("core.extraction").at(-1);
  assert.deepEqual([last.outcome, last.provider], ["ok", provider], JSON.stringify(last));
  const added = facts().filter((f) => !before.includes(f));
  console.log(`${prompt}\n    ${added.join(" | ") || "nothing saved"}${last.inbox_reasons.length ? ` (held: ${last.inbox_reasons.join("; ")})` : ""}`);
  return added;
}

try {
  await call("settings.update", { command_id: uuid(), changes: { "extraction.provider": provider, "activity.enabled": false, "development.steward": false } });
  for (const once of ['Reply only "two".', "Answer in one word.", "Keep this answer under 50 words.", "Reply in French this time.", "Just say done when it is finished.", "Don't run the tests now.", "Show me only the diff."]) assert.deepEqual(await say(once), [], once);
  for (const [scope, word, prompt] of [["project", /tabs/, "In this project, always use tabs for indentation."], ["task", /PDF/, "For this task, I want the report as a PDF, not a web page."], ["user", /plain/, "Across all my projects, always explain things in plain language."], ["project", /lint/, 'Reply only "ok". In this project, always run the linter before committing.']]) {
    const added = await say(prompt);
    assert.equal(added.length, 1, prompt);
    assert.ok(added[0].startsWith(`${scope}: `) && word.test(added[0]), added[0]);
  }
  console.log(`PASS (${provider}); support folder ${support}`);
} finally {
  desk.close();
  daemon.stop();
  await daemon.stopped;
  pending.cleanup();
}
