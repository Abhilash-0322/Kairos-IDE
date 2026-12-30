// Agent permission modes (permissions.ts): each adapter adds the flags its reviewed manifest entry
// verifies for the chosen mode, before the user's own arguments, on launch and on resume. An entry
// that does not verify a mode falls back to "ask" with a notice, never to a broader mode.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PERMISSION_MODES, claudeAdapter, codexAdapter, isPermissionMode, isRefusal, kimiAdapter, loadManifest, permissionPlan, parseKimiWireLine, storedArgv,
} from "@kairos/providers";

const manifest = loadManifest();
const entry = (provider, range) => manifest.find((e) => e.provider === provider && (range === undefined || e.version_range === range));
const codex = entry("codex", ">=0.165.0 <0.166.0");
const kimi = entry("kimi", ">=2.8.1 <2.9.0");
const claude = entry("claude", ">=2.1.332 <2.2.0");
const SID = "0193a0c0-0000-7000-8000-0000000000aa";
const THREAD = "0193a0c0-0000-7000-8000-0000000000bb";
const BASE = { session_id: SID, runtime_epoch: 1, cwd: "/Users/x/kairos/worktrees/kai-1" };
const CODEX = { ...BASE, binary: "/opt/homebrew/bin/codex", codex_home: "/Users/x/.codex", runtime_version: "0.165.0" };
const KIMI = { ...BASE, binary: "/Users/x/.kimi-code/bin/kimi" };
const CLAUDE = { ...BASE, binary: "/Users/x/.local/bin/claude", claude_hooks: null };

const argvOf = (spec) => { assert.ok(!isRefusal(spec), JSON.stringify(spec)); return storedArgv(spec); };
const after = (argv, flag) => argv[argv.indexOf(flag) + 1];

test("permission wire values include Claude-specific modes", () => {
  assert.deepEqual(PERMISSION_MODES, ["ask", "auto", "bypass", "acceptEdits", "plan", "dontAsk"]);
  for (const bad of ["yolo", "", null, undefined, "ASK"]) assert.equal(isPermissionMode(bad), false);
});

test("kimi: default adds nothing, Ask When Needed is --yolo, Never Ask is --auto, each before the user's argv and on resume", () => {
  assert.deepEqual(argvOf(kimiAdapter.launchSpec({ ...KIMI, argv: ["-m", "k3"] }, kimi)), [KIMI.binary, "-m", "k3"]);
  assert.deepEqual(argvOf(kimiAdapter.launchSpec({ ...KIMI, permissions: "ask", argv: ["-m", "k3"] }, kimi)), [KIMI.binary, "-m", "k3"]);
  assert.deepEqual(argvOf(kimiAdapter.launchSpec({ ...KIMI, permissions: "auto", argv: ["-m", "k3"] }, kimi)), [KIMI.binary, "--yolo", "-m", "k3"]);
  assert.deepEqual(argvOf(kimiAdapter.launchSpec({ ...KIMI, permissions: "bypass", argv: ["-m", "k3"] }, kimi)), [KIMI.binary, "--auto", "-m", "k3"]);
  assert.deepEqual(argvOf(kimiAdapter.resumeSpec({ ...KIMI, permissions: "bypass", provider_session_id: "session_5faeebce-a084-425c-97f2-7c04b99e988f" }, kimi)), [KIMI.binary, "--session", "session_5faeebce-a084-425c-97f2-7c04b99e988f", "--auto"]);
});

test("codex: ask keeps workspace-write and on-request; auto never asks inside the sandbox; full access drops both", () => {
  const ask = argvOf(codexAdapter.launchSpec(CODEX, codex));
  assert.equal(after(ask, "-s"), "workspace-write");
  assert.equal(after(ask, "-a"), "on-request");
  assert.deepEqual(argvOf(codexAdapter.launchSpec({ ...CODEX, permissions: "ask" }, codex)), ask, "explicit ask is today's launch");
  const yolo = argvOf(codexAdapter.launchSpec({ ...CODEX, permissions: "auto" }, codex));
  assert.equal(after(yolo, "-s"), "workspace-write");
  assert.equal(after(yolo, "-a"), "never");
  const bypass = codexAdapter.launchSpec({ ...CODEX, permissions: "bypass" }, codex);
  const argv = argvOf(bypass);
  assert.equal(after(argv, "-s"), "danger-full-access");
  assert.equal(after(argv, "-a"), "never");
  assert.equal(argv.filter((a) => a === "-s").length, 1, "one sandbox flag");
  assert.equal(argv.filter((a) => a === "-a").length, 1, "one approval flag");
  assert.ok(!argv.includes("--dangerously-bypass-approvals-and-sandbox"), "the forbidden flag is never used");
  assert.ok(bypass.notices.some((n) => /without approvals or a sandbox/.test(n)));
  const resumed = argvOf(codexAdapter.resumeSpec({ ...CODEX, permissions: "auto", provider_session_id: THREAD }, codex));
  assert.equal(after(resumed, "-a"), "never", "a resume keeps the mode");
});

test("codex: the user still cannot pass the forbidden bypass flag themselves", () => {
  const refused = codexAdapter.launchSpec({ ...CODEX, permissions: "bypass", argv: ["--dangerously-bypass-approvals-and-sandbox"] }, codex);
  assert.ok(isRefusal(refused));
  assert.equal(refused.code, "E_FORBIDDEN_FLAG");
});

