// M20 attention records over real M5 storage (KAI-042, outline 1.9). Criteria:
//   M20-C2  exactly one record per episode: 48 scripted sequences, and the unique index refuses
//           100 forced duplicates, 20 of them with null agent_id.
//   M20-C3  silence, exit, and terminal text never notify: 0 records from 10 cases.
//   M20-C4  completion requires explicit evidence (with M8-C9's 8 cases and 5 verified ones).
//   M20-C8  replaying attention.* events rebuilds the table row for row.
//   M20-C11 agents cannot acknowledge.
// The schema is the shipped migrations plus migrations/kairos-pending (identity-helpers.mjs).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import {
  applyProcessTrigger,
  evaluateCompletion,
  makeObservation,
  rebuildAttention,
  recordObservation,
  startTracker,
  statusAt,
} from "@kairos/domain";
import { code, openIdentityStore, seed, toRunning, trigger } from "./identity-helpers.mjs";

const ATTENTION_MODULE =new URL("./fixtures/attention-handlers.mjs", import.meta.url).href;

let store;
let task;
const work = mkdtempSync(join(tmpdir(), "kairos-attention-ws-"));
writeFileSync(join(work, "result.txt"), "tests passed\n");
writeFileSync(join(work, "log.txt"), "build ok\n");

before(async () => {
  store = await openIdentityStore({ modules: [ATTENTION_MODULE] });
  ({ task } = await seed(store));
});
after(async () => {
  await store?.close();
  rmSync(work, { recursive: true, force: true });
});

/** A coordinator restart: close storage, keep the database, reopen it. */
async function restart() {
  const dir = store.dir;
  await store.close({ keep: true });
  store = await openIdentityStore({ modules: [ATTENTION_MODULE], supportDir: dir });
}

async function launched() {
  return store.run("session.create", { task_id: task.task_id, agent_id: null, provider: "generic" });
}
async function running() {
  const s = await launched();
  await toRunning(store, s);
  return s;
}
const status = (s, to, source = "hook", extra = {}) => trigger(store, s, { kind: "status", to, source }, extra);
const activity = (s, source = "hook") => trigger(store, s, { kind: "activity", source });
const exit = (s, reason, detail = {}) => trigger(store, s, { kind: "exit", reason }, { exit: detail });
const raise = (s, reason, summary = reason) => store.run("attention.raise", { session_id: s.session_id, runtime_epoch: s.runtime_epoch, reason, summary });
const ack = (attention_id, client_role = "desktop") => store.run("attention.acknowledge", { attention_id }, { client_role });
const fault = (args) => store.apply("attention.raise_fault", args);
/** session.apply_trigger with the writer's clock fixed at `at`. */
const at = (ms, s, t) => store.apply("test.at", { at: ms, name: "session.apply_trigger", args: { session_id: s.session_id, runtime_epoch: s.runtime_epoch, trigger: t } });

async function complete(s, { artifacts = [{ path: "result.txt" }], claimed = "all tests pass", root = work } = {}) {
  const report = { claimed_outcome: claimed, validation_artifacts: artifacts, remaining_risks: [] };
  const evaluation = evaluateCompletion(report, { workspace: root, task: null });
  return store.run("agent.report_completion", { session_id: s.session_id, runtime_epoch: s.runtime_epoch, ...report, evaluation });
}

const rowsOf = (agentId) => store.all("SELECT * FROM attention WHERE agent_id = ? ORDER BY raised_at, rowid", agentId);
const shape = (r) => `${r.kind}${r.reason ? `/${r.reason}` : ""}:${r.resolution ?? "open"}:${r.raise_count}`;
const KINDS = ["waiting_input", "waiting_approval", "blocked"];

