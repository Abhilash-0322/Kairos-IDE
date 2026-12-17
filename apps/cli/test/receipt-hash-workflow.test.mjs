// KAI-156 lane B: every receipted mutation the CLI sends gets back a receipt whose input_hash is
// the hash of the body the CLI sent (M4 section 7.3 rule 3), through a real in-process kairosd.
// Before the fix kairosd hashed a body it had extended (library: the resolved project_id;
// placement: defaulted task_id and provider_session_id), so the CLI printed a false
// "PROBLEM receipt input_hash ... is not this request's ..." on a command that succeeded.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { EXIT, run } from "@kairos/cli";
import { startDaemon } from "../../../services/kairosd/dist/daemon.js";
import { client, socketPath, tempSupport } from "../../../services/kairosd/test/helpers.mjs";
import { seedIdentityStore } from "../../../services/kairosd/test/identity-store.mjs";

async function withKairosd(t, body) {
  const support = tempSupport(t);
  const seed = await seedIdentityStore(support, { tasks: 2 });
  const daemon = await startDaemon({ support, supportOverridden: true, version: "test", strictKsp: true, testNoContextWatch: true });
  try {
    const token = client.readToken(support);
    const deadline = Date.now() + 15_000;
    for (;;) {
      try {
        (await client.waitForReady(socketPath(support), token, { deadlineMs: 2_000 })).client.close();
        break;
      } catch (error) {
        if (Date.now() > deadline) throw error;
      }
    }
    const kairos = async (args) => {
      let out = "";
      let err = "";
      const code = await run([...args, "--support", support, "--json"], { io: { out: (s) => (out += s), err: (s) => (err += s) }, env: { PATH: process.env.PATH, HOME: process.env.HOME }, sleep: () => Promise.resolve() });
      return { code, out, err };
    };
    await body({ support, seed, kairos });
  } finally {
    daemon.stop();
    await daemon.stopped;
  }
}

test("every receipted CLI mutation gets a receipt for the body it sent", { timeout: 120_000 }, async (t) => {
  await withKairosd(t, async ({ support, seed, kairos }) => {
    const checked = [];
    const receipted = async (label, args) => {
      const r = await kairos(args);
      assert.equal(r.code, EXIT.ok, `${label}: ${r.err}${r.out}`);
      const result = JSON.parse(r.out);
      assert.ok(result.receipt, `${label}: kairosd returned a receipt`);
      assert.deepEqual(result.receipt_problems, [], `${label}: ${result.receipt_problems.join("; ")}`);
      checked.push(label);
      return result.response.body;
    };
    const key = seed.tasks[0].key;
    const agent = seed.agents[0];
    const work = join(support, "..", `receipt-work-${Date.now()}`);
    mkdirSync(work, { recursive: true });
    writeFileSync(join(work, "out.txt"), "ok\n");

    await receipted("agent.update", ["agent", "update", agent.agent_id, "--revision", String(agent.revision), "--title", "Receipt probe"]);
    await receipted("agent.activity", ["agent", "activity", agent.agent_id, "probing receipts"]);
    await receipted("library.commit --text", ["library", "commit", "notes/a.md", "--text", "# A\n", "--task", key]);
    await receipted("library.commit --file", ["library", "commit", "runs/out.txt", "--file", join(work, "out.txt"), "--task", seed.tasks[0].task_id]);
    await receipted("library.document", ["library", "document", join(work, "out.txt"), "--task", key]);
    const linked = await receipted("library.link", ["library", "link", "https://example.com/spec", "--label", "Spec", "--task", key]);
    await receipted("library.unlink", ["library", "unlink", linked.link.id]);
    await receipted("placement", ["placement", "--prompt", "Probe receipts", "--cwd", work, "--no-create"]);
    await receipted("data.place", ["data", "place", "--scope", "user", "--text", "Receipts name the request they answer."]);
    const project = await receipted("project.create", ["project", "create", "--name", "Receipt probe"]);
    const task = await receipted("task.create", ["task", "create", "--project", project.project_id, "--title", "Probe task", "--summary", "s"]);
    await receipted("task.update", ["task", "update", task.task_id, "--revision", "0", "--title", "Probe task 2"]);
    await receipted("task.status", ["task", "status", key, "in-progress"]);
    await receipted("library.export", ["library", "export", "--task", key, "--dest", work]);
    const added = await receipted("schedule.add", ["schedule", "add", key, "Probe", "Probe prompt", "--in", "60"]);
    await receipted("schedule.retime", ["schedule", "retime", added.schedule.id, "--in", "90"]);
    await receipted("schedule.cancel", ["schedule", "cancel", added.schedule.id]);
    await receipted("report.schedule_set", ["report", "schedule", "set", "token_usage", "--daily", "09:00"]);
    await receipted("development.mutate", ["development", seed.projects[0].project_id, "enable"]);
    await receipted("data.ensure", ["data", "ensure"]);
    assert.ok(checked.length >= 9);
  });
});
