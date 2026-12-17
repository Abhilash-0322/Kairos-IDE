// The Kimi adapter (KAI-068), suite `provider-adapters`. Fixtures only: the runner is injected.
import assert from "node:assert/strict";
import { test } from "node:test";
import { gatedValue, isRefusal, isRejection, kimiAdapter, kimiResumeArgs, kimiResumedSessionId, loadManifest, providerView, reviewedResumeEntry, statusPolicyFor, storedArgv } from "@kairos/providers";

const BIN = "/Users/test/.kimi-code/bin/kimi";
const REQ = { session_id: "0193a0c0-0000-7000-8000-0000000000aa", runtime_epoch: 1, cwd: "/Users/x/kairos/worktrees/kai-1", binary: BIN };
const kimi = loadManifest().find((e) => e.provider === "kimi" && e.version_range === ">=2.7.2 <2.8.0");
const kimi28 = loadManifest().find((e) => e.provider === "kimi" && e.version_range === ">=2.8.1 <2.9.0");
const runner = (stdout, code = 0, timedOut = false) => ({ os: "macos", binary: BIN, run: async () => ({ code, stdout, stderr: "", timedOut }) });

test("the probe parses a bare semver and selects the in-range entry", async () => {
  const probe = await kimiAdapter.probe(runner("2.7.2\n"));
  assert.equal(probe.matched, true);
  assert.equal(probe.version, "2.7.2");
  assert.equal(probe.entry.provider, "kimi");
  assert.equal(probe.notice, null);
});

test("a failed probe or an out-of-range version gives the unknown entry and a notice", async () => {
  for (const r of [runner("", 1), runner("", null, true), runner("kimi 2.7.2")]) {
    const probe = await kimiAdapter.probe(r);
    assert.equal(probe.matched, false);
    assert.match(probe.notice, /every capability is unknown/);
    const spec = kimiAdapter.launchSpec(REQ, probe.entry);
    assert.deepEqual(storedArgv(spec), [BIN], "generic behavior: no Kairos flag from an unknown entry");
    assert.deepEqual(spec.expects, { identity: [], status: ["process", "heuristic"] });
    assert.match(spec.notices.join(), /generic behavior/);
  }
  const probe = await kimiAdapter.probe(runner("2.8.0\n"));
  assert.equal(probe.matched, false);
  assert.match(probe.notice, /2\.8\.0 is outside every reviewed range/);
  for (const v of ["2.11.0", "3.0.0"]) assert.equal((await kimiAdapter.probe(runner(`${v}\n`))).matched, false, v);
});

test("KAI-105: 2.8.1 and later 2.8 patches select the 2.8 entry, whose transcript source ranks", async () => {
  for (const v of ["2.8.1", "2.8.9"]) {
    const probe = await kimiAdapter.probe(runner(`${v}\n`));
    assert.equal(probe.matched, true, v);
    assert.deepEqual(probe.entry, kimi28, v);
  }
  assert.deepEqual((await kimiAdapter.probe(runner("2.7.2\n"))).entry, kimi, "2.7.2 keeps its own entry");
  const policy = statusPolicyFor(kimi28);
  assert.deepEqual(Object.fromEntries(Object.entries(policy.sources).map(([k, v]) => [k, v.enabled])), { hook: false, transcript: true, process: true, heuristic: true });
  const spec = kimiAdapter.launchSpec(REQ, kimi28);
  assert.deepEqual(spec.expects.status, ["transcript", "process", "heuristic"]);
  assert.equal(spec.runtime.hooks, "none", "Kimi cannot take Kairos-owned hooks per session (decision D1)");
  assert.deepEqual(storedArgv(spec), [BIN], "no Kairos flag and no hook argv");
  assert.ok(kimiAdapter.transcriptSource(kimi28), "2.8 verifies the wire log");
  assert.equal(kimiAdapter.transcriptSource(kimi), null, "2.7.2 verifies no transcript");
  const unknown = (await kimiAdapter.probe(runner("2.11.0\n"))).entry;
  assert.equal(kimiAdapter.transcriptSource(unknown), null, "an unknown entry never reads a transcript (rule 2)");
  assert.equal(kimiAdapter.stateMap["interaction.request.approval"], "waiting_approval");
});

