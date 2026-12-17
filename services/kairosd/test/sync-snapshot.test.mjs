// KAI-193 L1, R1 B1 and M4 (repros C and E): a paged snapshot sends exactly the rows and tombstones
// of a whole one, whatever the page size, across tables, owned tables' mirrors, and tombstones.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { TestHost, linkPair } from "./sync-helpers.mjs";
import { captureSpecs } from "../dist/sync/registry.js";

async function paged(host, body, maxBytes) {
  const rows = [];
  let after = null;
  for (let i = 0; i < 10_000; i += 1) {
    const page = await host.storage.query("sync.snapshot", { ...body, after, max_bytes: maxBytes });
    rows.push(...page.rows);
    after = page.next;
    if (after === null) return rows;
  }
  throw new Error("snapshot never ended");
}
const keys = (rows) => rows.map((r) => `${r.table}|${r.row_id}|${r.origin_host_id}|${r.deleted_hlc === null ? "row" : "tomb"}`).sort();

test("R1 B1 (repro C): a page break never skips rows of the next table", async () => {
  const base = { ms: 1_900_000_000_000 };
  const a = await TestHost.create({ label: "MacBook", clock: () => base.ms });
  try {
    const p = a.command("project.create", { name: "Snap", task_prefix: "SNP" });
    const tasks = [];
    for (let i = 0; i < 5; i += 1) {
      base.ms += 1000;
      tasks.push(a.createTask(p.project_id, `t${i}`).task_id);
    }
    base.ms += 1000;
    const late = a.command("project.create", { name: "Later", task_prefix: "LAT" });
    assert.ok(late.project_id > tasks[4], "the later project's id sorts above every task id");
    const body = { projects: [p.project_id], catalog: true, specs: captureSpecs() };
    const whole = await a.storage.query("sync.snapshot", { ...body, max_bytes: 10_000_000 });
    assert.equal(whole.rows.filter((r) => r.table === "tasks").length, 5);
    assert.deepEqual(keys(await paged(a, body, 400)), keys(whole.rows));
  } finally {
    await a.close();
  }
});

test("R1 M4 (repro E): tombstones of a table whose rows span pages are sent", async () => {
  const a = await TestHost.create({ label: "MacBook" });
  try {
    const p = a.command("project.create", { name: "Tomb", task_prefix: "TMB" });
    const ins = a.db.prepare("INSERT INTO library_links (id, project_id, target_kind, target, label, link_type, position, producer_kind, created_at) VALUES (?, ?, 'url', 'https://x', 'x', 'ref', ?, 'user', 1)");
    const ids = [];
    for (let i = 1; i <= 6; i += 1) {
      const id = randomUUID();
      ids.push(id);
      ins.run(id, p.project_id, i);
    }
    a.db.prepare("DELETE FROM library_links WHERE id = ?").run(ids[0]);
    const body = { projects: [p.project_id], catalog: false, specs: captureSpecs() };
    const whole = await a.storage.query("sync.snapshot", { ...body, max_bytes: 10_000_000 });
    assert.equal(whole.rows.filter((r) => r.deleted_hlc !== null).length, 1);
    assert.deepEqual(keys(await paged(a, body, 700)), keys(whole.rows));
  } finally {
    await a.close();
  }
});

test("R1 B1/M4: at every page size a paged snapshot equals the whole one (tables, mirrors, tombstones)", { timeout: 120_000 }, async () => {
  const a = await TestHost.create({ label: "MacBook" });
  const b = await TestHost.create({ label: "Mac Mini" });
  const fixtures = await import("./fixtures/identity-handlers.mjs");
  for (const h of [a, b]) h.writer.register({ handlers: { "session.create": fixtures.handlers["session.create"] } });
  try {
    const p = a.createProject("Kairos");
    const q = a.createProject("Other");
    const tasks = [];
    for (let i = 0; i < 12; i += 1) tasks.push(a.createTask(i % 3 === 0 ? q.project_id : p.project_id, `task ${i} ${"x".repeat(i * 15)}`).task_id);
    for (const id of tasks.slice(0, 3)) a.db.prepare("DELETE FROM tasks WHERE id = ?").run(id);
    a.command("project.add_repository", { project_id: p.project_id, repository: { machine_id: "machine-a", common_dir: "/repos/k/.git", primary_path: "/repos/k" } });
    a.command("session.create", { task_id: tasks[4], agent_id: null, provider: "codex", title: "on A" });
    // B owns agents in the project too, so A's snapshot carries mirror rows (owned by B).
    const link = linkPair(a, b);
    await link.connect();
    await b.engine.addProject(p.project_id);
    b.command("project.add_repository", { project_id: p.project_id, repository: { machine_id: "machine-b", common_dir: "/repos/k2/.git", primary_path: "/repos/k2" } });
    b.command("session.create", { task_id: tasks[5], agent_id: null, provider: "claude", title: "on B" });
    await b.engine.syncNow();
    await a.engine.syncNow();
    const body = { projects: [p.project_id, q.project_id], catalog: true, specs: captureSpecs() };
    const whole = await a.storage.query("sync.snapshot", { ...body, max_bytes: 10_000_000 });
    assert.ok(whole.rows.some((r) => r.origin_host_id === b.hostId && r.table === "agents"), "mirror rows present");
    assert.ok(whole.rows.some((r) => r.deleted_hlc !== null), "tombstones present");
    const expected = keys(whole.rows);
    for (let size = 200; size <= 4000; size += 97) assert.deepEqual(keys(await paged(a, body, size)), expected, `page size ${size}`);
    link.cut();
  } finally {
    await a.close();
    await b.close();
  }
});

test("R1 M3: a snapshot row that cannot merge yet is parked in sync_pending_rows and merges once its parent arrives", async () => {
  const a = await TestHost.create({ label: "MacBook" });
  const b = await TestHost.create({ label: "Mac Mini" });
  try {
    const p = a.createProject("Kairos");
    const t = a.createTask(p.project_id, "child first");
    const whole = await a.storage.query("sync.snapshot", { projects: [p.project_id], catalog: true, specs: captureSpecs(), max_bytes: 10_000_000 });
    await b.storage.apply("sync.subscribe", { project_id: p.project_id, needs_snapshot: false });
    // The task arrives before its project (as across pages or a partial resnapshot).
    const taskRow = whole.rows.find((r) => r.table === "tasks" && r.row_id === t.task_id);
    const projectRow = whole.rows.find((r) => r.table === "projects" && r.row_id === p.project_id);
    const first = (await b.storage.apply("sync.merge_snapshot", { rows: [taskRow] })).result;
    assert.equal(first.parked, 1);
    assert.equal(b.task(t.task_id), undefined);
    assert.equal(b.db.prepare("SELECT count(*) AS n FROM sync_pending_rows").get().n, 1, "parked, not dropped");
    const second = (await b.storage.apply("sync.merge_snapshot", { rows: [projectRow] })).result;
    assert.equal(second.unparked, 1);
    assert.equal(b.task(t.task_id).title, "child first");
    assert.equal(b.db.prepare("SELECT count(*) AS n FROM sync_pending_rows").get().n, 0);
  } finally {
    await a.close();
    await b.close();
  }
});
