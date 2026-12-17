// KAI-156 lane F with M21 sync: `project.update --rekey` on one Mac reaches its peer as captured
// shared changes (the prefix, each rename with key_epoch + 1 and renamed_from, and each alias row),
// old keys resolve on the peer too, the peer's folder move is told the old key is an alias (so it
// leaves a link), a peer that subscribes after the rekey gets the aliases from its snapshot, and the
// rename path stays compatible with M21 5.3 collision renames (which keep no alias; decision logged
// in the KAI-156 task log).
import assert from "node:assert/strict";
import { test } from "node:test";
import { TestHost, linkPair } from "./sync-helpers.mjs";

const base = { ms: 1_900_000_000_000 };
const clock = () => base.ms;
const pending = (h) => [...h.db.prepare("SELECT reason, detail FROM sync_pending").all(), ...h.db.prepare("SELECT reason, detail FROM sync_pending_rows").all()];
const settle = async (...hosts) => {
  for (let i = 0; i < 3; i += 1) for (const h of hosts) await h.engine.syncNow();
};
const keys = (h, projectId) => h.db.prepare("SELECT key FROM tasks WHERE project_id = ? ORDER BY key").all(projectId).map((r) => r.key);
const aliases = (h) => h.db.prepare("SELECT a.key, t.key AS current FROM task_key_aliases a JOIN tasks t ON t.id = a.task_id ORDER BY a.key").all();
const resolve = (h, key) => {
  const domain = h.queries["task.resolve"]({ get: (sql, ...p) => h.db.prepare(sql).get(...p), all: (sql, ...p) => h.db.prepare(sql).all(...p) }, { key });
  return domain === null ? null : [domain.task_id, domain.key, domain.matched_alias];
};

test("a rekey on one Mac reaches the peer: prefix, renames and aliases are captured changes; old keys resolve there", async () => {
  const a = await TestHost.create({ label: "MacBook", clock });
  const b = await TestHost.create({ label: "Mac Mini", clock });
  const moves = [];
  b.engine.onTaskKeyChanged((id, from, to, alias) => moves.push([id, from, to, alias]));
  try {
    const project = a.command("project.create", { name: "ECC", task_prefix: "ECC" });
    const tasks = [1, 2, 3].map((i) => a.createTask(project.project_id, `Task ${i}`));
    const link = linkPair(a, b);
    await link.connect();
    await b.engine.addProject(project.project_id);
    await settle(a, b);
    assert.deepEqual(keys(b, project.project_id), ["ECC-001", "ECC-002", "ECC-003"]);

    base.ms += 1000;
    const before = a.db.prepare("SELECT max(origin_seq) AS s FROM sync_changes WHERE origin_host_id = ?").get(a.hostId).s;
    const out = a.command("project.update", { project_id: project.project_id, task_prefix: "ECX", rekey: true });
    assert.deepEqual(out.rekeyed.map((r) => `${r.from}>${r.to}`), ["ECC-001>ECX-001", "ECC-002>ECX-002", "ECC-003>ECX-003"]);
    // Captured on A: the prefix, three alias rows, three renames; each alias before its rename.
    const log = a.db.prepare("SELECT origin_seq, table_name, row_id, fields_json FROM sync_changes WHERE origin_host_id = ? AND origin_seq > ? ORDER BY origin_seq").all(a.hostId, before);
    assert.deepEqual(log.filter((c) => c.table_name === "projects").map((c) => JSON.parse(c.fields_json).task_prefix), ["ECX"]);
    assert.deepEqual(log.filter((c) => c.table_name === "task_key_aliases").map((c) => c.row_id), ["ECC-001", "ECC-002", "ECC-003"]);
    for (const t of tasks) {
      const rename = log.find((c) => c.table_name === "tasks" && c.row_id === t.task_id && JSON.parse(c.fields_json).key !== undefined);
      const alias = log.find((c) => c.table_name === "task_key_aliases" && JSON.parse(c.fields_json).task_id === t.task_id);
      assert.ok(rename && alias && alias.origin_seq < rename.origin_seq, `alias of ${t.key} is logged before its rename`);
      assert.equal(JSON.parse(rename.fields_json).renamed_from, t.key);
    }

    await settle(a, b);
    // On B: the same prefix, keys, epochs and aliases; nothing parked; the shared tables match.
    assert.deepEqual(pending(b), []);
    assert.equal(b.db.prepare("SELECT task_prefix FROM projects WHERE id = ?").get(project.project_id).task_prefix, "ECX");
    assert.deepEqual(keys(b, project.project_id), ["ECX-001", "ECX-002", "ECX-003"]);
    assert.deepEqual(b.db.prepare("SELECT key_epoch, renamed_from FROM tasks WHERE id = ?").get(tasks[1].task_id), { key_epoch: 1, renamed_from: "ECC-002" });
    assert.deepEqual(aliases(b), [{ key: "ECC-001", current: "ECX-001" }, { key: "ECC-002", current: "ECX-002" }, { key: "ECC-003", current: "ECX-003" }]);
    assert.deepEqual(a.dump(), b.dump());
    // Old keys resolve on the peer, to the task's current key.
    assert.deepEqual(resolve(b, "ecc-002"), [tasks[1].task_id, "ECX-002", true]);
    assert.deepEqual(resolve(b, "ECX-002"), [tasks[1].task_id, "ECX-002", false]);
    // B's folder move learns the old key is an alias, so it leaves tasks/ECC-00n -> ECX-00n.
    assert.deepEqual(moves.map(([, from, to, alias]) => `${from}>${to}:${alias}`).sort(), ["ECC-001>ECX-001:true", "ECC-002>ECX-002:true", "ECC-003>ECX-003:true"]);
    // New tasks on either Mac continue the numbering under ECX, never reusing a number.
    base.ms += 1000;
    assert.equal(b.createTask(project.project_id, "made on B").key, "ECX-004");
    // An old key is taken: a new task may not claim it, on the Mac that did not run the rekey either.
    assert.throws(() => b.createTask(project.project_id, "squatter", { key: "ECC-001" }), /already has that key/);
    // A retry of the same rekey on B is a no-op (nothing captured).
    const seq = b.db.prepare("SELECT count(*) AS n FROM sync_changes").get().n;
    assert.deepEqual(b.command("project.update", { project_id: project.project_id, task_prefix: "ECX", rekey: true }).rekeyed, []);
    assert.equal(b.db.prepare("SELECT count(*) AS n FROM sync_changes").get().n, seq);
    link.cut();
  } finally {
    await a.close();
    await b.close();
  }
});

