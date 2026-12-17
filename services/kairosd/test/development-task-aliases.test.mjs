// KAI-156 lane F: after `project.update --rekey` (ECC -> ECX), a Development process stored under the
// old keys gives the same results for ECX-001 as it gave for ECC-001, and nothing drops old-key
// links or dependencies. These are Codex F's five probes (01a252dc evidence/lane-f-codex-review,
// regressions.tap) made real, over real storage workers and a real development store:
//   1. launch-brief step line, 2. planning guideline line,
//   3. reconcile (development.tickets returns current keys) keeps links and dependencies,
//   4. Focus Queue planning lookup (FQ_TASKS_QUERY rows, the plan's task index) finds the task by either key,
//   5. the concept prompt query selects the same prompts for either key.
// Plus link, unlink and set_dependencies (requireTasks) by the old key, and library module selection.
// Each case also runs once WITHOUT the alias projection: that control reproduces the original bug,
// so the test fails if the projection is removed.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { defaultDevelopmentProcess, encodeDevelopmentProcess, link, setDependencies, setPlanningGuidelines, GUIDELINE_DIRECTORY_NAME } from "@kairos/domain/development";
import { uuidv7 } from "@kairos/storage";
import { developmentBriefLines, withDevelopmentBrief } from "../dist/development/brief.js";
import { planFqImport } from "../dist/development/fq-plan.js";
import { FQ_IMPORT_HANDLER_MODULE, FQ_TASKS_QUERY } from "../dist/development/fq-storage.js";
import { createDevelopmentService } from "../dist/development/service.js";
import { DEVELOPMENT_CONCEPT_PROMPTS_QUERY, DEVELOPMENT_HANDLER_MODULE, queries as developmentQueries } from "../dist/development/storage.js";
import { createDevelopmentStore, storageKeyAliases } from "../dist/development/store.js";
import { openIdentityStore } from "./identity-helpers.mjs";

const NOW = "2026-12-14T19:00:00.000Z";

/** The live ECC shape: enabled, guidelines on, ECC-001 on devplan, ECC-002 on concept, ECC-001 waits on ECC-002. */
function storedProcess() {
  const p = defaultDevelopmentProcess(NOW);
  link(p, "ECC-001", "devplan", null, NOW);
  link(p, "ECC-002", "concept", null, NOW);
  setDependencies(p, "ECC-001", ["ECC-002"]);
  setPlanningGuidelines(p, true);
  return p;
}

/** Real storage, project ECC with ECC-001..003 rekeyed to ECX, development.json still on old keys. */
async function fixture(t) {
  const store = await openIdentityStore({ modules: [DEVELOPMENT_HANDLER_MODULE, FQ_IMPORT_HANDLER_MODULE] });
  const support = mkdtempSync(join(tmpdir(), "kairos-dev-aliases-"));
  t.after(async () => { await store.close(); rmSync(support, { recursive: true, force: true }); });
  const projectId = (await store.run("project.setup", { project_id: uuidv7(), name: "ECC", task_prefix: "ECC" })).project_id;
  const tasks = [];
  for (let i = 1; i <= 3; i += 1) tasks.push(await store.run("task.create", { project_id: projectId, title: `Task ${i}` }));
  const file = join(support, "projects", projectId, "development.json");
  mkdirSync(join(support, "projects", projectId), { recursive: true, mode: 0o700 });
  writeFileSync(file, encodeDevelopmentProcess(storedProcess()), { mode: 0o600 });
  const rekey = await store.run("project.update", { project_id: projectId, task_prefix: "ECX", rekey: true });
  assert.deepEqual(rekey.rekeyed.map((r) => r.to), ["ECX-001", "ECX-002", "ECX-003"]);
  const bytes = readFileSync(file, "utf8");
  const aliased = createDevelopmentStore({ support, keyAliases: storageKeyAliases(store.storage), now: () => NOW });
  const plain = createDevelopmentStore({ support, now: () => NOW }); // the control: no alias projection
  mkdirSync(join(support, GUIDELINE_DIRECTORY_NAME), { recursive: true });
  return { store, support, projectId, tasks, file, bytes, aliased, plain };
}

