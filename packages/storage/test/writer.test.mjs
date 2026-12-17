// M5 section 5.2 command semantics: one transaction per mutation, replay, conflict, revision,
// journaled commands (section 6.3 rule 4), and the bounded writer queue (section 3.4).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import Database from "better-sqlite3";
import { openStorage, storagePaths, toStorageError } from "@kairos/storage";
import { HANDLERS, lock, meta, tempSupport } from "./helpers.mjs";

let support;
let storage;
let projectId;

const raw = () => new Database(storagePaths(support.dir).dbPath, { readonly: true });
const rejects = (promise, code) => assert.rejects(promise, (error) => error.code === code || assert.fail(`${error.code}: ${error.message}`));

async function newTask(key = `T-${randomUUID().slice(0, 8)}`) {
  const id = randomUUID();
  await storage.command("task.create", { id, project_id: projectId, key, title: key }, meta("task.create", { id }));
  return id;
}

before(async () => {
  support = tempSupport();
  storage = await openStorage({ supportDir: support.dir, lock: lock(support.dir), appVersion: "test", handlerModules: [HANDLERS] });
  projectId = randomUUID();
  await storage.command("project.create", { id: projectId, name: "P" }, meta("project.create", { projectId }));
});

after(async () => {
  await storage?.close();
  support?.cleanup();
});

describe("command", () => {
  test("commits state, events, and receipt together; events carry the command_id", async () => {
    const id = randomUUID();
    const m = meta("task.create", { id });
    const out = await storage.command("task.create", { id, project_id: projectId, key: "K-1", title: "one" }, m);
    assert.equal(out.replayed, false);
    assert.deepEqual(out.result, { id, revision: 0 });
    assert.equal(out.events[0], out.events[1]);
    const db = raw();
    try {
      assert.equal(db.prepare("SELECT title FROM tasks WHERE id = ?").get(id).title, "one");
      assert.equal(db.prepare("SELECT command_type FROM command_receipts WHERE command_id = ?").get(m.command_id).command_type, "task.create");
      assert.deepEqual(db.prepare("SELECT command_id FROM events WHERE seq = ?").get(out.events[0]), { command_id: m.command_id });
    } finally {
      db.close();
    }
  });

  test("a same-body retry replays the stored receipt and runs nothing", async () => {
    const id = randomUUID();
    const m = meta("task.create", { id });
    const args = { id, project_id: projectId, key: "K-2", title: "two" };
    const first = await storage.command("task.create", args, m);
    const receipts = await storage.query("count", { table: "command_receipts" });
    const events = await storage.query("count", { table: "events" });
    const again = await storage.command("task.create", args, m);
    assert.equal(again.replayed, true);
    assert.deepEqual(again.result, first.result);
    assert.deepEqual(again.events, first.events);
    assert.equal(await storage.query("count", { table: "command_receipts" }), receipts);
    assert.equal(await storage.query("count", { table: "events" }), events);
  });

  test("same command_id with another command_type or input_hash is S_CONFLICT", async () => {
    const id = randomUUID();
    const m = meta("task.create", { id });
    await storage.command("task.create", { id, project_id: projectId, key: "K-3", title: "three" }, m);
    await rejects(storage.command("task.create", { id, project_id: projectId, key: "K-3", title: "three" }, { ...m, command_type: "task.rename" }), "S_CONFLICT");
    await rejects(storage.command("task.create", { id, project_id: projectId, key: "K-3", title: "three" }, { ...m, input_hash: "0".repeat(64) }), "S_CONFLICT");
  });

  test("expected_revision that does not match is S_REVISION and changes nothing", async () => {
    const id = await newTask();
    const ok = await storage.command("task.rename", { id, title: "r1" }, { ...meta("task.rename", { id, n: 1 }), expected_revision: 0 });
    assert.equal(ok.result.revision, 1);
    await rejects(storage.command("task.rename", { id, title: "r2" }, { ...meta("task.rename", { id, n: 2 }), expected_revision: 0 }), "S_REVISION");
    assert.equal((await storage.query("task.get", { id })).title, "r1");
  });

  test("a handler's refusal keeps its code, message, and details through the worker", async () => {
    const sessionId = randomUUID();
    await assert.rejects(storage.command("test.refuse_with_details", { session_id: sessionId }, meta("test.refuse_with_details", { sessionId })), (error) => {
      assert.equal(error.code, "E_SPAWN_CONFLICT");
      assert.equal(error.message, "another spawn holds the session");
      assert.deepEqual(error.details, { session_id: sessionId, epoch: 3 });
      return true;
    });
  });

  test("toStorageError carries only plain-object handler details, as JSON", () => {
    const refusal = (details) => toStorageError(Object.assign(new Error("refused"), { code: "E_DOMAIN", details }));
    assert.deepEqual(refusal({ session_id: "s1", at: new Date(0) }).details, { session_id: "s1", at: "1970-01-01T00:00:00.000Z" });
    assert.equal(refusal(undefined).details, undefined);
    assert.equal(refusal(["s1"]).details, undefined);
    assert.equal(refusal("s1").details, undefined);
    const cycle = { session_id: "s1" };
    cycle.self = cycle;
    assert.match(String(refusal(cycle).details.details_dropped), /circular/i);
    assert.equal(refusal(cycle).code, "E_DOMAIN");
  });

  test("a handler that throws after writing rolls back state, events, and receipt", async () => {
    const id = randomUUID();
    const m = meta("task.create_then_fail", { id });
    const before = await storage.query("count", { table: "events" });
    await rejects(storage.command("task.create_then_fail", { id, project_id: projectId, key: "K-FAIL", title: "x" }, m), "E_TEST_REFUSED");
    assert.equal(await storage.query("task.get", { id }), null);
    assert.equal(await storage.query("count", { table: "events" }), before);
    const db = raw();
    try {
      assert.equal(db.prepare("SELECT 1 FROM command_receipts WHERE command_id = ?").get(m.command_id), undefined);
    } finally {
      db.close();
    }
  });

  test("a constraint refusal is S_CONSTRAINT", async () => {
    await rejects(
      storage.command("task.create", { id: randomUUID(), project_id: randomUUID(), key: "K-ORPHAN", title: "x" }, meta("task.create", { orphan: 1 })),
      "S_CONSTRAINT",
    );
  });
});

