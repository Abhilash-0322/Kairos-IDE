// Migration 0003-observations (M5 section 4.2, outline 1.6, KAI-036; KAI-021 authorized this file).
// Through the real loader, it applies after 0001 and 0002 on a fresh database, enforces its foreign
// key, JSON payload, and append-only rule, serves the effective-status lookup from its index, and
// keeps an M8 section 8.1 observation's fields. The row shape is @kairos/domain's `observationRow`
// (packages/domain/src/status/row.ts); storage does not depend on domain, so the row is written out
// here, and the mapper's own round trip is tested in packages/domain/test/status.test.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { loadMigrations } from "@kairos/storage";

const ID = {
  project: "0193a0c0-0000-7000-8000-000000000001",
  task: "0193a0c0-0000-7000-8000-000000000002",
  agent: "0193a0c0-0000-7000-8000-000000000003",
  missing: "0193a0c0-0000-7000-8000-0000000000ff",
};

function migrated() {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  db.pragma("trusted_schema = OFF");
  for (const migration of loadMigrations()) db.exec(migration.sql);
  const now = 1_794_880_000_000;
  db.prepare("INSERT INTO projects (id, name, created_at) VALUES (?, ?, ?)").run(ID.project, "Kairos", now);
  db.prepare("INSERT INTO tasks (id, project_id, key, title, status, order_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(ID.task, ID.project, "KAI-036", "1.6", "in-progress", "a", now, now);
  db.prepare("INSERT INTO agents (id, task_id, provider, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(ID.agent, ID.task, "codex", now, now);
  return db;
}

const insert = (db, row) => db.prepare("INSERT INTO observations (id, agent_id, source, observed_at, expires_at, payload_json) VALUES (@id, @agent_id, @source, @observed_at, @expires_at, @payload_json)").run(row);

// observationRow(id, agent, obs) for a transcript turn end: the indexed fields as columns, the rest as JSON.
const PAYLOAD = { session_id: "s", runtime_epoch: 2, channel: "codex:rollout:task_complete", received_at: 1_200, state: "waiting_input", provider_state: "task_complete", ends: "turn", activity: null, detail: { turn_id: "t1" } };
const row = (id, over = {}) => ({ id, agent_id: ID.agent, source: "transcript", observed_at: 1_000, expires_at: null, payload_json: JSON.stringify(PAYLOAD), ...over });

test("0003-observations is the third shipped migration and applies after 0001 and 0002", () => {
  const versions = loadMigrations().map((m) => m.version);
  assert.deepEqual(versions.slice(0, 3), [1, 2, 3]);
  const db = migrated();
  try {
    const columns = db.pragma("table_info(observations)").map((c) => `${c.name}:${c.type}:${c.notnull}`);
    assert.deepEqual(columns, ["id:TEXT:0", "agent_id:TEXT:1", "source:TEXT:1", "observed_at:INTEGER:1", "expires_at:INTEGER:0", "payload_json:TEXT:1"]);
  } finally {
    db.close();
  }
});

test("an M8 observation keeps its fields, and the effective-status lookup uses the M5 index", () => {
  const db = migrated();
  try {
    insert(db, row("0193a0c0-0000-7000-8000-0000000000a1"));
    const back = db.prepare("SELECT * FROM observations WHERE id = ?").get("0193a0c0-0000-7000-8000-0000000000a1");
    assert.deepEqual({ ...back, payload_json: JSON.parse(back.payload_json) }, { ...row("0193a0c0-0000-7000-8000-0000000000a1"), payload_json: PAYLOAD });
    assert.equal(back.expires_at, null, "a held transcript state never expires by time");
    const plan = db.prepare("EXPLAIN QUERY PLAN SELECT * FROM observations WHERE agent_id = ? AND source = ? ORDER BY observed_at DESC LIMIT 1").all(ID.agent, "hook");
    assert.match(plan.map((p) => p.detail).join(" "), /observations_effective/);
  } finally {
    db.close();
  }
});

test("observations refuse an unknown agent, a non-JSON payload, any update, and a deleted agent", () => {
  const db = migrated();
  try {
    assert.throws(() => insert(db, row("0193a0c0-0000-7000-8000-0000000000b1", { agent_id: ID.missing })), /FOREIGN KEY/);
    assert.throws(() => insert(db, row("0193a0c0-0000-7000-8000-0000000000b2", { payload_json: "{not json" })), /CHECK/);
    insert(db, row("0193a0c0-0000-7000-8000-0000000000b3"));
    assert.throws(() => db.prepare("UPDATE observations SET source = 'heuristic' WHERE id = ?").run("0193a0c0-0000-7000-8000-0000000000b3"), /append-only/);
    assert.throws(() => db.prepare("DELETE FROM agents WHERE id = ?").run(ID.agent), /FOREIGN KEY/, "ON DELETE RESTRICT");
    // A fifth source needs no schema change (M8 section 8.1, KAI-026 amendment A1).
    insert(db, row("0193a0c0-0000-7000-8000-0000000000b4", { source: "structured-stream" }));
    assert.equal(db.prepare("SELECT count(*) FROM observations").pluck().get(), 2);
  } finally {
    db.close();
  }
});
