// KAI-193 L1, R1 minors m1, m3, m4, m5, m6.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { captureSpecs } from "../dist/sync/registry.js";
import { TestHost, linkPair } from "./sync-helpers.mjs";

const fixtures = await import("./fixtures/identity-handlers.mjs");
const origin = "01a00000-0000-7000-8000-0000000000dd";

test("R1 m1: sync.vector_floor raises the floor only for origins whose log stops short of the snapshot", async () => {
  const a = await TestHost.create({ label: "MacBook" });
  try {
    const p = a.command("project.create", { name: "Floor", task_prefix: "FLR" });
    const t = a.createTask(p.project_id, "x");
    const at = Date.now();
    const changes = [1, 2, 3, 4, 5].map((n) => ({ origin_host_id: origin, origin_seq: n, hlc: `${at + n}-000000-${origin}`, table: "tasks", row_id: t.task_id, op: "upsert", fields: { summary: `s${n}` }, project_id: p.project_id, schema_version: 28 }));
    await a.engine.servePush({ host_id: origin, changes });
    const other = "01a00000-0000-7000-8000-0000000000ee";
    await a.storage.apply("sync.vector_floor", { vector: { [origin]: 3, [other]: 7 } });
    const floors = Object.fromEntries(a.db.prepare("SELECT origin_host_id, origin_seq FROM sync_log_floor").all().map((r) => [r.origin_host_id, r.origin_seq]));
    assert.deepEqual(floors, { [other]: 7 }, "a complete log keeps its floor; a missing one moves to the snapshot");
    const vector = await a.storage.query("sync.vector");
    assert.equal(vector[origin], 5);
    assert.equal(vector[other], 7);
  } finally {
    await a.close();
  }
});

test("R1 m3: the poll tick asks a read-only query before taking the writer for sync.fix_keys; it says no unless a key needs work", async () => {
  const a = await TestHost.create({ label: "MacBook" });
  try {
    const p = a.command("project.create", { name: "Keys", task_prefix: "KEY" });
    for (let i = 0; i < 3; i += 1) a.createTask(p.project_id, `t${i}`);
    assert.deepEqual(await a.storage.query("sync.key_work"), { work: false });
    // sync.fix_keys itself returns at once when there is no work.
    assert.deepEqual((await a.storage.apply("sync.fix_keys", {})).result.renamed, []);
    // A provisional key (a duplicate held by another Mac's task) is work.
    const first = a.db.prepare("SELECT * FROM tasks WHERE key = 'KEY-001'").get();
    const spec = captureSpecs().find((x) => x.table === "tasks");
    const fields = Object.fromEntries(spec.fields.filter((f) => f in first).map((f) => [f, first[f]]));
    const hlc = `${Date.now() + 1000}-000000-${origin}`;
    await a.engine.servePush({ host_id: origin, changes: [{ origin_host_id: origin, origin_seq: 1, hlc, table: "tasks", row_id: randomUUID(), op: "upsert", fields: { ...fields, title: "dup from the Mini" }, project_id: p.project_id, schema_version: 28 }] });
    assert.equal(a.db.prepare("SELECT count(*) AS n FROM tasks WHERE canonical_key = 'KEY-001'").get().n, 1, "the later task holds KEY-001 provisionally");
    assert.deepEqual(await a.storage.query("sync.key_work"), { work: true });
  } finally {
    await a.close();
  }
});

test("R1 m4: a snapshot of closed tasks this Mac has no worktree or agent of fires no cleanup", async () => {
  const a = await TestHost.create({ label: "MacBook" });
  const b = await TestHost.create({ label: "Mac Mini" });
  try {
    const p = a.command("project.create", { name: "Mature", task_prefix: "MAT" });
    for (let i = 0; i < 3; i += 1) {
      const t = a.createTask(p.project_id, `done ${i}`);
      a.updateTask(t.task_id, { status: i === 0 ? "cancelled" : "resolved" });
    }
    const link = linkPair(a, b);
    await link.connect();
    await b.engine.addProject(p.project_id);
    assert.equal(b.db.prepare("SELECT count(*) AS n FROM tasks WHERE project_id = ?").get(p.project_id).n, 3);
    assert.deepEqual(b.closed, []);
    link.cut();
  } finally {
    await a.close();
    await b.close();
  }
});

test("R1 m5: a mirrored completion keeps its project, so a relay's snapshot sends it with the project", async () => {
  const a = await TestHost.create({ label: "MacBook" });
  const b = await TestHost.create({ label: "Mac Mini" });
  a.writer.register({ handlers: { "session.create": fixtures.handlers["session.create"] } });
  try {
    const p = a.createProject("Done");
    a.command("project.add_repository", { project_id: p.project_id, repository: { machine_id: "machine-a", common_dir: "/repos/d/.git", primary_path: "/repos/d" } });
    const t = a.createTask(p.project_id, "with a completion");
    const s = a.command("session.create", { task_id: t.task_id, agent_id: null, provider: "codex", title: "Agent" });
    const id = randomUUID();
    a.db.prepare(
      "INSERT INTO completions (id, agent_id, session_id, runtime_id, claimed_outcome, validation_artifacts_json, remaining_risks_json, observed_json, verified, review_state, created_at, updated_at) VALUES (?, ?, ?, 'r', 'done', '[]', '[]', '{}', 1, 'pending', 1, 1)",
    ).run(id, s.agent_id, s.session_id);
    const link = linkPair(a, b);
    await link.connect();
    await b.engine.addProject(p.project_id);
    assert.ok(b.db.prepare("SELECT 1 FROM peer_completions WHERE id = ?").get(id), "mirrored on B");
    const own = await a.storage.query("sync.snapshot", { projects: [p.project_id], catalog: false, specs: captureSpecs() });
    const relayed = await b.storage.query("sync.snapshot", { projects: [p.project_id], catalog: false, specs: captureSpecs() });
    const row = (snap) => snap.rows.find((r) => r.table === "completions" && r.row_id === id);
    assert.equal(row(own)?.project_id, p.project_id);
    assert.equal(row(relayed)?.project_id, p.project_id, "B's snapshot carries A's completion with its project");
    link.cut();
  } finally {
    await a.close();
    await b.close();
  }
});

test("R1 m6: engine.now() is newer than every HLC this Mac applied, and than its log at start", async () => {
  const base = { ms: 1_900_000_000_000 };
  let a = await TestHost.create({ label: "MacBook", clock: () => base.ms });
  try {
    const p = a.command("project.create", { name: "Clock", task_prefix: "CLK" });
    const t = a.createTask(p.project_id, "x");
    const ahead = `${base.ms + 120_000}-000004-${origin}`; // 2 min ahead: applies
    await a.engine.servePush({ host_id: origin, changes: [{ origin_host_id: origin, origin_seq: 1, hlc: ahead, table: "tasks", row_id: t.task_id, op: "upsert", fields: { summary: "from ahead" }, project_id: p.project_id, schema_version: 28 }] });
    assert.equal(a.task(t.task_id).summary, "from ahead");
    assert.ok(a.engine.now() > ahead, "now() passed the applied HLC");
    a = await TestHost.reopen(a);
    assert.ok(a.engine.now() > ahead, "and after a restart, from the log");
  } finally {
    await a.close();
  }
});