describe("journaled command (section 6.3 rule 4)", () => {
  test("intent returns pending, retries match or conflict, the finish writes the receipt", async () => {
    const task_id = await newTask();
    const args = {
      agent_id: randomUUID(),
      task_id,
      repository_id: randomUUID(),
      workspace_id: randomUUID(),
      session_id: randomUUID(),
      runtime_id: randomUUID(),
      path: `/tmp/repo-${randomUUID()}`,
    };
    const m = meta("session.create", args);
    const intent = await storage.command("launch.intent", args, m);
    assert.ok("pending" in intent);
    assert.equal(intent.pending.phase, "intended");
    const retry = await storage.command("launch.intent", args, m);
    assert.deepEqual(retry, intent);
    await rejects(storage.command("launch.intent", args, { ...m, input_hash: "f".repeat(64) }), "S_CONFLICT");
    await rejects(storage.command("launch.intent", args, { ...m, command_type: "session.resume" }), "S_CONFLICT");

    const parent = intent.pending.operation_id;
    const ops = await storage.openOperations();
    assert.equal(ops[0].parent_id, parent, "children come before parents");
    const child = ops[0].id;
    await storage.apply("launch.applying", { parent, child });
    await storage.apply("launch.spawned", { child, session_id: args.session_id });
    const finished = await storage.apply("launch.finish", { parent, agent_id: args.agent_id, session_id: args.session_id });
    assert.deepEqual(finished.result, { agent_id: args.agent_id, session_id: args.session_id, state: "running" });

    const replay = await storage.command("launch.intent", args, m);
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.result, finished.result);
    assert.deepEqual(await storage.openOperations(), []);

    const db = raw();
    try {
      const events = db.prepare("SELECT type, command_id, operation_id FROM events WHERE aggregate_id IN (?, ?) ORDER BY seq").all(args.agent_id, args.session_id);
      const before = events.filter((e) => e.type !== "agent.launched");
      assert.ok(before.length >= 3);
      for (const event of before) {
        assert.equal(event.command_id, null, `${event.type} precedes the terminal phase`);
        assert.notEqual(event.operation_id, null);
      }
      assert.equal(events.find((e) => e.type === "agent.launched").command_id, m.command_id);
      const receipt = db.prepare("SELECT * FROM command_receipts WHERE command_id = ?").get(m.command_id);
      assert.equal(receipt.client_role, "test");
      assert.equal(receipt.command_type, "session.create");
    } finally {
      db.close();
    }
  });

  test("one open operation per resource: a second is S_OPERATION_OPEN", async () => {
    const resource = randomUUID();
    await storage.apply("test.open_operation", { kind: "workspace.provision", resource_id: resource, payload: {} });
    await rejects(storage.apply("test.open_operation", { kind: "workspace.provision", resource_id: resource, payload: {} }), "S_OPERATION_OPEN");
  });

  test("a kind outside the section 6.5 registry is refused", async () => {
    await rejects(storage.apply("test.open_operation", { kind: "git.push", resource_id: randomUUID(), payload: {} }), "S_CONSTRAINT");
  });
});

describe("writer queue (section 3.4)", () => {
  test("a full queue answers S_QUEUE_FULL at once and never blocks", async () => {
    const small = tempSupport();
    const s = await openStorage({ supportDir: small.dir, lock: lock(small.dir), appVersion: "test", handlerModules: [HANDLERS], queueLimit: 4 });
    try {
      const pid = randomUUID();
      const calls = Array.from({ length: 12 }, (_, i) =>
        s.command("project.create", { id: `${pid}-${i}`, name: "q" }, meta("project.create", { i, pid })).then(
          () => "ok",
          (error) => error.code,
        ),
      );
      const results = await Promise.all(calls);
      assert.equal(results.filter((r) => r === "ok").length, 4);
      assert.equal(results.filter((r) => r === "S_QUEUE_FULL").length, 8);
    } finally {
      await s.close();
      small.cleanup();
    }
  });
});

describe("query", () => {
  test("every read of one query sees the same moment, although a command commits between them", async () => {
    const id = await newTask();
    const before = (await storage.query("task.get", { id })).title;
    const gate = new Int32Array(new SharedArrayBuffer(8));
    const read = storage.query("task.title_twice", { id, gate });
    while (Atomics.load(gate, 0) === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    await storage.command("task.rename", { id, title: "renamed between the reads" }, { ...meta("task.rename", { id }), expected_revision: 0 });
    Atomics.store(gate, 1, 1);
    Atomics.notify(gate, 1);
    assert.deepEqual(await read, [before, before]);
    assert.equal((await storage.query("task.get", { id })).title, "renamed between the reads", "the next query sees the change");
  });
});

describe("one logical writer (M5-C9 instrumentation)", () => {
  test("health reports exactly one read-write connection and the reader is read-only", async () => {
    const health = await storage.health();
    assert.equal(health.connections.readWrite, 1);
    const db = raw();
    try {
      assert.throws(() => db.prepare("DELETE FROM projects").run(), /readonly/i);
    } finally {
      db.close();
    }
  });
});