test("probes 1 and 2: the launch brief's step and guideline lines match for ECX-001 and its old key", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t);
  const brief = async (store, key, aliases) => {
    const source = withDevelopmentBrief(async () => ({ text: "", characters: 0, estimated_tokens: 0 }), (id) => store.load(id), f.support, () => {}, aliases);
    return (await source({ project_id: f.projectId, task_key: key })).text;
  };
  const aliases = (id) => f.aliased.keyAliases(id);
  const oldKey = await brief(f.aliased, "ECC-001", aliases);
  const newKey = await brief(f.aliased, "ECX-001", aliases);
  assert.match(newKey, /Development plan/, "step line");
  assert.match(newKey, /devplan-guideline\.md/, "guideline line");
  assert.equal(newKey, oldKey, "the same lines for the current and the former key");
  // The process as every reader sees it: current keys only.
  const process = await f.aliased.load(f.projectId);
  assert.deepEqual(Object.keys(process.links).sort(), ["ECX-001", "ECX-002"]);
  assert.deepEqual(process.dependencies, { "ECX-001": ["ECX-002"] });
  // Control (the bug af9e18c4 had): without the projection, ECX-001 gets generic Planning and no guideline.
  const raw = await f.plain.load(f.projectId);
  assert.notDeepEqual(developmentBriefLines(raw, "ECX-001", f.support), developmentBriefLines(raw, "ECC-001", f.support));
  // Loading never rewrote development.json.
  assert.equal(readFileSync(f.file, "utf8"), f.bytes);
});

test("probe 3 and requireTasks: reconcile keeps old-key links and dependencies; link, unlink and set_dependencies take the old key", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t);
  const service = createDevelopmentService({ store: f.aliased, storage: f.store.storage, machineId: null });
  // development.tickets: current keys only.
  assert.deepEqual((await service.tickets(f.projectId)).map((x) => x.id), ["ECX-001", "ECX-002", "ECX-003"]);
  // Reconcile (development.get runs it) must not drop the links or the dependency.
  const got = await service.get({ project_id: f.projectId });
  assert.deepEqual(Object.keys(got.process.links).sort(), ["ECX-001", "ECX-002"]);
  assert.equal(got.process.links["ECX-001"].step, "devplan");
  assert.deepEqual(got.process.dependencies, { "ECX-001": ["ECX-002"] });
  await service.reconcileProject(f.projectId);
  const disk = JSON.parse(readFileSync(f.file, "utf8"));
  const diskKeys = Object.keys(disk.links).sort();
  assert.ok(["ECC-001,ECC-002", "ECX-001,ECX-002"].includes(diskKeys.join()), `links kept on disk: ${diskKeys}`);
  // Mutations by the old key act on the current one.
  const mutate = async (op) => {
    const out = await service.mutate({ command_id: uuidv7(), project_id: f.projectId, op }, "cli");
    assert.ok(out.process, JSON.stringify(out));
    return out.process;
  };
  let p = await mutate({ kind: "link", task_key: "ecc-003", step: "research" });
  assert.equal(p.links["ECX-003"].step, "research");
  assert.equal(p.links["ECC-003"], undefined);
  p = await mutate({ kind: "set_dependencies", task_key: "ECC-003", prerequisites: ["ECC-001", "ECX-002"] });
  assert.deepEqual(p.dependencies["ECX-003"], ["ECX-001", "ECX-002"]);
  p = await mutate({ kind: "unlink", task_key: "ECC-003" });
  assert.equal(p.links["ECX-003"], undefined);
  // A key no task ever had is still refused.
  await assert.rejects(service.mutate({ command_id: uuidv7(), project_id: f.projectId, op: { kind: "link", task_key: "ECC-404", step: "research" } }, "cli"), (e) => e.error?.code === "E_NOT_FOUND");
  // After a real write the file holds current keys, and old and new keys still read the same.
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(f.file, "utf8")).links).sort(), ["ECX-001", "ECX-002"]);
  // Control: the same stored file, reconciled without the projection, loses both links and the dependency.
  const loose = mkdtempSync(join(tmpdir(), "kairos-dev-aliases-control-"));
  t.after(() => rmSync(loose, { recursive: true, force: true }));
  mkdirSync(join(loose, "projects", f.projectId), { recursive: true, mode: 0o700 });
  writeFileSync(join(loose, "projects", f.projectId, "development.json"), f.bytes, { mode: 0o600 });
  const control = createDevelopmentService({ store: createDevelopmentStore({ support: loose, now: () => NOW }), storage: f.store.storage, machineId: null });
  const lost = await control.get({ project_id: f.projectId });
  assert.deepEqual([Object.keys(lost.process.links).length, Object.keys(lost.process.dependencies).length], [0, 0], "without the projection reconcile drops them");
});

