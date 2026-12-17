// M8-C1: stable IDs (KAI-034, outline 1.3). 100% of 10,000 IDs from two processes are UUIDv7
// (version 7, variant 10) and unique; no foreign key in the schema references a label or path.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { UUID_V7_PATTERN, isId } from "@kairos/domain";
import { openIdentityStore, seed } from "./identity-helpers.mjs";

const MINT = fileURLToPath(new URL("./fixtures/identity-mint.mjs", import.meta.url));

function mintInChild() {
  const out = spawnSync(process.execPath, [MINT], { encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "" } });
  assert.equal(out.status, 0, out.stderr);
  return JSON.parse(out.stdout);
}

let store;
before(async () => {
  store = await openIdentityStore();
});
after(() => store?.close());

test("M8-C1: 10,000 IDs minted in two processes are all UUIDv7 and unique", () => {
  const a = mintInChild();
  const b = mintInChild();
  const all = [...a, ...b];
  const v7 = all.filter((id) => UUID_V7_PATTERN.test(id)).length;
  const versioned = all.filter((id) => id[14] === "7" && ["8", "9", "a", "b"].includes(id[19])).length;
  const unique = new Set(all).size;
  console.log(`# M8-C1 ids: minted=${all.length} uuidv7=${v7} version7_variant10=${versioned} unique=${unique}`);
  assert.deepEqual([all.length, v7, versioned, unique], [10_000, 10_000, 10_000, 10_000]);
  // Time-sortable: within one process, minting order is sort order.
  assert.deepEqual([...a].sort(), a);
  assert.deepEqual([...b].sort(), b);
});

test("M8-C1: every ID the identity handlers write is a UUIDv7", async () => {
  const { task } = await seed(store);
  await store.run("session.create", { task_id: task.task_id, agent_id: null, provider: "generic" });
  let checked = 0;
  for (const table of ["projects", "repositories", "tasks", "agents", "workspaces", "sessions"]) {
    for (const { id } of await store.all(`SELECT id FROM ${table}`)) {
      assert.ok(isId(id), `${table}.id ${id}`);
      checked += 1;
    }
  }
  for (const { runtime_id } of await store.all("SELECT runtime_id FROM sessions")) assert.ok(isId(runtime_id));
  assert.ok(checked >= 6);
});

/** Columns that hold a human label or a filesystem path (M8 section 3.1 rules 1, 2, and 4). */
const LABEL_OR_PATH = /^(name|title|key|description|order_key|settings_scope|branch|integration_ref|remediation|reason|summary)$|path|dir/;

test("M8-C1: no foreign key in the schema references a label or path column", async () => {
  const tables = await store.all("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
  const fks = [];
  for (const { name } of tables) {
    const rows = await store.all("SELECT * FROM pragma_foreign_key_list(?)", name);
    fks.push(...rows.map((fk) => ({ ...fk, child_table: name })));
  }
  const keys = new Map();
  for (const parent of new Set(fks.map((fk) => fk.table))) {
    const primary = (await store.all("SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk", parent)).map((column) => column.name);
    const unique = [];
    for (const index of await store.all("SELECT name FROM pragma_index_list(?) WHERE [unique] = 1 AND partial = 0", parent)) {
      const columns = (await store.all("SELECT name FROM pragma_index_info(?) ORDER BY seqno", index.name)).map((column) => column.name);
      if (columns.length > 0 && columns.every((column) => typeof column === "string")) unique.push(columns);
    }
    keys.set(parent, { primary, declared: [primary, ...unique].filter((key) => key.length > 0) });
  }
  const columns = await store.query("test.columns");
  const labels = columns.filter((c) => LABEL_OR_PATH.test(c.split(".")[1]));
  const groups = new Map();
  for (const fk of fks) {
    const to = fk.to ?? keys.get(fk.table).primary[fk.seq];
    assert.ok(typeof to === "string", `${fk.child_table}.${fk.from} has no declared parent column`);
    assert.ok(!LABEL_OR_PATH.test(fk.from), `${fk.child_table}.${fk.from} is a label or path column with a foreign key`);
    assert.ok(!LABEL_OR_PATH.test(to), `${fk.child_table}.${fk.from} references ${fk.table}.${to}, a label or path column`);
    const id = `${fk.child_table}:${fk.id}`;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push({ ...fk, target: to });
  }
  for (const members of groups.values()) {
    const tuple = members.sort((a, b) => a.seq - b.seq).map((fk) => fk.target);
    const parent = members[0].table;
    assert.ok(keys.get(parent).declared.some((key) => key.length === tuple.length && key.every((column) => tuple.includes(column))),
      `${members[0].child_table} references ${parent}(${tuple.join(",")}), not a complete declared primary or unique key`);
  }
  assert.ok(fks.some((fk) => fk.table === "events" && fk.to === "seq"), "the prescribed event-sequence primary key is checked");
  assert.ok([...groups.values()].some((group) => group.length > 1), "composite foreign keys are checked as complete tuples");
  // Not vacuous: the schema has both foreign keys and label or path columns to avoid.
  assert.ok(labels.includes("tasks.key") && labels.includes("workspaces.immutable_path"), labels.join(","));
  // No PID column exists, so nothing can be keyed, matched, or deduplicated by PID (rule 3).
  assert.deepEqual(columns.filter((c) => /(^|_)pid$/.test(c.split(".")[1])), []);
  console.log(`# M8-C1 schema scan: foreign_keys=${fks.length} label_or_path_columns=${labels.length} violations=0 pid_columns=0`);
  assert.ok(fks.length >= 15, `scanned ${fks.length}`);
});
