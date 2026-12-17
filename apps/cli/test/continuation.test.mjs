// Focused regressions for prototype reconciliation. The scripted daemon proves
// CLI receipts, not provider launch behavior; that requires the real workflow.
import assert from "node:assert/strict";
import { test } from "node:test";
import { EXIT, providerCreateBody, run } from "@kairos/cli";
import { cli, startFake } from "./fake-kairosd.mjs";

test("provider create sends the launch-owned workspace contract without Phase 0 fields", () => {
  const input = { task: "task", agent: null, provider: "generic", argv: ["/bin/cat"], cols: 80, rows: 24 };
  assert.deepEqual(providerCreateBody(input), {
    task_id: "task", agent_id: null, provider: "generic", provider_options: { argv: ["/bin/cat"] }, cols: 80, rows: 24,
  });
  assert.deepEqual(providerCreateBody({ ...input, provider: "codex", agent: "existing", repository: "repo", base: "main", binary: "/opt/codex", codexHome: "/Users/test/.codex", argv: ["--model", "example"] }), {
    task_id: "task", agent_id: "existing", repository_id: "repo", base: "main", provider: "codex",
    provider_options: { binary: "/opt/codex", codex_home: "/Users/test/.codex", argv: ["--model", "example"] }, cols: 80, rows: 24,
  });
  assert.deepEqual(providerCreateBody({ ...input, provider: "kimi", binary: "/Users/test/.kimi-code/bin/kimi", argv: ["--yolo"] }), {
    task_id: "task", agent_id: null, provider: "kimi",
    provider_options: { binary: "/Users/test/.kimi-code/bin/kimi", argv: ["--yolo"] }, cols: 80, rows: 24,
  });
  // KAI-105: Claude takes an optional absolute binary; without one kairosd runs the installed claude.
  assert.deepEqual(providerCreateBody({ ...input, provider: "claude", binary: "/Users/test/.local/bin/claude", argv: ["--model", "claude-haiku-4-5"] }), {
    task_id: "task", agent_id: null, provider: "claude",
    provider_options: { binary: "/Users/test/.local/bin/claude", argv: ["--model", "claude-haiku-4-5"] }, cols: 80, rows: 24,
  });
  assert.deepEqual(providerCreateBody({ ...input, provider: "claude", argv: [] }).provider_options, { argv: [] });
});

test("provider options reject incompatible flags before connecting or journaling", async () => {
  const cases = [
    [["--provider", "generic"], /needs the command/],
    [["--provider", "codex"], /needs --binary with an absolute path/],
    [["--provider", "codex", "--binary", "codex"], /absolute path/],
    [["--provider", "generic", "--cwd", "/tmp", "--", "/bin/cat"], /--cwd is unavailable/],
    [["--provider", "generic", "--env", "A=B", "--", "/bin/cat"], /--env is unavailable/],
    [["--provider", "generic", "--resume-arg", "x", "--", "/bin/cat"], /--resume-arg is unavailable/],
    [["--provider", "generic", "--binary", "/bin/cat", "--", "/bin/cat"], /need --provider codex/],
    [["--provider", "claude", "--binary", "claude"], /absolute path/],
    [["--provider", "claude", "--codex-home", "/tmp/x"], /--codex-home needs --provider codex/],
    [["--provider", "kimi"], /needs --binary with an absolute path/],
    [["--provider", "kimi", "--binary", "kimi"], /absolute path/],
    [["--provider", "kimi", "--binary", "/bin/kimi", "--codex-home", "/tmp/x"], /--codex-home needs --provider codex/],
    [["--provider", "unknown"], /unsupported --provider/],
    [["--agent", "a", "--repository", "r", "--", "/bin/cat"], /--repository needs --provider/],
  ];
  for (const [args, message] of cases) {
    const r = await cli(run, ["session", "create", "--task", "t", ...args]);
    assert.equal(r.code, EXIT.usage, r.err);
    assert.match(r.err, message);
  }
});

test("resume replays a lost answer and journal retry without a second spawn", async (t) => {
  const fake = await startFake(t, { servesReceipts: true });
  const original = await cli(run, ["session", "create", "--support", fake.support, "--task", "t", "--agent", "a", "--resume-arg", "/bin/cat", "--json", "--", "/bin/cat"]);
  assert.equal(original.code, EXIT.ok, original.err);
  const key = original.json().response.body;
  fake.sessions[0].state = "exited";
  fake.faults.dropAfterEffect = 1;
  const resumed = await cli(run, ["session", "resume", key.session_id, "--support", fake.support, "--json"]);
  assert.equal(resumed.code, EXIT.ok, resumed.err);
  const result = resumed.json();
  assert.equal(result.response.body.session_id, key.session_id);
  assert.equal(result.response.body.runtime_epoch, key.runtime_epoch + 1);
  assert.equal(result.receipt.type, "session.resume");
  assert.equal(result.receipt.replayed, true);
  assert.equal(result.attempts, 2);
  assert.deepEqual(fake.requests.filter((r) => r.type === "session.resume"), Array(2).fill({ type: "session.resume", command_id: result.command_id }));
  const retry = await cli(run, ["retry", result.command_id, "--support", fake.support, "--json"]);
  assert.equal(retry.code, EXIT.ok, retry.err);
  assert.equal(retry.json().receipt.replayed, true);
  assert.equal(fake.effects.spawns.get(result.command_id), 1);
});

test("resume refusal is visible and invalid invocation cannot send a command", async (t) => {
  const fake = await startFake(t);
  const key = fake.seed();
  const refused = await cli(run, ["session", "resume", key.session_id, "--support", fake.support, "--json"]);
  assert.equal(refused.code, EXIT.refused, refused.err);
  assert.equal(refused.json().response.error.code, "E_RESUME_NOT_AVAILABLE");
  const sent = fake.requests.length;
  for (const args of [[], [key.session_id, "extra"], [key.session_id, "--epoch", "1"], [key.session_id, "--", "extra"]]) {
    const r = await cli(run, ["session", "resume", ...args]);
    assert.equal(r.code, EXIT.usage, r.err);
  }
  assert.equal(fake.requests.length, sent);
});