test("the launch spec is the binary plus the user's own argv, with the report environment", () => {
  const spec = kimiAdapter.launchSpec({ ...REQ, argv: ["--yolo"] }, kimi);
  assert.ok(!isRefusal(spec));
  assert.deepEqual(storedArgv(spec), [BIN, "--yolo"]);
  assert.equal(spec.cwd, REQ.cwd);
  assert.deepEqual(Object.keys(spec.env).sort(), ["KAIROS_REPORT_TOKEN", "KAIROS_RUNTIME_EPOCH", "KAIROS_SESSION_ID"]);
  assert.deepEqual(spec.runtime, { provider: "kimi", version: null, hooks: "none", hook_problems: [] });
  assert.deepEqual(spec.notices, []);
  const policy = statusPolicyFor(kimi);
  assert.deepEqual(Object.fromEntries(Object.entries(policy.sources).map(([k, v]) => [k, v.enabled])), { hook: false, transcript: false, process: true, heuristic: true });
  assert.deepEqual(providerView({ entry: kimi, notice: null }).resume, { by: "relaunch", label: "relaunch: no conversation continuity" });
});

test("a requested context block is named as not implemented, never silently dropped", () => {
  const spec = kimiAdapter.launchSpec({ ...REQ, context: { text: "facts", path: "/tmp/x" } }, kimi);
  assert.match(spec.notices.join(), /context injection is not implemented/);
  assert.deepEqual(storedArgv(spec), [BIN]);
});

test("the launch refuses a non-absolute binary and honors verified forbidden flags", () => {
  const bad = kimiAdapter.launchSpec({ ...REQ, binary: "kimi" }, kimi);
  assert.ok(isRefusal(bad));
  assert.equal(bad.code, "E_INVALID_ARGUMENT");
  const withForbidden = structuredClone(kimi);
  withForbidden.launch.forbidden_flags = { value: ["--environment"], state: "verified-local", source: "test" };
  for (const argv of [["--environment"], ["--environment=prod"]]) {
    const refused = kimiAdapter.launchSpec({ ...REQ, argv }, withForbidden);
    assert.ok(isRefusal(refused));
    assert.equal(refused.code, "E_FORBIDDEN_FLAG");
  }
  assert.ok(!isRefusal(kimiAdapter.launchSpec({ ...REQ, argv: ["--environment"] }, kimi)), "the shipped manifest forbids nothing yet");
});

test("resume is a labeled relaunch of the same argv", () => {
  const spec = kimiAdapter.resumeSpec({ ...REQ, argv: ["--yolo"], provider_session_id: null }, kimi);
  assert.ok(!isRefusal(spec));
  assert.deepEqual(storedArgv(spec), [BIN, "--yolo"]);
  assert.deepEqual(spec.notices, ["relaunch: no conversation continuity"]);
});

test("KAI-159, KAI-233: Kimi 2.8, 2.9 and 2.10 resume the bound session with --session <id>, the permission flags, and no prompt", () => {
  const KS = "session_5faeebce-a084-425c-97f2-7c04b99e988f";
  for (const range of [">=2.8.1 <2.9.0", ">=2.9.0 <2.10.0", ">=2.10.0 <2.11.0"]) {
    const entry = loadManifest().find((e) => e.provider === "kimi" && e.version_range === range);
    assert.equal(gatedValue(entry.resume.by), "conversation_id", range);
    const spec = kimiAdapter.resumeSpec({ ...REQ, runtime_epoch: 2, permissions: "auto", argv: ["-m", "kimi-code/k3", "--session", "session_00000000-0000-0000-0000-000000000000", "-p", "old prompt"], start_args: ["hi"], provider_session_id: KS }, entry);
    assert.ok(!isRefusal(spec), JSON.stringify(spec));
    assert.deepEqual(storedArgv(spec), [BIN, "--session", KS, "--yolo", "-m", "kimi-code/k3"]);
    assert.match(spec.notices.join(), /does not replay 4 launch arguments/);
    // The status driver's resumed-identity check accepts exactly this argv against the binding.
    assert.equal(kimiResumedSessionId(storedArgv(spec), KS), KS);
    assert.equal(kimiAdapter.resumeSpec({ ...REQ, provider_session_id: null }, entry).code, "E_RESUME_NOT_AVAILABLE");
    assert.equal(kimiAdapter.resumeSpec({ ...REQ, provider_session_id: "6f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f" }, entry).code, "E_RESUME_NOT_AVAILABLE");
  }
  assert.deepEqual(kimiResumeArgs(["-S", "-m", "x", "--continue", "--agent", "a", "--session=" + KS, "--yolo"]), { kept: ["-m", "x", "--yolo"], dropped: ["-S", "--continue", "--agent", "a", "--session=" + KS] });
});