// Each sequence runs on a fresh agent and returns nothing, or the rows to check.
const SEQUENCES = [
  ...KINDS.map((k) => ({
    name: `repeated hooks: ${k} five times`,
    run: async (s) => {
      for (let i = 0; i < 5; i += 1) await status(s, k);
    },
    expect: [`${k}:open:1`],
  })),
  ...KINDS.map((k) => ({
    name: `hook plus transcript: ${k} from hook, confirmed by the transcript`,
    run: async (s) => {
      await status(s, k, "hook");
      await status(s, k, "transcript");
    },
    expect: [`${k}:open:1`],
  })),
  ...KINDS.map((k) => ({
    name: `reconnect replay: ${k}, then the same trigger replayed three times`,
    run: async (s) => {
      const observed_at = Date.now();
      for (let i = 0; i < 4; i += 1) await status(s, k, "hook", { observed_at, channel: "codex:hook:Stop" });
    },
    expect: [`${k}:open:1`],
  })),
  ...KINDS.map((k) => ({
    name: `coordinator restart: ${k}, restart, the state re-derived and applied again`,
    run: async (s) => {
      await status(s, k);
      await restart();
      await status(s, k);
      await status(s, k, "transcript");
    },
    expect: [`${k}:open:1`],
  })),
  ...KINDS.map((k) => ({
    name: `flapping under 10 s: ${k} and running four times in 8 s`,
    run: async (s) => {
      const t0 = Date.now();
      await at(t0, s, { kind: "status", to: k, source: "hook" });
      for (let i = 1; i <= 4; i += 1) {
        await at(t0 + i * 2000 - 1000, s, { kind: "activity", source: "hook" });
        await at(t0 + i * 2000, s, { kind: "status", to: k, source: "hook" });
      }
    },
    expect: [`${k}:open:1`],
  })),
  ...KINDS.map((k) => ({
    name: `re-entry after the debounce: ${k}, running, ${k} again 11 s later`,
    run: async (s) => {
      const t0 = Date.now();
      await at(t0, s, { kind: "status", to: k, source: "hook" });
      await at(t0 + 1000, s, { kind: "activity", source: "hook" });
      await at(t0 + 12_000, s, { kind: "status", to: k, source: "hook" });
    },
    expect: [`${k}:cleared:1`, `${k}:open:1`],
  })),
  ...KINDS.flatMap((a) =>
    KINDS.filter((b) => b !== a).map((b) => ({
      name: `${a} to ${b} resolves one record and raises the other`,
      run: async (s) => {
        await status(s, a);
        await status(s, b);
      },
      expect: [`${a}:cleared:1`, `${b}:open:1`],
    })),
  ),
  ...["incomplete", "interrupted", "other"].map((r) => ({
    name: `a second requested raise (${r}) updates the open record`,
    run: async (s) => {
      assert.equal((await raise(s, r, "first")).outcome, "raised");
      assert.equal((await raise(s, r, "second")).outcome, "updated");
    },
    expect: [`requested/${r}:open:2`],
  })),
  {
    name: "60 requested raises in one minute: one record, the newest summary, raise_count 60",
    run: async (s) => {
      for (let i = 1; i <= 60; i += 1) await raise(s, "other", `raise ${i}`);
      const [row] = await rowsOf(s.agent_id);
      assert.equal(row.summary, "raise 60");
    },
    expect: ["requested/other:open:60"],
  },
  {
    name: "60 question raises in one minute: one waiting_input record, raise_count 60",
    run: async (s) => {
      for (let i = 1; i <= 60; i += 1) await raise(s, "question", `question ${i}`);
      const [row] = await rowsOf(s.agent_id);
      assert.equal(row.summary, "question 60");
    },
    expect: ["waiting_input/question:open:60"],
  },
  {
    name: "two unmanaged sessions raise two host records",
    run: async () => {
      const ids = [`host-${randomUUID()}`, `host-${randomUUID()}`];
      for (const id of ids) await fault({ reason: "unmanaged", host_session_id: id });
      return store.all("SELECT * FROM attention WHERE host_session_id IN (?, ?) ORDER BY raised_at, rowid", ...ids);
    },
    expect: ["runtime_fault/unmanaged:open:1", "runtime_fault/unmanaged:open:1"],
  },
  {
    name: "terminating one unmanaged session resolves only its record",
    run: async () => {
      const ids = [`host-${randomUUID()}`, `host-${randomUUID()}`];
      for (const id of ids) await fault({ reason: "unmanaged", host_session_id: id });
      await store.apply("attention.resolve_fault", { reason: "unmanaged", host_session_id: ids[0] });
      return store.all("SELECT * FROM attention WHERE host_session_id IN (?, ?) ORDER BY raised_at, rowid", ...ids);
    },
    expect: ["runtime_fault/unmanaged:cleared:1", "runtime_fault/unmanaged:open:1"],
  },
  {
    name: "runtime_lost plus identity_conflict on one agent: two records",
    run: async (s) => {
      await trigger(store, s, { kind: "host_lost" });
      await fault({ reason: "identity_conflict", session_id: s.session_id });
    },
    expect: ["runtime_fault/runtime_lost:open:1", "runtime_fault/identity_conflict:open:1"],
  },
  ...KINDS.map((k) => ({
    name: `exit from ${k} resolves its record and raises none`,
    run: async (s) => {
      await status(s, k);
      await exit(s, "exited", { code: 0 });
    },
    expect: [`${k}:cleared:1`],
  })),
  {
    name: "a verified completion raises one completed record; the user's acknowledgment resolves it",
    run: async (s) => {
      const done = await complete(s);
      assert.equal(done.verified, true);
      await ack(done.attention_id);
    },
    expect: ["completed:acknowledged:1"],
  },
  {
    name: "two completions in one generation: two completed records",
    run: async (s) => {
      await complete(s);
      await activity(s);
      await complete(s);
    },
    expect: ["completed:cleared:1", "completed:open:1"],
  },
  {
    name: "a reported failure stays open through process exit until acknowledged",
    run: async (s) => {
      const r = await raise(s, "failed", "tests cannot run: no database");
      await exit(s, "killed", { signal: "SIGKILL" });
      assert.equal((await rowsOf(s.agent_id))[0].resolution, null);
      await ack(r.attention_id, "cli");
    },
    expect: ["failed/failed:acknowledged:1"],
  },
  {
    name: "session.resume supersedes the previous generation's runtime_lost record",
    run: async (s) => {
      await store.apply("agent.bind_provider_identity", { agent_id: s.agent_id, provider_session_id: `thread-${randomUUID()}` });
      await trigger(store, s, { kind: "host_lost" });
      await store.run("session.resume", { session_id: s.session_id, resume: "supported" });
    },
    expect: ["runtime_fault/runtime_lost:superseded:1"],
  },
  {
    name: "a relaunch supersedes the failed launch's launch_failed record",
    fresh: launched,
    run: async (s) => {
      await trigger(store, s, { kind: "launch_refused" }, { remediation: "the workspace could not be provisioned" });
      await store.run("session.create", { task_id: task.task_id, agent_id: s.agent_id, provider: "generic" });
    },
    expect: ["runtime_fault/launch_failed:superseded:1"],
  },
  ...KINDS.map((k) => ({
    name: `an acknowledged ${k} record stays open until the state changes, and keeps acknowledged_at`,
    run: async (s) => {
      await status(s, k);
      const [row] = await rowsOf(s.agent_id);
      assert.equal((await ack(row.id)).resolution, null);
      await activity(s);
      const [after] = await rowsOf(s.agent_id);
      assert.notEqual(after.acknowledged_at, null);
    },
    expect: [`${k}:cleared:1`],
  })),
  {
    name: "a question raise after the process ended is unapplied",
    run: async (s) => {
      await exit(s, "exited", { code: 0 });
      assert.deepEqual(await raise(s, "question"), { outcome: "unapplied", attention_id: null, why: "not_live" });
    },
    expect: [],
  },
  {
    name: "a requested raise after the process ended is unapplied",
    run: async (s) => {
      await exit(s, "exited", { code: 1 });
      assert.equal((await raise(s, "incomplete")).outcome, "unapplied");
    },
    expect: [],
  },
  {
    name: "a question raise on a waiting_input entered from the transcript updates that record",
    run: async (s) => {
      await status(s, "waiting_input", "transcript");
      assert.equal((await raise(s, "question", "which database?")).outcome, "updated");
    },
    expect: ["waiting_input/question:open:2"],
  },
  {
    name: "heuristic and process status proposals raise nothing",
    run: async (s) => {
      await status(s, "waiting_input", "heuristic");
      await status(s, "waiting_approval", "process");
    },
    expect: [],
  },
  {
    name: "a completion from waiting_input resolves the wait and raises completed",
    run: async (s) => {
      await status(s, "waiting_input");
      await complete(s);
    },
    expect: ["waiting_input:cleared:1", "completed:open:1"],
  },
];