test("a Mac that subscribes after the rekey gets the aliases from its snapshot", async () => {
  const a = await TestHost.create({ label: "MacBook", clock });
  const b = await TestHost.create({ label: "Mac Mini", clock });
  try {
    const project = a.command("project.create", { name: "ECC", task_prefix: "ECC" });
    const t1 = a.createTask(project.project_id, "one");
    base.ms += 1000;
    a.command("project.update", { project_id: project.project_id, task_prefix: "ECX", rekey: true });
    const link = linkPair(a, b);
    await link.connect();
    await b.engine.addProject(project.project_id);
    await settle(a, b);
    assert.deepEqual(pending(b), []);
    assert.deepEqual(aliases(b), [{ key: "ECC-001", current: "ECX-001" }]);
    assert.deepEqual(resolve(b, "ECC-001"), [t1.task_id, "ECX-001", true]);
    assert.deepEqual(a.dump(), b.dump());
    link.cut();
  } finally {
    await a.close();
    await b.close();
  }
});

test("a prefix the peer's project uses is refused; collision renames keep no alias and never land on one", async () => {
  const a = await TestHost.create({ label: "MacBook", clock });
  const b = await TestHost.create({ label: "Mac Mini", clock });
  try {
    const ecc = a.command("project.create", { name: "ECC", task_prefix: "ECC" });
    const other = b.command("project.create", { name: "Other", task_prefix: "OTH" });
    a.createTask(ecc.project_id, "one");
    let link = linkPair(a, b);
    await link.connect();
    await settle(a, b);
    // B's project is only in A's catalog (not subscribed), and its prefix is still refused on A.
    assert.throws(() => a.command("project.update", { project_id: ecc.project_id, task_prefix: "OTH" }), (e) => e.code === "E_INVALID_ARGUMENT" && e.details?.code === "prefix_in_use");
    await b.engine.addProject(ecc.project_id);
    await settle(a, b);
    base.ms += 1000;
    a.command("project.update", { project_id: ecc.project_id, task_prefix: "ECX", rekey: true }); // ECC-001 is now an alias
    await settle(a, b);
    link.cut();
    // Apart, both Macs make the next ECX task: an M21 5.3 collision on ECX-002.
    base.ms += 1000;
    const fromA = a.createTask(ecc.project_id, "made on A");
    base.ms += 1000;
    const fromB = b.createTask(ecc.project_id, "made on B");
    assert.deepEqual([fromA.key, fromB.key], ["ECX-002", "ECX-002"]);
    link = linkPair(a, b);
    await link.connect();
    await settle(a, b);
    for (const h of [a, b]) {
      assert.deepEqual(pending(h), [], h.label);
      assert.equal(h.task(fromA.task_id).key, "ECX-002", "the earlier task keeps the key");
      assert.equal(h.task(fromB.task_id).key, "ECX-003", "the later one is renamed past every key and alias");
      assert.equal(h.task(fromB.task_id).renamed_from, "ECX-002");
      // No alias for a collision loser: its old key names the winner.
      assert.deepEqual(aliases(h), [{ key: "ECC-001", current: "ECX-001" }]);
      assert.deepEqual(resolve(h, "ECX-002"), [fromA.task_id, "ECX-002", false]);
    }
    assert.deepEqual(a.dump(), b.dump());
    void other;
    link.cut();
  } finally {
    await a.close();
    await b.close();
  }
});
