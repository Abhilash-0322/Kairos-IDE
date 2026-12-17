// Migration 0018-library-project-scope (KAI-115, M7; the maintainer 2026-12-02: resources belong to
// projects, not tasks). Rows written under 0016 keep their IDs, bytes, and version chains: each
// takes its task's project, module_id NULL, and the old task_id as origin_task_id; link positions
// renumber per project in recorded order. The rebuilt tables keep their checks and foreign keys.
import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { loadMigrations } from "@kairos/storage";

const P = "0193a0c0-0000-7000-8000-0000000000a1";
const P2 = "0193a0c0-0000-7000-8000-0000000000b2";
const T1 = "0193a0c0-0000-7000-8000-0000000000c1";
const T2 = "0193a0c0-0000-7000-8000-0000000000c2";
const T3 = "0193a0c0-0000-7000-8000-0000000000c3";
const H = "a".repeat(64);
const H2 = "b".repeat(64);

/** Applies migrations the way the runner does: a `kairos:foreign-keys-off` one runs with foreign keys off, then must pass foreign_key_check. */
function apply(db, migrations) {
  for (const m of migrations) {
    if (m.rebuild) db.pragma("foreign_keys = OFF");
    db.exec("BEGIN");
    db.exec(m.sql);
    if (m.rebuild) assert.deepEqual(db.pragma("foreign_key_check"), [], `${m.version} leaves foreign key violations`);
    db.exec("COMMIT");
    if (m.rebuild) db.pragma("foreign_keys = ON");
  }
}

function at16() {
  const all = loadMigrations();
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  apply(db, all.filter((m) => m.version <= 16));
  const now = 1_794_880_000_000;
  db.prepare("INSERT INTO projects (id, name, created_at) VALUES (?, ?, ?)").run(P, "Kairos", now);
  db.prepare("INSERT INTO projects (id, name, created_at) VALUES (?, ?, ?)").run(P2, "Other", now);
  const task = db.prepare("INSERT INTO tasks (id, project_id, key, title, status, order_key, created_at, updated_at) VALUES (?, ?, ?, ?, 'in-progress', 'a', ?, ?)");
  task.run(T1, P, "KAI-1", "one", now, now);
  task.run(T2, P, "KAI-2", "two", now, now);
  task.run(T3, P2, "OTH-1", "three", now, now);
  const art = db.prepare(`INSERT INTO artifacts (id, task_id, workspace_id, kind, relative_path, hash, size, media_type, retention_class, redaction, producer_kind, producer_id, label, doc_role, supersedes, created_at)
    VALUES (?, ?, NULL, 'document', 'plan.md', ?, 4, 'text/markdown', 'pinned', 'clean', 'agent', NULL, NULL, 'plan', ?, ?)`);
  art.run("0193a0c0-0000-7000-8000-0000000000d1", T1, H, null, now);
  art.run("0193a0c0-0000-7000-8000-0000000000d2", T1, H2, "0193a0c0-0000-7000-8000-0000000000d1", now + 1);
  art.run("0193a0c0-0000-7000-8000-0000000000d3", T2, H, null, now + 2);
  const link = db.prepare(`INSERT INTO library_links (id, task_id, target_kind, target, label, link_type, position, producer_kind, producer_id, created_at, removed_at)
    VALUES (?, ?, 'url', 'https://example.com', ?, 'reference', ?, 'user', NULL, ?, NULL)`);
  link.run("0193a0c0-0000-7000-8000-0000000000e1", T1, "first", 1, now);
  link.run("0193a0c0-0000-7000-8000-0000000000e2", T2, "second", 1, now + 5);
  link.run("0193a0c0-0000-7000-8000-0000000000e3", T1, "third", 2, now + 9);
  link.run("0193a0c0-0000-7000-8000-0000000000e4", T3, "elsewhere", 1, now + 1);
  return { db, rest: all.filter((m) => m.version > 16) };
}

test("0018 is shipped as a foreign-keys-off rebuild after 0017", () => {
  const m = loadMigrations().find((x) => x.version === 18);
  assert.equal(m.name, "library-project-scope");
  assert.equal(m.rebuild, true);
});

test("0016 rows move to their task's project with provenance, chains, and per-project link order intact", () => {
  const { db, rest } = at16();
  try {
    apply(db, rest);
    const arts = db.prepare("SELECT id, project_id, module_id, origin_task_id, supersedes FROM artifacts ORDER BY id").all();
    assert.deepEqual(arts, [
      { id: "0193a0c0-0000-7000-8000-0000000000d1", project_id: P, module_id: null, origin_task_id: T1, supersedes: null },
      { id: "0193a0c0-0000-7000-8000-0000000000d2", project_id: P, module_id: null, origin_task_id: T1, supersedes: "0193a0c0-0000-7000-8000-0000000000d1" },
      { id: "0193a0c0-0000-7000-8000-0000000000d3", project_id: P, module_id: null, origin_task_id: T2, supersedes: null },
    ]);
    const links = db.prepare("SELECT label, project_id, origin_task_id, position FROM library_links ORDER BY project_id, position").all();
    assert.deepEqual(links, [
      { label: "first", project_id: P, origin_task_id: T1, position: 1 },
      { label: "second", project_id: P, origin_task_id: T2, position: 2 },
      { label: "third", project_id: P, origin_task_id: T1, position: 3 },
      { label: "elsewhere", project_id: P2, origin_task_id: T3, position: 1 },
    ]);
    assert.equal(db.pragma("table_info(artifacts)").some((c) => c.name === "task_id"), false);
    // The rebuilt tables keep their keys: supersedes still points into artifacts, positions stay unique per project.
    assert.match(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'artifacts'").get().sql, /supersedes\s+TEXT REFERENCES "?artifacts"?\(id\)/);
    const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name IN ('artifacts', 'library_links') AND name NOT LIKE 'sqlite_autoindex%' ORDER BY name").all().map((r) => r.name);
    assert.deepEqual(indexes, ["artifacts_hash", "artifacts_origin_task", "artifacts_project_created", "artifacts_scope_name", "artifacts_supersedes", "library_links_origin_task"]);
    assert.throws(() => db.prepare("UPDATE library_links SET position = 1 WHERE label = 'second'").run(), /UNIQUE/);
    assert.throws(() => db.prepare("UPDATE artifacts SET supersedes = ? WHERE id = ?").run("0193a0c0-0000-7000-8000-0000000000ff", "0193a0c0-0000-7000-8000-0000000000d3"), /FOREIGN KEY/);
    assert.throws(() => db.prepare("UPDATE artifacts SET module_id = 'M7' WHERE id = ?").run("0193a0c0-0000-7000-8000-0000000000d3"), /CHECK/);
    db.prepare("UPDATE artifacts SET module_id = 'm7', origin_task_id = NULL WHERE id = ?").run("0193a0c0-0000-7000-8000-0000000000d3");
  } finally {
    db.close();
  }
});