test("M20-C2: 48 of 48 scripted sequences give exactly the expected records", async () => {
  assert.equal(SEQUENCES.length, 48);
  let passed = 0;
  for (const seq of SEQUENCES) {
    const s = await (seq.fresh ?? running)();
    const returned = await seq.run(s);
    const rows = returned ?? (await rowsOf(s.agent_id));
    assert.deepEqual(rows.map(shape), seq.expect, seq.name);
    passed += 1;
  }
  console.log(`# M20-C2 sequences: ${passed}/${SEQUENCES.length}`);
});

test("M20-C2: the unique index refuses 100 of 100 forced duplicates, 20 with null agent_id", async () => {
  const s = await running();
  await status(s, "blocked");
  const host = `host-${randomUUID()}`;
  await fault({ reason: "unmanaged", host_session_id: host });
  const agentKeys = (await store.all("SELECT dedupe_key FROM attention WHERE resolved_at IS NULL AND scope = 'agent'")).map((r) => r.dedupe_key);
  const hostKeys = (await store.all("SELECT dedupe_key FROM attention WHERE resolved_at IS NULL AND scope = 'host' AND agent_id IS NULL")).map((r) => r.dedupe_key);
  assert.ok(agentKeys.length > 0 && hostKeys.length > 0);
  const before = (await store.all("SELECT count(*) AS n FROM attention"))[0].n;
  let refused = 0;
  for (let i = 0; i < 100; i += 1) {
    const hostRow = i < 20;
    const key = hostRow ? hostKeys[i % hostKeys.length] : agentKeys[i % agentKeys.length];
    const insert = store.sql(
      `INSERT INTO attention (id, scope, agent_id, task_id, kind, reason, host_session_id, dedupe_key, summary, source, channel, raised_at, status_event_seq, updated_at)
       VALUES (?, ?, ?, ?, 'runtime_fault', ?, ?, ?, 'forced duplicate', 'coordinator', 'test', 1, (SELECT max(seq) FROM events), 1)`,
      randomUUID(),
      hostRow ? "host" : "agent",
      hostRow ? null : s.agent_id,
      hostRow ? null : s.task_id,
      hostRow ? "unmanaged" : "runtime_lost",
      hostRow ? `${host}-dup-${i}` : null,
      key,
    );
    await assert.rejects(insert, (error) => /UNIQUE/i.test(error.message) || error.code === "S_CONSTRAINT");
    refused += 1;
  }
  assert.equal((await store.all("SELECT count(*) AS n FROM attention"))[0].n, before);
  console.log(`# M20-C2 forced duplicates: refused=${refused}/100 (null agent_id: 20)`);
  assert.equal(refused, 100);
});

