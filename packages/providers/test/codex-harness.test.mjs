// SC2: M8-C7's harness runs end to end against a scripted fake Codex, through kairosd and the real
// PTY host. This is a dry run of the harness, not M8-C7 itself: M8-C7 needs 5 real Codex sessions,
// daytime and supervised, in an isolated CODEX_HOME with a fresh login (reported PARTIAL until then).
// Runs only when KAIROS_PTY_BIN names a host binary, and then only through `pnpm run heavy`.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const HOST_BIN = process.env.KAIROS_PTY_BIN;
const skip = HOST_BIN ? false : "needs a PTY host binary in KAIROS_PTY_BIN (run through pnpm run heavy)";
const HARNESS = fileURLToPath(new URL("../scripts/codex-live.mjs", import.meta.url));
const FAKE = fileURLToPath(new URL("./fixtures/fake-codex.mjs", import.meta.url));

function run(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [HARNESS, ...args], { env: { ...process.env, KAIROS_PTY_BIN: HOST_BIN }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("exit", (code) => resolve({ code, out }));
  });
}

test("SC2: the M8-C7 harness runs 5 sessions end to end against a scripted fake Codex", { skip, timeout: 240_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kai036-c7dry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // The binary must be an absolute path that runs with PATH=/usr/bin:/bin, like a real install.
  const codex = join(dir, "codex");
  writeFileSync(codex, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`);
  chmodSync(codex, 0o755);
  const home = join(dir, "codex-home");
  const out = join(dir, "evidence.json");
  mkdirSync(home);

  const { code, out: log } = await run(["--codex", codex, "--codex-home", home, "--sessions", "5", "--out", out]);
  const evidence = JSON.parse(readFileSync(out, "utf8"));
  assert.equal(code, 0, log);
  assert.equal(evidence.pass, true);
  assert.deepEqual(evidence.probe, { version: "0.165.0", matched: true, notice: null });
  assert.equal(evidence.sessions.length, 5);
  for (const s of evidence.sessions) {
    assert.deepEqual(s.states, ["created", "starting", "running"]);
    assert.match(s.provider_session_id, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(s.status.source, "transcript");
    assert.ok(s.status.age_ms >= 0);
    assert.equal(s.final_state, s.ending === "terminate" ? "cancelled" : "sleeping");
    assert.notEqual(s.final_state, "completed");
    assert.equal(s.checks.hook_token_in_env, false);
    assert.equal(s.checks.parent_identity_inherited, false);
    assert.equal(s.checks.report_token_only_as_KAIROS_REPORT_TOKEN, true);
    // The isolated home is under the temp dir, so M11 adds both exclusions; no hook client, so no hook table.
    assert.deepEqual(s.stored_argv.slice(1), ["-C", "<worktree>", "-s", "workspace-write", "-a", "on-request", "-c", "sandbox_workspace_write.exclude_slash_tmp=true", "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true"]);
    assert.equal(s.stored_argv.some((a) => a.startsWith("hooks=")), false);
    assert.deepEqual([s.runtime.provider, s.runtime.version, s.runtime.hooks], ["codex", "0.165.0", "off"], "M13: the runtime version rides every session");
    assert.match(s.runtime.hook_problems.join(), /no installed hook client/);
  }
  assert.deepEqual(evidence.sessions.map((s) => s.ending), ["terminate", "natural_exit", "terminate", "natural_exit", "terminate"]);
  console.log(`# M8-C7 harness dry run: ${log.trim().split("\n").filter((l) => l.includes("session ")).join(" | ")}`);
});

test("the M8-C7 harness refuses the user's own ~/.codex and a relative codex path", { skip }, async () => {
  const userHome = join(process.env.HOME, ".codex");
  const own = await run(["--codex", "/nonexistent/codex", "--codex-home", userHome]);
  assert.equal(own.code, 2);
  assert.match(own.out, existsSync(userHome) ? /refusing the user's own ~\/\.codex/ : /must be an existing directory/);
  const rel = await run(["--codex", "codex", "--codex-home", tmpdir()]);
  assert.equal(rel.code, 2);
  assert.match(rel.out, /absolute codex binary/);
});
