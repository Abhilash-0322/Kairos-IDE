// ECX-030: `kairos agent approvals` and `kairos agent approve` without a connection: the usage rules,
// the agent-shell refusal, and the lines they print. The whole path over a real PTY host is
// agent-approvals-host.test.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { EXIT, run, USAGE } from "@kairos/cli";
import { answerLines, listLines } from "../dist/approvals.js";

const ID = "01a27b66-0000-7000-8000-000000000001";
async function kairos(args, env = {}) {
  let err = "";
  const code = await run([...args, "--support", "/nonexistent-kairos"], { io: { out: () => {}, err: (s) => (err += s) }, env, sleep: () => Promise.resolve() });
  return { code, err };
}

test("approve needs a target, never mixes --all with one, and takes --risky only by agent id", async () => {
  for (const [args, message] of [
    [[], /needs agent ids, --task, --project, or --all/],
    [["--all", "--task", "KAI-1"], /use --all alone/],
    [["--all", "--risky"], /name each agent_id/],
    [["--task", "KAI-1", "--risky"], /name each agent_id/],
    [["KAI-1"], /is not an agent_id; name a task with --task/],
  ]) {
    const result = await kairos(["agent", "approve", ...args]);
    assert.equal(result.code, EXIT.usage, args.join(" "));
    assert.match(result.err, message);
  }
  assert.match(USAGE, /kairos agent approvals \[<agent_id>\.\.\.\]/);
  assert.match(USAGE, /kairos agent approve \(<agent_id>\.\.\./);
});

test("an agent's tool shell cannot approve", async () => {
  const result = await kairos(["agent", "approve", ID], { KAIROS_REPORT_TOKEN: "x" });
  assert.equal(result.code, EXIT.usage);
  assert.match(result.err, /an agent cannot approve permission prompts/);
});

test("the lines name the agent, the command, and what happened", () => {
  const row = { agent_id: ID, agent_title: "Review W01", provider: "codex", task_key: "KAI-7", detail: "Would you like to run the following command?\n$ gh run view 1\n  --log", risk: null, truncated: false };
  const risky = { ...row, provider: "claude", agent_title: null, detail: "Bash command\nrm -rf build", risk: "recursive delete", truncated: true };
  assert.deepEqual(listLines({ prompts: [row, risky], scanned: 5, unreadable: [{ agent_id: ID, task_key: "KAI-8", reason: "busy" }] }), [
    "2 open permission prompts; 5 live agents read",
    `open  KAI-7 · ${ID} "Review W01" · codex · $ gh run view 1 --log`,
    `held: recursive delete  KAI-7 · ${ID} · claude · Bash command rm -rf build (cut short on screen)`,
    `unreadable  KAI-8 · ${ID} · busy`,
  ]);
  assert.deepEqual(answerLines({ results: [{ ...row, outcome: "approved", note: null, asks_again: true }, { ...risky, outcome: "held", note: "recursive delete", asks_again: false }], scanned: 5, unreadable: [] }), [
    "approved 1 of 2 open permission prompts, held 1; 5 live agents read",
    `approved (asks again)  KAI-7 · ${ID} "Review W01" · codex · $ gh run view 1 --log`,
    `held (recursive delete)  KAI-7 · ${ID} · claude · Bash command rm -rf build (cut short on screen)`,
    "held prompts: kairos agent approve <agent_id> --risky",
  ]);
  const peer = { ...row, host: { host_id: ID, label: "NODE2", online: true, last_seen: null, state: null, state_at: null, disabled_reason: null } };
  assert.deepEqual(listLines({ prompts: [peer], scanned: 1, unreadable: [{ agent_id: ID, task_key: "KAI-9", reason: "busy", host: peer.host }] }), [
    "1 open permission prompt; 1 live agents read",
    `open  KAI-7 · ${ID} "Review W01" · codex · on NODE2 · $ gh run view 1 --log`,
    `unreadable  KAI-9 · ${ID} · on NODE2 · busy`,
  ]);
});