test("KAI-159: a recorded entry whose range review since verified for resume by id takes the reviewed resume facts only", () => {
  const recorded = structuredClone(kimi28);
  recorded.resume.by = { value: "relaunch", state: "verified-local", source: "launched before KAI-159" };
  recorded.launch.argv_template.note = "recorded";
  const now = reviewedResumeEntry(recorded);
  assert.equal(gatedValue(now.resume.by), "conversation_id");
  assert.equal(now.launch.argv_template.note, "recorded", "every other recorded fact stays");
  assert.equal(reviewedResumeEntry(kimi), kimi, "2.7 is still a relaunch");
  const unknownRange = { ...recorded, version_range: ">=9.0.0 <9.1.0" };
  assert.equal(reviewedResumeEntry(unknownRange), unknownRange);
});

test("normalizeHook validates the agent's own agent.report observations", () => {
  const binding = { session_id: REQ.session_id, runtime_epoch: 1, received_at: 1000 };
  const ok = kimiAdapter.normalizeHook({ kind: "observation", session_id: REQ.session_id, runtime_epoch: 1, observed_at: new Date(900).toISOString(), state: "running" }, kimi, binding);
  assert.ok(!isRejection(ok));
  assert.equal(ok.source, "hook");
  assert.equal(ok.state, "running");
  for (const raw of [null, { kind: "status" }, { kind: "observation", session_id: "other", runtime_epoch: 1, observed_at: new Date(900).toISOString() }, { kind: "observation", session_id: REQ.session_id, runtime_epoch: 1, observed_at: "never" }]) {
    assert.ok(isRejection(kimiAdapter.normalizeHook(raw, kimi, binding)), JSON.stringify(raw));
  }
});

test("an adopted Kimi runtime gains only its newly reviewed read-only transcript source", async () => {
  const { kimiAdoptedStatusEntry, unknownEntry, statusPolicyFor } = await import("@kairos/providers");
  const original = unknownEntry("kimi", "2.9.0", "macos");
  const snapshot = structuredClone(original);
  const effective = kimiAdoptedStatusEntry(original, "2.9.0");
  assert.equal(effective.adapter, "full");
  assert.equal(statusPolicyFor(effective).sources.transcript.enabled, true);
  assert.equal(statusPolicyFor(effective).sources.hook.enabled, false);
  for (const field of ["launch", "resume", "identity", "hooks", "sandbox", "version_range"]) assert.deepEqual(effective[field], original[field], field);
  assert.deepEqual(original, snapshot, "no mutation of stored capability or permission facts");
  assert.equal(kimiAdoptedStatusEntry(original, "2.10.0"), original, "a different running version cannot borrow the reader");
  assert.equal(kimiAdoptedStatusEntry(unknownEntry("kimi", "2.11.0", "macos"), "2.11.0").adapter, "generic-pty");
  assert.equal(kimiAdoptedStatusEntry(kimi28, "2.8.1"), kimi28, "an existing reviewed entry stays intact");
  const unverified = structuredClone(kimiAdapter.entries.find((e) => e.version_range === ">=2.9.0 <2.10.0"));
  unverified.status_sources.find((s) => s.kind === "transcript").available.state = "documented";
  assert.equal(kimiAdoptedStatusEntry(original, "2.9.0", [unverified]), original);
});

test("a resumed Kimi log needs exactly one explicit session target matching its durable binding", async () => {
  const { kimiResumedSessionId } = await import("@kairos/providers");
  const sid = "session_9452d486-409a-40c0-ab13-3c8db4428ead";
  for (const argv of [[BIN, "--session", sid], [BIN, "-S", sid], [BIN, `--session=${sid}`]]) assert.equal(kimiResumedSessionId(argv, sid), sid);
  for (const argv of [[BIN], [BIN, "--continue"], [BIN, "--session"], [BIN, "--session", "another"], [BIN, "--session", sid, "--session", sid], [BIN, "--session", sid, "--continue"]]) assert.equal(kimiResumedSessionId(argv, sid), null);
  assert.equal(kimiResumedSessionId([BIN, "--session", sid], null), null);
  assert.equal(kimiResumedSessionId([BIN, "--session", "invalid"], "invalid"), null);
});