test("claude: manual, auto, and skip flags; bypass also skips the warning through a Kairos --settings value", () => {
  const ask = argvOf(claudeAdapter.launchSpec({ ...CLAUDE, argv: ["--model", "opus"] }, claude));
  assert.equal(after(ask, "--permission-mode"), "manual");
  assert.ok(ask.indexOf("--permission-mode") < ask.indexOf("--model"), "the mode goes before the user's argv");
  assert.equal(after(argvOf(claudeAdapter.launchSpec({ ...CLAUDE, permissions: "auto" }, claude)), "--permission-mode"), "auto");
  const bypass = argvOf(claudeAdapter.launchSpec({ ...CLAUDE, permissions: "bypass" }, claude));
  assert.ok(bypass.includes("--dangerously-skip-permissions"));
  assert.ok(!bypass.includes("--permission-mode"));
  assert.deepEqual(JSON.parse(after(bypass, "--settings")), { skipDangerousModePermissionPrompt: true });
  const userSettings = argvOf(claudeAdapter.launchSpec({ ...CLAUDE, permissions: "bypass", argv: ["--settings", "{}"] }, claude));
  assert.equal(userSettings.filter((a) => a === "--settings").length, 1, "never a second --settings beside the user's own");
});

test("an entry that does not verify a mode falls back to ask with a notice, never to a broader mode", () => {
  const unverified = structuredClone(kimi);
  delete unverified.launch.permission_modes;
  assert.deepEqual(permissionPlan(unverified, "bypass", "Kimi"), { mode: "ask", args: [], notice: "Never Ask is not verified for this Kimi version; the CLI's configured default applies." });
  const spec = kimiAdapter.launchSpec({ ...KIMI, permissions: "auto" }, unverified);
  assert.deepEqual(argvOf(spec), [KIMI.binary]);
  assert.ok(spec.notices.some((n) => /Ask When Needed is not verified/.test(n)));
  const codexUnverified = structuredClone(codex);
  codexUnverified.launch.permission_modes = { ...codexUnverified.launch.permission_modes, state: "documented" };
  const c = argvOf(codexAdapter.launchSpec({ ...CODEX, permissions: "bypass" }, codexUnverified));
  assert.equal(after(c, "-s"), "workspace-write", "an unverified bypass keeps the sandbox");
  assert.equal(after(c, "-a"), "on-request");
});


test("Claude-specific choices map to their own flags on launch and resume", () => {
  for (const permissions of ["acceptEdits", "plan", "dontAsk"]) {
    for (const method of ["launchSpec", "resumeSpec"]) {
      const argv = argvOf(claudeAdapter[method]({ ...CLAUDE, permissions, provider_session_id: "6f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f" }, claude));
      assert.equal(after(argv, "--permission-mode"), permissions);
      assert.ok(!argv.includes("--dangerously-skip-permissions"));
    }
  }
});

for (const [version, range] of [["2.9.0", ">=2.9.0 <2.10.0"], ["2.10.0", ">=2.10.0 <2.11.0"], ["2.11.1", ">=2.11.1 <2.12.0"], ["2.12.0", ">=2.12.0 <2.13.0"]]) test(`Kimi ${version} selects a reviewed entry and keeps Settings permission flags on launch and resume`, async () => {
  const probe = await kimiAdapter.probe({ os: "macos", binary: KIMI.binary, run: async () => ({ code: 0, stdout: `${version}\n`, stderr: "", timedOut: false }) });
  assert.equal(probe.matched, true);
  assert.equal(probe.entry.version_range, range);
  for (const [permissions, flags] of [["ask", []], ["auto", ["--yolo"]], ["bypass", ["--auto"]]]) {
    for (const method of ["launchSpec", "resumeSpec"]) {
      const spec = kimiAdapter[method]({ ...KIMI, permissions, argv: ["-m", "kimi-code/k3"], provider_session_id: "session_5faeebce-a084-425c-97f2-7c04b99e988f" }, probe.entry);
      const session = method === "resumeSpec" ? ["--session", "session_5faeebce-a084-425c-97f2-7c04b99e988f"] : [];
      assert.deepEqual(argvOf(spec), [KIMI.binary, ...session, ...flags, "-m", "kimi-code/k3"]);
      assert.ok(!spec.notices.some((n) => /not verified|generic behavior/.test(n)));
    }
  }
});

test("an unsupported Claude mode falls back to explicit Manual, even if the CLI defaults to Auto", () => {
  const unverified = structuredClone(claude);
  delete unverified.launch.permission_modes.value.acceptEdits;
  assert.deepEqual(permissionPlan(unverified, "acceptEdits", "Claude").args, ["--permission-mode", "manual"]);
});


for (const range of [">=2.9.0 <2.10.0", ">=2.10.0 <2.11.0", ">=2.11.1 <2.12.0", ">=2.12.0 <2.13.0"]) test(`Kimi ${range} wire schema retains running, approval, input, and blocked status`, () => {
  const m = entry("kimi", range);
  assert.ok(kimiAdapter.transcriptSource(m));
  for (const [event, state] of [
    [{ type: "turn.prompt", turnId: 1 }, "running"],
    [{ type: "context.append_loop_event", event: { type: "step.begin" } }, "running"],
    [{ type: "interaction.request", kind: "approval", id: "a" }, "waiting_approval"],
    [{ type: "interaction.request", kind: "question", id: "q" }, "waiting_input"],
    [{ type: "interaction.request", kind: "user_tool", id: "u" }, "waiting_input"],
    [{ type: "interaction.resolved", id: "a" }, "running"],
    ...["completed", "cancelled", "blocked"].map((reason) => [{ type: "turn.ended", reason, turnId: 1 }, "waiting_input"]),
    ...["failed"].map((reason) => [{ type: "turn.ended", reason, turnId: 1 }, "blocked"]),
  ]) {
    const result = parseKimiWireLine(JSON.stringify({ ...event, agentId: "main", time: 100 }), BASE, m, 100);
    assert.equal(result.problem, null);
    assert.equal(result.observation.state, state, JSON.stringify(event));
  }
});
