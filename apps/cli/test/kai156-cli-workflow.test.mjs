// KAI-156 lane B against a real in-process kairosd: `session list --task` takes a key (any case)
// or a task_id; `agent get` shows the revision `agent update` needs; `library delete` removes an
// artifact (every version of its name and the stored files nothing else names) or a link, is
// receipted (a replay answers the same), refuses a stale --revision, and a second delete is a
// clean not-found. A report token (an agent's role hook) may not delete.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import { EXIT, LIBRARY_USAGE, USAGE, run } from "@kairos/cli";
import { uuidv7 } from "@kairos/storage";
import { startDaemon } from "../../../services/kairosd/dist/daemon.js";
import { client, socketPath, tempSupport } from "../../../services/kairosd/test/helpers.mjs";
import { seedIdentityStore } from "../../../services/kairosd/test/identity-store.mjs";

const sha = (text) => createHash("sha256").update(text).digest("hex");
const blob = (support, text) => join(support, "artifacts", "sha256", sha(text).slice(0, 2), sha(text));

async function withKairosd(t, body) {
  const support = tempSupport(t);
  const seed = await seedIdentityStore(support, { tasks: 2 });
  const tokens = new Map();
  const daemon = await startDaemon({ runtimeTokens: { runtimeToken: (hash) => tokens.get(hash) ?? null }, support, supportOverridden: true, version: "test", strictKsp: true, testNoContextWatch: true });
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
    const kairos = async (args, env = {}) => {
      let out = "";
      let err = "";
      const code = await run([...args, "--support", support], { io: { out: (s) => (out += s), err: (s) => (err += s) }, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env }, sleep: () => Promise.resolve() });
      return { code, out, err, json: () => JSON.parse(out) };
    };
    const reportName = "kai156-report";
    tokens.set(sha(reportName), { kind: "report", task_id: seed.agents[0].task_id, agent_id: seed.agents[0].agent_id, session_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f7081ff", runtime_epoch: 1 });
    await body({ support, seed, kairos, reportToken: reportName });
  } finally {
    daemon.stop();
    await daemon.stopped;
  }
}

test("usage names agent get, library delete, and session list --task <task_id|key>", () => {
  assert.match(USAGE, /kairos agent get <agent_id>/);
  assert.match(USAGE, /kairos session list \[--task <task_id\|key>\]/);
  assert.match(LIBRARY_USAGE, /kairos library delete <artifact_id\|link_id> \[--revision N\]/);
});

test("session list --task takes a key in any case or a task_id; an unknown key is a clean failure", { timeout: 60_000 }, async (t) => {
  await withKairosd(t, async ({ seed, kairos }) => {
    const task = seed.tasks[0];
    const byId = await kairos(["session", "list", "--task", task.task_id, "--json"]);
    assert.equal(byId.code, EXIT.ok, byId.err);
    for (const ref of [task.key, task.key.toLowerCase()]) {
      const byKey = await kairos(["session", "list", "--task", ref, "--json"]);
      assert.equal(byKey.code, EXIT.ok, `${ref}: ${byKey.err}`);
      assert.deepEqual(byKey.json(), byId.json(), `${ref} lists what the task_id lists`);
    }
    const text = await kairos(["session", "list", "--task", task.key]);
    assert.equal(text.code, EXIT.ok, text.err);
    assert.match(text.out, /^session_id {28}epoch {2}size {5}status$/m);
    const unknown = await kairos(["session", "list", "--task", "NOPE-999"]);
    assert.equal(unknown.code, EXIT.failed);
    assert.match(unknown.err, /No task named NOPE-999 exists in this Kairos\./);
    assert.doesNotMatch(unknown.err, /E_SCHEMA/);
  });
});

test("agent get prints the revision agent update --revision takes", { timeout: 60_000 }, async (t) => {
  await withKairosd(t, async ({ seed, kairos }) => {
    const agent = seed.agents[0];
    const task = seed.tasks[0];
    const got = await kairos(["agent", "get", agent.agent_id]);
    assert.equal(got.code, EXIT.ok, got.err);
    assert.match(got.out, new RegExp(`^agent {7}${agent.agent_id}$`, "m"));
    assert.match(got.out, new RegExp(`^task {8}${task.key} ${task.task_id}$`, "m"));
    assert.match(got.out, new RegExp(`^provider {4}${agent.provider}`, "m"));
    assert.match(got.out, /^role {8}engineering \(default\)$/m, "no launch: the default role");
    assert.match(got.out, /^state {7}/m);
    const revision = Number(/^revision {4}(\d+)$/m.exec(got.out)?.[1]);
    assert.ok(Number.isInteger(revision), got.out);
    assert.match(got.out, /^resolution {2}\(open\)$/m);
    assert.match(got.out, /^session {5}/m);

    // The point of agent get: read the revision, then resolve with it.
    const updated = await kairos(["agent", "update", agent.agent_id, "--revision", String(revision), "--title", "Read then write", "--resolve", "completed"]);
    assert.equal(updated.code, EXIT.ok, updated.err);
    const json = await kairos(["agent", "get", agent.agent_id, "--json"]);
    assert.equal(json.code, EXIT.ok, json.err);
    const body = json.json();
    assert.equal(body.agent.revision, revision + 1);
    assert.equal(body.agent.title, "Read then write");
    assert.equal(body.agent.resolution, "completed");
    assert.equal(body.task_key, task.key);
    assert.deepEqual(body.launch_role, { role: "engineering", source: "default" });
    const stale = await kairos(["agent", "update", agent.agent_id, "--revision", String(revision), "--reopen"]);
    assert.notEqual(stale.code, EXIT.ok, "the revision read before the update is stale");
    assert.equal((await kairos(["agent", "update", agent.agent_id, "--revision", String(body.agent.revision), "--reopen"])).code, EXIT.ok);

    assert.equal((await kairos(["agent", "get", uuidv7()])).code, EXIT.refused, "an unknown agent is refused (E_NOT_FOUND)");
    assert.equal((await kairos(["agent", "get", "not-an-id"])).code, EXIT.usage);
  });
});

