// M8-C6: stage mapping (KAI-034, outline 1.3). 9 of 9 stages map to the master plan's status
// through agent.report_stage; 100% of stage reports with no artifact, a missing one, or one
// failing containment are refused and write nothing. A closed task records the report and
// refuses the status change.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { STAGES, resolveArtifact, stageToStatus } from "@kairos/domain";
import { code, openIdentityStore, seed } from "./identity-helpers.mjs";

let store;
const dir = mkdtempSync(join(tmpdir(), "kairos-stage-"));
const roots = { workspace: join(dir, "ws"), task: join(dir, "task") };
before(async () => {
  store = await openIdentityStore();
  mkdirSync(join(roots.workspace, "evidence"), { recursive: true });
  mkdirSync(roots.task, { recursive: true });
  writeFileSync(join(dir, "outside.txt"), "outside");
  symlinkSync(join(dir, "outside.txt"), join(roots.workspace, "evidence", "link.txt"));
});
after(async () => {
  await store?.close();
  rmSync(dir, { recursive: true, force: true });
});

/** What kairosd does for agent.report kind "stage": resolve under the containment rule, then report. */
function report(agent_id, stage, ref) {
  const resolved = resolveArtifact(ref, roots);
  const args = resolved.ok
    ? { agent_id, stage, evidence: "resolved", artifact: { root: resolved.root, path: resolved.path, sha256: resolved.sha256, command: resolved.command } }
    : { agent_id, stage, evidence: resolved.evidence, artifact: null };
  return store.run("agent.report_stage", args);
}

test("M8-C6: 9 of 9 stages set the master plan's task status through a stage report", async () => {
  const { task } = await seed(store);
  const s = await store.run("session.create", { task_id: task.task_id, agent_id: null, provider: "generic" });
  let mapped = 0;
  for (const stage of STAGES) {
    writeFileSync(join(roots.workspace, "evidence", `${stage}.md`), `evidence for ${stage}`);
    const out = await report(s.agent_id, stage, { path: `evidence/${stage}.md` });
    const taskNow = await store.query("task.get", { task_id: task.task_id });
    assert.equal(out.stage, stage);
    assert.equal(taskNow.status, stageToStatus(stage), stage);
    assert.equal(taskNow.agents[0].stage, stage);
    mapped += 1;
  }
  const events = await store.all("SELECT payload_json FROM events WHERE type = 'agent.stage_reported' AND aggregate_id = ?", s.agent_id);
  assert.equal(events.length, 9);
  assert.match(JSON.parse(events[0].payload_json).artifact.sha256, /^[0-9a-f]{64}$/);
  console.log(`# M8-C6 stage reports: mapped=${mapped}/9`);
  assert.equal(mapped, 9);
});

test("M8-C6: 100% of stage reports with no, missing, or uncontained artifacts are refused with no write", async () => {
  const { task } = await seed(store);
  const s = await store.run("session.create", { task_id: task.task_id, agent_id: null, provider: "generic" });
  const before = await store.snapshot();
  const cases = [
    null,
    { path: "evidence/does-not-exist.md" },
    { path: "../outside.txt" },
    { path: join(dir, "outside.txt") },
    { path: "evidence/link.txt" },
    { path: "evidence" },
    { command: "make test", output_path: "../../etc/passwd" },
  ];
  let refused = 0;
  for (const stage of ["planning", "testing", "qa"]) {
    for (const ref of cases) {
      await assert.rejects(report(s.agent_id, stage, ref), code("E_STAGE_EVIDENCE"));
      refused += 1;
    }
  }
  // A caller that claims "resolved" without a hashed artifact is refused too.
  await assert.rejects(store.run("agent.report_stage", { agent_id: s.agent_id, stage: "qa", evidence: "resolved", artifact: null }), code("E_STAGE_EVIDENCE"));
  await assert.rejects(store.run("agent.report_stage", { agent_id: s.agent_id, stage: "qa", evidence: "resolved", artifact: { root: "workspace", path: "/x", sha256: "nothex" } }), code("E_STAGE_EVIDENCE"));
  refused += 2;
  assert.deepEqual(await store.snapshot(), before);
  console.log(`# M8-C6 refused stage reports: refused=${refused}/${cases.length * 3 + 2} tables_changed=0`);
});

test("section 5.1: on a closed task a stage report is recorded and its status change refused (E_TASK_CLOSED)", async () => {
  const { task } = await seed(store);
  const s = await store.run("session.create", { task_id: task.task_id, agent_id: null, provider: "generic" });
  await store.run("task.update", { task_id: task.task_id, status: "cancelled" }, { expected_revision: 0 });
  writeFileSync(join(roots.workspace, "evidence", "late.md"), "late");
  const out = await report(s.agent_id, "testing", { path: "evidence/late.md" });
  assert.deepEqual(out.task_status, { refused: "E_TASK_CLOSED" });
  assert.equal((await store.query("agent.get", { agent_id: s.agent_id })).stage, "testing");
  assert.equal((await store.query("task.get", { task_id: task.task_id })).status, "cancelled");
});

test("section 5.2: with several agents on one task, the latest stage report sets the task status", async () => {
  const { task } = await seed(store);
  const a = await store.run("session.create", { task_id: task.task_id, agent_id: null, provider: "generic" });
  const b = await store.run("session.create", { task_id: task.task_id, agent_id: null, provider: "generic" });
  writeFileSync(join(roots.workspace, "evidence", "x.md"), "x");
  await report(a.agent_id, "qa", { path: "evidence/x.md" });
  assert.equal((await store.query("task.get", { task_id: task.task_id })).status, "qa");
  await report(b.agent_id, "implementation", { path: "evidence/x.md" });
  assert.equal((await store.query("task.get", { task_id: task.task_id })).status, "in-progress");
});

test("section 5.1: task.update needs the expected revision; a stale one is E_REVISION_CONFLICT; an agent cannot reopen", async () => {
  const { task } = await seed(store);
  await assert.rejects(store.run("task.update", { task_id: task.task_id, title: "x" }), code("E_INVALID_ARGUMENT"));
  await store.run("task.update", { task_id: task.task_id, title: "renamed" }, { expected_revision: 0 });
  // The storage worker answers S_REVISION, which kairosd maps to E_REVISION_CONFLICT (M5 section 5.3).
  await assert.rejects(store.run("task.update", { task_id: task.task_id, title: "again" }, { expected_revision: 0 }), code("S_REVISION"));
  await store.run("task.update", { task_id: task.task_id, status: "resolved" }, { expected_revision: 1 });
  await assert.rejects(store.run("task.update", { task_id: task.task_id, status: "in-progress" }, { expected_revision: 2, client_role: "hook" }), code("E_TASK_CLOSED"));
  await assert.rejects(store.run("task.update", { task_id: task.task_id, status: "cancelled" }, { expected_revision: 2 }), code("E_TASK_CLOSED"));
  assert.equal((await store.run("task.update", { task_id: task.task_id, status: "backlog" }, { expected_revision: 2 })).status, "backlog");
});
