import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
// KAI-193 R1 → L1 (B3 keeper gap), adopted with an L1 continuation: a peer counts as keeping a
// project only once its hello lists it as complete.
import { TestHost, linkPair } from "./sync-helpers.mjs";
test("B3 gap: a peer that subscribed but has not received the snapshot counts as keeper", async () => {
  const a = await TestHost.create({ label: "MacBook" });
  const b = await TestHost.create({ label: "Mac Mini" });
  try {
    // A's existing project from before 0024 (no log entries).
    const pid = randomUUID();
    a.capture.suppress(() => {
      a.db.prepare("INSERT INTO projects (id, name, created_at, task_prefix) VALUES (?, 'Old', 1700000000000, 'OLD')").run(pid);
      a.db.prepare("INSERT INTO sync_subscriptions (project_id, subscribed_at) VALUES (?, 1)").run(pid);
      a.db.prepare("INSERT INTO tasks (id, project_id, key, title, status, order_key, created_at, updated_at) VALUES (?, ?, 'OLD-001', 'only copy', 'todo', 'a', 1700000000000, 1700000000000)").run(randomUUID(), pid);
    });
    await a.storage.apply("sync.baseline", {});
    a.trust(b); b.trust(a);
    const link = linkPair(a, b);
    await link.connect();
    link.cut();
    // B asks to keep the project while apart: subscribed, snapshot still waiting.
    await b.engine.addProject(pid);
    const waiting = b.db.prepare("SELECT needs_snapshot FROM sync_subscriptions WHERE project_id = ?").get(pid);
    // B's hello reaches A (e.g. the link comes up and drops before B's snapshot request).
    await a.engine.serveHello(await b.engine.helloBody(), b.hostId);
    let refused = null;
    try { await a.engine.removeProject(pid); } catch (e) { refused = e.message; }
    const left = (h) => h.db.prepare("SELECT count(*) n FROM tasks WHERE project_id = ?").get(pid).n;
    console.log("B needs_snapshot", waiting?.needs_snapshot, "A remove refused:", refused, "tasks A", left(a), "B", left(b));
    assert.notEqual(refused, null, "A must refuse: B has no copy of A's pre-0024 rows yet");
    // L1: once B's snapshot is done and its hello says so, B is a keeper and A may remove.
    const again = linkPair(a, b);
    await again.connect();
    await b.engine.syncNow();
    await a.engine.syncNow();
    assert.equal(left(b), 1, "B now holds the pre-0024 task");
    await a.engine.removeProject(pid);
    assert.equal(left(a), 0);
    again.cut();
  } finally { await a.close(); await b.close(); }
});