test("library delete removes every version and unshared stored files, replays its receipt, and a second delete is not found", { timeout: 90_000 }, async (t) => {
  await withKairosd(t, async ({ support, seed, kairos, reportToken }) => {
    const key = seed.tasks[0].key;
    const commit = async (name, text) => {
      const r = await kairos(["library", "commit", name, "--text", text, "--task", key, "--json"]);
      assert.equal(r.code, EXIT.ok, r.err);
      return r.json().response.body.artifact;
    };
    const v1 = await commit("reports/smoke.md", "# Smoke 1\n");
    const v2 = await commit("reports/smoke.md", "# Smoke 2\n");
    const shared = await commit("reports/copy.md", "# Smoke 1\n"); // the same bytes as v1 under another name
    assert.equal(v2.supersedes, v1.id);
    const listed = async () => (await kairos(["library", "list", "--task", key, "--json"])).json();
    assert.deepEqual((await listed()).artifacts.map((a) => a.id).sort(), [v2.id, shared.id].sort());

    // A stale revision changes nothing; the name has two versions, so its revision is 1.
    const stale = await kairos(["library", "delete", v2.id, "--revision", "0"]);
    assert.equal(stale.code, EXIT.refused);
    assert.match(stale.err + stale.out, /E_REVISION_CONFLICT/);

    // An agent's report token may not delete; the CLI uses its own token, so this still works from an agent's shell.
    const commandId = uuidv7();
    const deleted = await kairos(["library", "delete", v1.id, "--revision", "1", "--command-id", commandId, "--json"], { KAIROS_REPORT_TOKEN: reportToken });
    assert.equal(deleted.code, EXIT.ok, deleted.err);
    const result = deleted.json();
    assert.deepEqual(result.receipt_problems, []);
    assert.equal(result.receipt.type, "library.delete");
    assert.equal(result.response.body.item, "artifact");
    assert.equal(result.response.body.versions, 2);
    assert.equal(result.response.body.artifact.id, v2.id, "an older version's id deletes the whole name");
    assert.equal(result.response.body.blobs_removed, 1, "v2's bytes go; v1's stay, another name holds them");
    assert.equal(existsSync(blob(support, "# Smoke 2\n")), false);
    assert.equal(existsSync(blob(support, "# Smoke 1\n")), true);
    assert.deepEqual((await listed()).artifacts.map((a) => a.id), [shared.id]);
    const history = (await kairos(["library", "list", "--task", key, "--history", "--json"])).json();
    assert.deepEqual(history.artifacts.map((a) => a.id), [shared.id], "no older version resurfaces");

    // The same command_id replays the receipt; a new delete of the same id is a clean not-found.
    const replay = await kairos(["library", "delete", v1.id, "--revision", "1", "--command-id", commandId, "--json"]);
    assert.equal(replay.code, EXIT.ok, replay.err);
    assert.equal(replay.json().receipt.replayed, true);
    const again = await kairos(["library", "delete", v1.id]);
    assert.equal(again.code, EXIT.refused);
    assert.match(again.err + again.out, /E_NOT_FOUND/);

    // The last name holding the shared bytes takes them with it.
    const text = await kairos(["library", "delete", shared.id]);
    assert.equal(text.code, EXIT.ok, text.err);
    assert.match(text.out, /^library\.delete done$/m);
    assert.match(text.out, /^  deleted     artifact reports\/copy\.md \(1 version\)$/m);
    assert.match(text.out, /^  files       1 stored file removed$/m);
    assert.equal(existsSync(blob(support, "# Smoke 1\n")), false);

    // A link, an unlinked one included, is deleted outright.
    const link = (await kairos(["library", "link", "https://example.com/pr/1", "--label", "PR 1", "--task", key, "--json"])).json().response.body.link;
    assert.equal((await kairos(["library", "unlink", link.id])).code, EXIT.ok);
    const gone = await kairos(["library", "delete", link.id, "--json"]);
    assert.equal(gone.code, EXIT.ok, gone.err);
    assert.equal(gone.json().response.body.item, "link");
    assert.deepEqual((await kairos(["library", "list", "--task", key, "--json"])).json().links, []);

    assert.equal((await kairos(["library", "delete", "not-an-id"])).code, EXIT.usage);
    assert.equal((await kairos(["library", "delete", v1.id, "--revision", "x"])).code, EXIT.usage);
  });
});

test("the registry keeps library.delete from a report token (role hook)", { timeout: 60_000 }, async (t) => {
  await withKairosd(t, async ({ support, seed, kairos, reportToken }) => {
    const art = (await kairos(["library", "commit", "a.md", "--text", "# A\n", "--task", seed.tasks[0].key, "--json"])).json().response.body.artifact;
    const c = await ksp.KspClient.connect(socketPath(support), { strict: true });
    try {
      const hello = await c.hello({ token: reportToken, role: "hook", capabilities: [] });
      assert.equal(hello.ok, true, JSON.stringify(hello.error));
      const refused = await c.request("library.delete", { command_id: uuidv7(), id: art.id });
      assert.equal(refused.ok, false);
      assert.equal(refused.error.code, "E_ROLE_FORBIDDEN", JSON.stringify(refused.error));
    } finally {
      c.close();
    }
    const still = (await kairos(["library", "list", "--task", seed.tasks[0].key, "--json"])).json();
    assert.deepEqual(still.artifacts.map((a) => a.id), [art.id]);
  });
});
