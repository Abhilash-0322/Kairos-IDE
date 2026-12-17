// KAI-193 L1 (M21 section 5.1): the capture triggers under every outer conflict policy. SQLite
// applies the OUTER statement's conflict policy to a trigger body's INSERT OR REPLACE / OR IGNORE,
// so the triggers write with UPSERT clauses, which the outer policy does not override. This matrix
// runs each statement form on a captured table and checks sync_changes, sync_field_clocks and
// sync_rows after each.
import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { SyncCapture, loadMigrations } from "../dist/index.js";

const SPEC = { table: "cap_t", class: "shared", primaryKey: ["id"], fields: ["a", "b", "u"] };

function host() {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  db.pragma("trusted_schema = OFF");
  for (const migration of loadMigrations()) db.exec(migration.sql);
  db.exec("CREATE TABLE cap_t (id TEXT PRIMARY KEY, a TEXT, b TEXT, u TEXT UNIQUE)");
  let now = 1_800_000_000_000;
  const capture = new SyncCapture(db, { now: () => (now += 1), label: "Test" });
  capture.install([SPEC], 24);
  const changes = (id) => db.prepare("SELECT op, fields_json, hlc FROM sync_changes WHERE table_name = 'cap_t' AND row_id = ? ORDER BY seq").all(id).map((r) => ({ op: r.op, fields: JSON.parse(r.fields_json), hlc: r.hlc }));
  const clocks = (id) => Object.fromEntries(db.prepare("SELECT field, hlc FROM sync_field_clocks WHERE table_name = 'cap_t' AND row_id = ?").all(id).map((r) => [r.field, r.hlc]));
  const row = (id) => db.prepare("SELECT created_hlc, deleted_hlc FROM sync_rows WHERE table_name = 'cap_t' AND row_id = ?").get(id);
  const last = () => db.prepare("SELECT hlc FROM sync_changes ORDER BY seq DESC LIMIT 1").get()?.hlc;
  return { db, changes, clocks, row, last };
}

test("capture matrix: plain, UPSERT, OR IGNORE, OR REPLACE and UPDATE OR IGNORE keep the log, clocks and rows right", () => {
  const h = host();
  const { db } = h;

  // Plain INSERT: every field logged, every clock at that change, the row created then.
  db.prepare("INSERT INTO cap_t VALUES ('r1', '1', '1', 'x')").run();
  const ins = h.last();
  assert.deepEqual(h.changes("r1"), [{ op: "upsert", fields: { a: "1", b: "1", u: "x" }, hlc: ins }]);
  assert.deepEqual(h.clocks("r1"), { a: ins, b: ins, u: ins });
  assert.deepEqual(h.row("r1"), { created_hlc: ins, deleted_hlc: null });

  // Plain UPDATE: only the changed field, only its clock advances.
  db.prepare("UPDATE cap_t SET a = '2' WHERE id = 'r1'").run();
  const upd = h.last();
  assert.deepEqual(h.changes("r1").at(-1), { op: "upsert", fields: { a: "2" }, hlc: upd });
  assert.deepEqual(h.clocks("r1"), { a: upd, b: ins, u: ins });

  // UPSERT twice: the first inserts, the second updates (outer policy ABORT) without a clock conflict.
  const upsert = db.prepare("INSERT INTO cap_t VALUES ('r2', ?, 'b', 'y') ON CONFLICT (id) DO UPDATE SET a = excluded.a");
  upsert.run("1");
  const u1 = h.last();
  upsert.run("2");
  const u2 = h.last();
  assert.deepEqual(h.changes("r2").map((c) => c.fields), [{ a: "1", b: "b", u: "y" }, { a: "2" }]);
  assert.deepEqual(h.clocks("r2"), { a: u2, b: u1, u: u1 });
  assert.deepEqual(h.row("r2"), { created_hlc: u1, deleted_hlc: null });

  // INSERT OR IGNORE: a new row is captured like an insert; an existing one changes nothing.
  db.prepare("INSERT OR IGNORE INTO cap_t VALUES ('r3', '1', '1', 'z')").run();
  const i3 = h.last();
  assert.deepEqual(h.clocks("r3"), { a: i3, b: i3, u: i3 });
  assert.deepEqual(h.row("r3"), { created_hlc: i3, deleted_hlc: null });
  const before = db.prepare("SELECT count(*) AS n FROM sync_changes").get().n;
  db.prepare("INSERT OR IGNORE INTO cap_t VALUES ('r3', '9', '9', 'z')").run();
  assert.equal(db.prepare("SELECT count(*) AS n FROM sync_changes").get().n, before);
  assert.deepEqual(h.clocks("r3"), { a: i3, b: i3, u: i3 });

  // INSERT OR REPLACE on the same key: a full upsert, every clock advances, the creation stays.
  db.prepare("INSERT OR REPLACE INTO cap_t VALUES ('r1', '5', '5', 'x')").run();
  const rep = h.last();
  assert.deepEqual(h.changes("r1").at(-1), { op: "upsert", fields: { a: "5", b: "5", u: "x" }, hlc: rep });
  assert.deepEqual(h.clocks("r1"), { a: rep, b: rep, u: rep });
  assert.deepEqual(h.row("r1"), { created_hlc: ins, deleted_hlc: null });

  // UPDATE OR IGNORE: the changed field's clock advances, the others stay.
  db.prepare("UPDATE OR IGNORE cap_t SET b = '9' WHERE id = 'r2'").run();
  const ui = h.last();
  assert.deepEqual(h.changes("r2").at(-1).fields, { b: "9" });
  assert.deepEqual(h.clocks("r2"), { a: u2, b: ui, u: u1 });

  // Known limit: an INSERT OR REPLACE that removes ANOTHER row through a secondary unique column
  // deletes it without firing DELETE triggers (recursive_triggers is off, and turning it on would
  // tombstone same-key replaces), so that removal is not logged. No handler writes REPLACE into a
  // captured table; services/kairosd/test/sync-parity.test.mjs fails if one ever does.
  db.prepare("INSERT OR REPLACE INTO cap_t VALUES ('r4', '1', '1', 'z')").run();
  assert.equal(h.changes("r3").at(-1).op, "upsert", "documented limit: r3's replace-removal is not logged");
  db.close();
});