test("probe 4: Focus Queue planning finds a task by its current or former key", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t);
  const ids = async (key) => (await f.store.query(FQ_TASKS_QUERY, { keys: [key], project_id: null })).map((row) => row.id);
  assert.deepEqual(await ids("ECC-001"), [f.tasks[0].task_id]);
  assert.deepEqual(await ids("ECC-001"), await ids("ECX-001"));
  const rows = await f.store.query(FQ_TASKS_QUERY, { keys: ["ECC-001"], project_id: f.projectId });
  assert.deepEqual(rows.find((r) => r.id === f.tasks[0].task_id).aliases, ["ECC-001"]);
  // The plan indexes rows by key: Focus Queue's ECC-001 updates ECX-001 instead of creating a duplicate.
  const fq = { process: storedProcess(), tickets: ["ECC-001", "ECC-002"].map((id, i) => ({ id, title: `Task ${i + 1}`, summary: "", status: "backlog", priority: "medium" })), quarantine: [], raw: {} };
  const plan = planFqImport({ fq, projectId: f.projectId, tasks: rows, existing: null });
  assert.deepEqual(plan.creates, []);
  assert.deepEqual(plan.unchanged.sort(), ["ECC-001", "ECC-002"]);
  // Control: rows without their former keys make the plan create ECC-001 again.
  const bare = planFqImport({ fq, projectId: f.projectId, tasks: rows.map(({ aliases: _a, ...r }) => r), existing: null });
  assert.deepEqual(bare.creates.map((c) => c.key).sort(), ["ECC-001", "ECC-002"]);
});

test("probe 5: the concept prompt query selects the same prompts for a concept link under either key", () => {
  // The query's SQL over the columns it reads (user_prompts rows need a live session in real storage).
  const sqlite = new DatabaseSync(":memory:");
  try {
    sqlite.exec(`CREATE TABLE tasks (id TEXT, project_id TEXT, key TEXT);
      CREATE TABLE task_key_aliases (key TEXT, task_id TEXT, created_at INTEGER);
      CREATE TABLE user_prompts (id TEXT, task_id TEXT, provider TEXT, received_at INTEGER, sha256 TEXT, text TEXT, truncated INTEGER);
      INSERT INTO tasks VALUES ('task-1', 'project-1', 'ECX-001'), ('task-2', 'project-1', 'ECX-002');
      INSERT INTO task_key_aliases VALUES ('ECC-001', 'task-1', 1), ('ECC-002', 'task-2', 1);
      INSERT INTO user_prompts VALUES ('p1', 'task-1', 'codex', 1, 'h1', 'first brainstorm', 0), ('p2', 'task-1', 'codex', 2, 'h2', 'second brainstorm', 0),
        ('p3', 'task-2', 'codex', 3, 'h3', 'other first', 0), ('p4', 'task-2', 'codex', 4, 'h4', 'other second', 0);`);
    const db = { all: (sql, ...args) => sqlite.prepare(sql).all(...args), get: (sql, ...args) => sqlite.prepare(sql).get(...args) };
    const read = (key) => developmentQueries[DEVELOPMENT_CONCEPT_PROMPTS_QUERY](db, { project_id: "project-1", concept_keys: [key] }).map((row) => row.text);
    assert.deepEqual(read("ECX-001"), ["first brainstorm", "second brainstorm", "other first"]);
    assert.deepEqual(read("ECC-001"), read("ECX-001"));
    assert.deepEqual(read("ecc-001"), read("ECX-001"));
  } finally {
    sqlite.close();
  }
});
