// KAI-193 L1, R1 M9: only parked rows whose blocker may have cleared are retried, at most a bounded
// number per batch, least-tried and newest first, so parks that never clear never starve newer ones.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { TestHost } from "./sync-helpers.mjs";

const origin = "01a00000-0000-7000-8000-0000000000cc";

test("R1 M9: 600 parks that never clear do not starve a newer park whose parent arrives, and are not retried", async () => {
  const a = await TestHost.create({ label: "MacBook" });
  try {
    const p = a.command("project.create", { name: "Retry", task_prefix: "RTY" });
    const at = Date.now();
    let seq = 0;
    const link = (taskId, position) => {
      seq += 1;
      return {
        origin_host_id: origin, origin_seq: seq, hlc: `${at + seq}-000000-${origin}`, table: "library_links", row_id: randomUUID(), op: "upsert", project_id: p.project_id, schema_version: 28,
        fields: { project_id: p.project_id, module_id: null, origin_task_id: taskId, target_kind: "url", target: `https://x/${seq}`, label: `l${seq}`, link_type: "reference", position, producer_kind: "user", producer_id: null, created_at: at, removed_at: null },
      };
    };
    // 600 links whose task never arrives.
    const stuck = Array.from({ length: 600 }, (_, i) => link(randomUUID(), i + 1));
    await a.engine.servePush({ host_id: origin, changes: stuck.slice(0, 300) });
    await a.engine.servePush({ host_id: origin, changes: stuck.slice(300) });
    // A newer link whose task appears later.
    const task = a.createTask(p.project_id, "parent");
    a.capture.suppress(() => a.db.prepare("DELETE FROM tasks WHERE id = ?").run(task.task_id));
    const later = link(task.task_id, 1000);
    await a.engine.servePush({ host_id: origin, changes: [later] });
    assert.equal(a.db.prepare("SELECT count(*) AS n FROM sync_pending WHERE reason = 'parent'").get().n, 601);
    // The parent arrives (restored here); any next batch retries the newer park.
    a.capture.suppress(() => a.db.prepare("INSERT INTO tasks (id, project_id, key, title, status, order_key, created_at, updated_at) VALUES (?, ?, 'RTY-009', 'parent', 'todo', 'z', ?, ?)").run(task.task_id, p.project_id, at, at));
    await a.engine.servePush({ host_id: origin, changes: [link(randomUUID(), 1001)] });
    assert.ok(a.db.prepare("SELECT 1 FROM library_links WHERE id = ?").get(later.row_id), "the newer park applied");
    // The stuck parks were not retried: their blocker never changed.
    const attempts = a.db.prepare("SELECT max(attempts) AS m, count(*) AS n FROM sync_pending").get();
    assert.deepEqual({ ...attempts }, { m: 1, n: 601 });
  } finally {
    await a.close();
  }
});