test("M20-C3: 0 records from 10 cases of silence, exit, and terminal text", async () => {
  const agents = [];
  // 30 min of silence on a simulated clock: the status engine proposes no transition.
  {
    const s = await running();
    agents.push(s.agent_id);
    let t = startTracker(s.session_id, s.runtime_epoch, 0);
    t = applyProcessTrigger(t, { kind: "spawn_sent" }, 0, { channel: "pty:spawn" }).tracker;
    t = applyProcessTrigger(t, { kind: "host_running" }, 1, { channel: "host:running" }).tracker;
    for (let m = 1; m <= 30; m += 1) {
      const step = statusAt(t, m * 60_000);
      assert.equal(step.outcome, null, `silence at ${m} min changes nothing`);
      t = step.tracker;
    }
    assert.equal(statusAt(t, 30 * 60_000).view.state, "running");
  }
  // Process exits: exit 0, exit 1, SIGKILL, SIGSEGV, host_drain.
  for (const [reason, detail] of [["exited", { code: 0 }], ["exited", { code: 1 }], ["killed", { signal: "SIGKILL" }], ["killed", { signal: "SIGSEGV" }], ["host_drain", {}]]) {
    const s = await running();
    agents.push(s.agent_id);
    await exit(s, reason, detail);
  }
  // Terminal text: heuristic observations annotate activity and never change state (M8 row 17).
  for (const text of ["Continue? [y/n]", "Done", "Task complete", "Waiting for input"]) {
    const s = await running();
    agents.push(s.agent_id);
    let t = startTracker(s.session_id, s.runtime_epoch, 0);
    t = applyProcessTrigger(t, { kind: "spawn_sent" }, 0, { channel: "pty:spawn" }).tracker;
    t = applyProcessTrigger(t, { kind: "host_running" }, 1, { channel: "host:running" }).tracker;
    const obs = makeObservation({ session_id: s.session_id, runtime_epoch: s.runtime_epoch, source: "heuristic", channel: "pty:head_seq", observed_at: 2, activity: "output_recent", detail: { text } });
    const step = recordObservation(t, obs, 2);
    assert.equal(step.record.effect, "ignored", text);
    // Even a coordinator that forwarded it as a status proposal changes nothing.
    assert.equal((await status(s, "waiting_input", "heuristic")).applied, false, text);
  }
  assert.equal(agents.length, 10);
  const rows = await store.all(`SELECT count(*) AS n FROM attention WHERE agent_id IN (${agents.map(() => "?").join(",")})`, ...agents);
  console.log(`# M20-C3 silence/exit/text: cases=${agents.length} records=${rows[0].n}`);
  assert.equal(rows[0].n, 0);
});

