// KAI-193 L1, R1 B4 (repro F): a malformed change or snapshot row parks as "invalid", keyed by
// (origin, seq), and never rolls back the batch; a Mac that relays it serves it as invalid too.
import { test } from "node:test";
import assert from "node:assert/strict";
import { TestHost, linkPair } from "./sync-helpers.mjs";

const origin = "01a00000-0000-7000-8000-0000000000bb";

test("R1 B4 (repro F): a change with a non-scalar field parks as invalid; the rest of the batch applies", async () => {
  const a = await TestHost.create({ label: "MacBook" });
  try {
    const p = a.command("project.create", { name: "Poison", task_prefix: "PSN" });
    const t = a.createTask(p.project_id, "x");
    const at = Date.now();
    const hlc = (n) => `${at + n}-000000-${origin}`;
    const good = { origin_host_id: origin, origin_seq: 2, hlc: hlc(2), table: "tasks", row_id: t.task_id, op: "upsert", fields: { summary: "ok" }, project_id: p.project_id, schema_version: 24 };
    const bad = { ...good, origin_seq: 1, hlc: hlc(1), fields: { title: { nested: true } } };
    const out = await a.engine.servePush({ host_id: origin, changes: [bad, good] });
    assert.ok(out !== undefined);
    assert.equal(a.db.prepare("SELECT count(*) AS n FROM sync_changes WHERE origin_host_id = ?").get(origin).n, 2, "both are in the log: it stays contiguous");
    assert.equal(a.task(t.task_id).summary, "ok", "the good change applied");
    assert.equal(a.task(t.task_id).title, "x");
    const parked = a.db.prepare("SELECT origin_host_id, origin_seq, reason, detail FROM sync_pending").all().map((r) => ({ ...r }));
    assert.deepEqual(parked, [{ origin_host_id: origin, origin_seq: 1, reason: "invalid", detail: "tasks.title is a object where a scalar belongs" }]);
    // A later batch does not retry it, and does not fail.
    await a.engine.servePush({ host_id: origin, changes: [{ ...good, origin_seq: 3, hlc: hlc(3), fields: { summary: "later" } }] });
    assert.equal(a.task(t.task_id).summary, "later");
    assert.equal(a.db.prepare("SELECT attempts FROM sync_pending WHERE origin_seq = 1").get().attempts, 1);
  } finally {
    await a.close();
  }
});

test("R1 B4: every malformed shape parks as invalid, one batch, nothing rolled back", async () => {
  const a = await TestHost.create({ label: "MacBook" });
  try {
    const p = a.command("project.create", { name: "Poison", task_prefix: "PSN" });
    const t = a.createTask(p.project_id, "x");
    const at = Date.now();
    const base = { origin_host_id: origin, hlc: "", table: "tasks", row_id: t.task_id, op: "upsert", fields: { summary: "s" }, project_id: p.project_id, schema_version: 24 };
    const shapes = [
      { fields: { title: ["a"] } },
      { fields: { created_at: "high" } },
      { fields: { title: 5 } },
      { hlc: "yesterday" },
      { op: "merge" },
      { row_id: "" },
      { row_id: 7 },
      { fields: null },
      { project_id: 12 },
      { table: "project_repositories", row_id: "not json", fields: {} },
    ];
    const changes = shapes.map((x, i) => ({ ...base, origin_seq: i + 1, hlc: `${at + i}-000000-${origin}`, ...x }));
    changes.push({ ...base, origin_seq: shapes.length + 1, hlc: `${at + 100}-000000-${origin}`, fields: { summary: "applied" } });
    changes.push({ origin_host_id: { not: "an id" }, origin_seq: 1 }, { ...base, origin_seq: -1 });
    await a.engine.servePush({ host_id: origin, changes });
    const reasons = a.db.prepare("SELECT origin_seq, reason FROM sync_pending ORDER BY origin_seq").all();
    assert.deepEqual(reasons.map((r) => r.reason), shapes.map(() => "invalid"), JSON.stringify(a.db.prepare("SELECT origin_seq, reason, detail FROM sync_pending").all()));
    assert.equal(a.task(t.task_id).summary, "applied");
    assert.equal(a.task(t.task_id).title, "x");
  } finally {
    await a.close();
  }
});

test("R1 B4: a relaying Mac serves an invalid change so the next Mac parks it too, and both keep syncing", async () => {
  const a = await TestHost.create({ label: "MacBook" });
  const b = await TestHost.create({ label: "Mac Mini" });
  try {
    const p = a.command("project.create", { name: "Poison", task_prefix: "PSN" });
    const t = a.createTask(p.project_id, "x");
    const link = linkPair(a, b);
    await link.connect();
    await b.engine.addProject(p.project_id);
    const at = Date.now();
    const bad = { origin_host_id: origin, origin_seq: 1, hlc: `${at}-000000-${origin}`, table: "tasks", row_id: t.task_id, op: "upsert", fields: { title: { nested: true } }, project_id: p.project_id, schema_version: 24 };
    const good = { ...bad, origin_seq: 2, hlc: `${at + 1}-000000-${origin}`, fields: { summary: "relayed" } };
    await a.engine.servePush({ host_id: origin, changes: [bad, good] });
    for (let i = 0; i < 3; i += 1) for (const h of [a, b]) await h.engine.syncNow();
    assert.equal(b.task(t.task_id).summary, "relayed");
    assert.equal(b.task(t.task_id).title, "x");
    assert.deepEqual(b.db.prepare("SELECT origin_seq, reason FROM sync_pending").all().map((r) => ({ ...r })), [{ origin_seq: 1, reason: "invalid" }]);
    const after = a.createTask(p.project_id, "after");
    for (let i = 0; i < 2; i += 1) for (const h of [a, b]) await h.engine.syncNow();
    assert.ok(b.task(after.task_id) !== undefined);
    link.cut();
  } finally {
    await a.close();
    await b.close();
  }
});

test("R1 B4: a malformed snapshot row parks as invalid in sync_pending_rows and is not retried", async () => {
  const a = await TestHost.create({ label: "MacBook" });
  try {
    const p = a.command("project.create", { name: "Poison", task_prefix: "PSN" });
    const t = a.createTask(p.project_id, "x");
    const hlc = `${Date.now()}-000000-${origin}`;
    const row = { table: "tasks", row_id: t.task_id, origin_host_id: origin, created_hlc: hlc, deleted_hlc: null, project_id: p.project_id, fields: { title: { nested: true } }, clocks: { title: hlc } };
    await a.storage.apply("sync.merge_snapshot", { rows: [row, { ...row, row_id: 42 }] });
    assert.deepEqual(a.db.prepare("SELECT reason FROM sync_pending_rows").all().map((r) => r.reason), ["invalid"]);
    await a.storage.apply("sync.retry", {});
    assert.equal(a.db.prepare("SELECT attempts FROM sync_pending_rows").get().attempts, 1);
    assert.equal(a.task(t.task_id).title, "x");
  } finally {
    await a.close();
  }
});
