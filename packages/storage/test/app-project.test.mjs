// Migration 0023-app-project (KAI-187): every database has exactly one built-in All project, the
// app-scope project, with the fixed ID that sorts before every minted UUIDv7, so project.list (which
// orders by id) shows it first. A user project that already holds the ALL prefix keeps it.
import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { loadMigrations } from "@kairos/storage";

// @kairos/storage does not depend on @kairos/domain, so these restate APP_PROJECT_ID and
// UUID_V7_PATTERN (packages/domain/src/project-rules.ts, ids.ts); domain's placement test checks
// that its constant names this same row.
const APP_PROJECT_ID = "00000000-0000-7000-8000-000000000000";
const APP_PROJECT_NAME = "All";
const UUID_V7_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const P = "0193a0c0-0000-7000-8000-0000000000a1";
const NOW = 1_794_880_000_000;

function apply(db, migrations) {
  for (const m of migrations) {
    if (m.rebuild) db.pragma("foreign_keys = OFF");
    db.exec("BEGIN");
    db.exec(m.sql);
    db.exec("COMMIT");
    if (m.rebuild) db.pragma("foreign_keys = ON");
  }
}

function migrated(upTo, seed = () => {}) {
  const all = loadMigrations();
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  apply(db, all.filter((m) => m.version < 23));
  seed(db);
  apply(db, all.filter((m) => m.version >= 23 && m.version <= upTo));
  return db;
}

const projects = (db) => db.prepare("SELECT id, name, settings_scope, task_prefix FROM projects ORDER BY id").all();

test("a fresh database has one All project, first, app-scoped, with the ALL prefix", () => {
  const db = migrated(Infinity);
  try {
    const rows = projects(db);
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0], { id: APP_PROJECT_ID, name: APP_PROJECT_NAME, settings_scope: "app", task_prefix: "ALL" });
    assert.match(APP_PROJECT_ID, UUID_V7_PATTERN, "the fixed ID passes the identifier check every handler applies");
    const created = db.prepare("SELECT created_at FROM projects WHERE id = ?").pluck().get(APP_PROJECT_ID);
    assert.ok(Number.isSafeInteger(created) && created > 1_700_000_000_000, `created_at is Unix milliseconds, got ${created}`);
  } finally { db.close(); }
});

test("an upgraded database keeps its projects and puts All before them", () => {
  const db = migrated(Infinity, (d) => d.prepare("INSERT INTO projects (id, name, created_at, task_prefix) VALUES (?, 'Kairos', ?, 'KAI')").run(P, NOW));
  try {
    assert.deepEqual(projects(db).map((p) => p.name), ["All", "Kairos"]);
    assert.equal(db.prepare("SELECT task_prefix FROM projects WHERE id = ?").pluck().get(P), "KAI");
  } finally { db.close(); }
});

test("a user project that already holds ALL keeps it; All then has no stored prefix", () => {
  const db = migrated(Infinity, (d) => d.prepare("INSERT INTO projects (id, name, created_at, task_prefix) VALUES (?, 'Allotments', ?, 'ALL')").run(P, NOW));
  try {
    const rows = projects(db);
    assert.equal(rows[0].id, APP_PROJECT_ID);
    assert.equal(rows[0].task_prefix, null);
    assert.equal(rows.find((p) => p.id === P).task_prefix, "ALL");
  } finally { db.close(); }
});

test("running the insert again adds nothing", () => {
  const db = migrated(Infinity);
  try {
    const sql = loadMigrations().find((m) => m.version === 23).sql;
    db.exec(sql);
    assert.equal(projects(db).length, 1);
  } finally { db.close(); }
});