test("M20-C4 and M8-C9: 0 of 8 non-evidence cases reach completed; 5 of 5 verified completions raise exactly one record", async () => {
  const none = [];
  const caseOf = async (name, fn) => {
    const s = await running();
    await fn(s);
    none.push({ name, s });
  };
  await caseOf("exit 0", (s) => exit(s, "exited", { code: 0 }));
  await caseOf("exit 1", (s) => exit(s, "exited", { code: 1 }));
  await caseOf("signal", (s) => exit(s, "killed", { signal: "SIGTERM" }));
  await caseOf("Task complete in terminal text", (s) => status(s, "waiting_input", "heuristic"));
  await caseOf("turn end", (s) => status(s, "waiting_input", "hook", { channel: "codex:hook:Stop" }));
  await caseOf("provider stop with a final message", async (s) => {
    await status(s, "waiting_input", "transcript", { channel: "codex:rollout", summary: "final message: all done" });
    await exit(s, "exited", { code: 0 });
  });
  await caseOf("30 min silence", async (s) => {
    let t = startTracker(s.session_id, s.runtime_epoch, 0);
    t = applyProcessTrigger(t, { kind: "spawn_sent" }, 0, { channel: "pty:spawn" }).tracker;
    t = applyProcessTrigger(t, { kind: "host_running" }, 1, { channel: "host:running" }).tracker;
    const later = statusAt(t, 30 * 60_000);
    assert.equal(later.outcome, null);
    assert.equal(later.view.state, "running");
  });
  await caseOf("completion report with no validation artifact", async (s) => {
    const r = await complete(s, { artifacts: [] });
    assert.equal(r.verified, false);
    assert.ok(r.failing_rules.includes("no validation artifact"));
  });
  assert.equal(none.length, 8);
  for (const { name, s } of none) {
    const row = (await store.all("SELECT state FROM sessions WHERE id = ?", s.session_id))[0];
    assert.notEqual(row.state, "completed", name);
    assert.equal((await store.all("SELECT count(*) AS n FROM attention WHERE agent_id = ? AND kind = 'completed'", s.agent_id))[0].n, 0, name);
  }

  // A forged evaluation that claims verified with no hashed artifact is stored unverified.
  {
    const s = await running();
    const forged = await store.run("agent.report_completion", {
      session_id: s.session_id,
      runtime_epoch: s.runtime_epoch,
      claimed_outcome: "done",
      validation_artifacts: [{ path: "result.txt" }],
      remaining_risks: [],
      evaluation: { verified: true, failing_rules: [], artifacts: [{ ok: true, root: "workspace", path: "/x", sha256: "not-a-hash" }] },
    });
    assert.equal(forged.verified, false);
    assert.equal((await store.all("SELECT state FROM sessions WHERE id = ?", s.session_id))[0].state, "running");
  }

  let verified = 0;
  for (let i = 0; i < 5; i += 1) {
    const s = await running();
    const r = await complete(s, { artifacts: [{ path: "result.txt" }, { command: "pnpm test", output_path: "log.txt" }] });
    assert.equal(r.verified, true);
    assert.equal(r.state, "completed");
    const rows = await store.all("SELECT * FROM attention WHERE agent_id = ? AND kind = 'completed'", s.agent_id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].completion_id, r.completion_id);
    const stored = await store.query("completion.get", { completion_id: r.completion_id });
    assert.equal(stored.verified, true);
    assert.ok(stored.validation_artifacts.every((a) => /^[0-9a-f]{64}$/.test(a.sha256)));
    assert.equal(stored.validation_artifacts[1].command, "pnpm test", "the command is stored as provenance");
    verified += 1;
  }
  console.log(`# M20-C4 completion: non-evidence completed=0/8 verified_with_one_record=${verified}/5`);
  assert.equal(verified, 5);
});

