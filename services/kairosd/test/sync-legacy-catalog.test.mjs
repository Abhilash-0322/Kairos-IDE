// KAI-193 R1 → L1, finding N7: projects that predate migration 0024 must reach every peer.
// Rows from before 0024 have no change-log entries (sync.baseline writes only sync_rows), so a
// snapshot is their only path. Two upgraded Macs that link must each see the other's existing
// projects in the catalog, and a later edit of such a project must apply on the peer, not wait in
// sync_pending (today it parks: "NOT NULL constraint failed: projects.created_at").
// Drop into services/kairosd/test/ (it imports ./sync-helpers.mjs). Fails on main at 8c0fdd9d.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { TestHost, linkPair } from "./sync-helpers.mjs";

/** A project as an upgraded Mac holds it: written with capture off, then recorded by sync.baseline. */
function legacyProject(host, prefix) {
  const id = randomUUID();
  host.capture.suppress(() => {
    host.db.prepare("INSERT INTO projects (id, name, created_at, task_prefix) VALUES (?, ?, 1700000000000, ?)").run(id, `old ${prefix}`, prefix);
    host.db.prepare("INSERT INTO sync_subscriptions (project_id, subscribed_at) VALUES (?, 1700000000000)").run(id);
  });
  return id;
}

const has = (host, id) => host.db.prepare("SELECT 1 FROM projects WHERE id = ?").get(id) !== undefined;
const parked = (host) => host.db.prepare("SELECT reason, detail FROM sync_pending").all();

test("N7: two upgraded Macs exchange the projects they had before 0024, and later edits of them apply", async () => {
  const a = await TestHost.create({ label: "MacBook" });
  const b = await TestHost.create({ label: "Mac Mini" });
  try {
    const fromA = legacyProject(a, "OLDA");
    const fromB = legacyProject(b, "OLDB");
    await a.storage.apply("sync.baseline", {});
    await b.storage.apply("sync.baseline", {});
    const link = linkPair(a, b);
    await link.connect();
    await a.engine.syncNow();
    await b.engine.syncNow();
    assert.ok(has(b, fromA), "the Mac Mini's catalog shows the MacBook's existing project");
    assert.ok(has(a, fromB), "the MacBook's catalog shows the Mac Mini's existing project");
    // A later edit of a pre-0024 project is a partial upsert (only the changed field).
    a.db.prepare("UPDATE projects SET name = 'renamed on the MacBook' WHERE id = ?").run(fromA);
    await a.engine.syncNow();
    await b.engine.syncNow();
    assert.deepEqual(parked(b), [], "nothing waits on the Mac Mini");
    assert.equal(b.db.prepare("SELECT name FROM projects WHERE id = ?").get(fromA).name, "renamed on the MacBook");
    assert.deepEqual(a.dump().projects, b.dump().projects, "the catalogs match");
    link.cut();
  } finally {
    await a.close();
    await b.close();
  }
});

test("N7 (gossip, L1): a pre-0024 project that reached a relay by snapshot still reaches a host that only talks to the relay, and its edits apply there", async () => {
  const a = await TestHost.create({ label: "MacBook" });
  const b = await TestHost.create({ label: "Mac Mini" });
  const c = await TestHost.create({ label: "Studio" });
  try {
    const fromA = legacyProject(a, "OLDA");
    await a.storage.apply("sync.baseline", {});
    // B and C link first: B's first catalog snapshot from C cannot hold A's project yet.
    const bc = linkPair(b, c);
    await bc.connect();
    await b.engine.syncNow();
    // C meets A and takes A's catalog by snapshot (no log entries for it).
    const ac = linkPair(a, c);
    await ac.connect();
    await c.engine.syncNow();
    assert.ok(has(c, fromA));
    // An edit on A reaches B only through C; B lacks the base row and must fetch it from C.
    a.db.prepare("UPDATE projects SET name = 'renamed on the MacBook' WHERE id = ?").run(fromA);
    await a.engine.syncNow();
    await c.engine.syncNow();
    await b.engine.syncNow();
    assert.deepEqual(parked(b), [], "nothing waits on the Mac Mini");
    assert.equal(b.db.prepare("SELECT name FROM projects WHERE id = ?").get(fromA)?.name, "renamed on the MacBook");
    assert.deepEqual(b.dump().projects, a.dump().projects);
    bc.cut();
    ac.cut();
  } finally {
    for (const h of [a, b, c]) await h.close();
  }
});