test("M20-C11: 20 of 20 hook acknowledgments refused with E_ROLE_FORBIDDEN and 0 records changed; 20 of 20 from desktop and cli accepted", async () => {
  const ids = [];
  for (let i = 0; i < 20; i += 1) {
    const s = await running();
    ids.push((await raise(s, "other", `needs review ${i}`)).attention_id);
  }
  const before = await store.all("SELECT * FROM attention ORDER BY id");
  for (const id of ids) await assert.rejects(ack(id, "hook"), code("E_ROLE_FORBIDDEN"));
  assert.deepEqual(await store.all("SELECT * FROM attention ORDER BY id"), before, "0 records changed");
  let accepted = 0;
  for (const [i, id] of ids.entries()) {
    const r = await ack(id, i % 2 === 0 ? "desktop" : "cli");
    assert.equal(r.resolution, "acknowledged");
    accepted += 1;
  }
  console.log(`# M20-C11 acknowledge: hook_refused=20/20 user_accepted=${accepted}/20`);
  assert.equal(accepted, 20);
});

// KAI-127: acknowledged_at is the unread state the status colors read (ready for review until viewed).
// A turn end inside the 10 s debounce reopens the last record, acknowledgment and all, so the reopen
// must be acknowledgeable again. Runs before M20-C8, whose replay then covers the second event.
test("KAI-127: a waiting_input record reopened after its acknowledgment takes a new one; a read or resolved record does not", async () => {
  const s = await running();
  await status(s, "waiting_input");
  const [row] = await rowsOf(s.agent_id);
  const first = await ack(row.id);
  assert.equal(first.changed, true);
  assert.equal((await ack(row.id)).changed, false, "a record read since its last change takes no new acknowledgment");
  // The next turn: running, then a turn end inside the debounce reopens the same record.
  const t0 = Date.parse(first.acknowledged_at);
  await at(t0 + 1000, s, { kind: "activity", source: "hook" });
  await at(t0 + 2000, s, { kind: "status", to: "waiting_input", source: "hook" });
  const [reopened] = await rowsOf(s.agent_id);
  assert.equal(reopened.id, row.id, "the debounce reopened the same record");
  assert.equal(reopened.resolved_at, null);
  assert.equal(reopened.acknowledged_at, t0, "the reopen kept the old acknowledgment");
  assert.ok(reopened.updated_at > reopened.acknowledged_at, "and moved updated_at past it: unread again");
  await new Promise((resolve) => setTimeout(resolve, 5));
  const second = await ack(row.id);
  assert.equal(second.changed, true);
  const [read] = await rowsOf(s.agent_id);
  assert.ok(read.acknowledged_at > t0, "the new acknowledgment moved acknowledged_at forward");
  assert.equal(read.updated_at, read.acknowledged_at, "read again");
  const events = await store.all("SELECT type FROM events WHERE type = 'attention.acknowledged' AND aggregate_id = ?", row.id);
  assert.equal(events.length, 2, "one attention.acknowledged event per acknowledgment");
  // Leaving the state resolves it; a resolved record keeps its acknowledgment.
  await at(t0 + 3000, s, { kind: "activity", source: "hook" });
  const [cleared] = await rowsOf(s.agent_id);
  assert.equal(cleared.resolution, "cleared");
  assert.equal((await ack(row.id)).changed, false, "a resolved record takes no new acknowledgment");
  assert.equal((await rowsOf(s.agent_id))[0].acknowledged_at, read.acknowledged_at);
});

test("M20-C8: replaying attention.* events rebuilds the table row for row, with 10 raise_unapplied events that change no row", async () => {
  // 8 more unapplied raises beside the 2 the C2 sequences made (tests run in file order).
  const s = await running();
  await exit(s, "exited", { code: 0 });
  for (let i = 0; i < 8; i += 1) await raise(s, i % 2 === 0 ? "question" : "other", `late ${i}`);
  const events = (await store.all("SELECT seq, type, payload_json FROM events WHERE type LIKE 'attention.%' ORDER BY seq")).map((e) => ({ seq: e.seq, type: e.type, payload: JSON.parse(e.payload_json) }));
  const unapplied = events.filter((e) => e.type === "attention.raise_unapplied").length;
  assert.ok(unapplied >= 10, `${unapplied} raise_unapplied events`);
  const rebuilt = [...rebuildAttention(events).values()].sort((a, b) => (a.id < b.id ? -1 : 1));
  const table = await store.all("SELECT * FROM attention ORDER BY id");
  assert.equal(rebuilt.length, table.length);
  assert.deepEqual(rebuilt, table);
  const sixty = table.find((r) => r.summary === "raise 60");
  assert.equal(sixty.raise_count, 60);
  console.log(`# M20-C8 replay: events=${events.length} raise_unapplied=${unapplied} rows=${table.length} mismatches=0`);
});
