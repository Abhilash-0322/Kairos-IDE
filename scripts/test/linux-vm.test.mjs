// KAI-120: the Linux VM harness's rules (scripts/linux-vm/plan.mjs): every step
// fits one 60-minute heavy job, steps start only at night, the host disk guard
// keeps the 5 GiB reserve, and the result file is schema-valid.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { collectSystemInfo } from "../../benchmarks/result-schema/system-info.mjs";
import { validateResult } from "../../benchmarks/result-schema/validate.mjs";
import { blockedBy, GIB, heldReason, HOST_RESERVE_BYTES, isNight, MAX_CAP_MINUTES, resultFile, runIdFor, selectSteps, startCheck, stepNamed, STEPS, TIERS, verdict } from "../linux-vm/plan.mjs";
import { failureLines } from "../linux-vm/vm.mjs";

const at = (hour, minute = 0) => new Date(2026, 11, 2, hour, minute);

test("every step fits one capped heavy job and needs only earlier steps", () => {
  const seen = new Set();
  for (const step of STEPS) {
    assert.ok(step.capMinutes > 0 && step.capMinutes <= MAX_CAP_MINUTES, `${step.name} cap ${step.capMinutes}`);
    for (const need of step.needs) assert.ok(seen.has(need), `${step.name} needs ${need}, which runs later`);
    seen.add(step.name);
  }
  for (const steps of Object.values(TIERS)) for (const name of steps) stepNamed(name);
});

test("the night window is 22:00 to 07:00 local", () => {
  assert.equal(isNight(at(21, 59)), false);
  assert.equal(isNight(at(22, 0)), true);
  assert.equal(isNight(at(23, 30)), true);
  assert.equal(isNight(at(3, 0)), true);
  assert.equal(isNight(at(6, 59)), true);
  assert.equal(isNight(at(7, 0)), false);
  assert.equal(isNight(at(14, 0)), false);
});

test("a step refuses by day and when its growth would break the 5 GiB reserve", () => {
  const build = stepNamed("build");
  assert.equal(HOST_RESERVE_BYTES, 5 * GIB);
  assert.match(startCheck(build, { now: at(15), freeBytes: 100 * GIB }).reason, /night window/);
  assert.match(startCheck(build, { now: at(23), freeBytes: 6 * GIB }).reason, /host disk guard/);
  assert.equal(startCheck(build, { now: at(23), freeBytes: 6.6 * GIB }).ok, true);
});

test("a step is blocked unless every input step passed", () => {
  assert.equal(blockedBy(stepNamed("smoke-cli"), { units: "pass" }), null);
  assert.match(blockedBy(stepNamed("smoke-cli"), { units: "fail" }), /units \(fail\)/);
  assert.match(blockedBy(stepNamed("app-xvfb"), { build: "pass" }), /units \(not run\)/);
});

test("tiers and --only select steps in harness order", () => {
  assert.deepEqual(selectSteps({ tier: "install" }), ["provision", "sync", "toolchain", "build", "install", "units"]);
  assert.deepEqual(selectSteps({ only: "smoke-cli,build" }), ["build", "smoke-cli"]);
  assert.throws(() => selectSteps({ only: "nope" }), /unknown step/);
  assert.equal(selectSteps().length, STEPS.length);
});

test("the result file validates against result schema v1 and carries every step", () => {
  const sha = "a".repeat(40);
  const run = {
    runId: runIdFor(sha, at(23, 30)), sha, selected: ["provision", "build", "units"], limaVersion: "2.3.0", image: "test", hostFreeGiBStart: "13.2",
    steps: { provision: { status: "pass", seconds: 61.2 }, build: { status: "fail", seconds: 900.5 }, units: { status: "blocked" } },
  };
  assert.equal(run.runId, "2026-12-02-aaaaaaa-233000");
  assert.equal(verdict(run), "fail");
  const result = resultFile(run, collectSystemInfo({ suite: "linux-vm", commit: sha }));
  const check = validateResult(result);
  assert.equal(check.valid, true, JSON.stringify(check.errors));
  assert.equal(result.platform.lane, "lima-ubuntu-24.04-arm64");
  assert.deepEqual(result.measurements.map((row) => row.name), ["total", "provision", "build"]);
  assert.equal(result.labels["step.units"], "blocked");
  assert.equal(verdict({ ...run, steps: { provision: { status: "pass" }, build: { status: "pass" }, units: { status: "pass" } } }), "pass");
});

test("a hold keeps everyone but its holder off the VM until it ends", () => {
  const hold = { holder: "KAI-000", why: "a desktop is open", until: at(18).toISOString() };
  assert.equal(heldReason(null), null);
  assert.match(heldReason(hold, { now: at(17, 59) }), /KAI-000 holds the VM until .*18:00: a desktop is open/);
  assert.match(heldReason(hold, { holder: "KAI-001", now: at(17) }), /KAI-000 holds the VM/);
  assert.equal(heldReason(hold, { holder: "KAI-000", now: at(17) }), null);
  assert.equal(heldReason(hold, { now: at(18) }), null);
  assert.match(heldReason({}, { now: at(17) }), /cannot be read/);
});

test("preflight, nightly and step refuse a held VM; hold and release respect the holder", () => {
  const dir = mkdtempSync(join(tmpdir(), "linux-vm-hold-"));
  const script = fileURLToPath(new URL("../linux-vm/vm.mjs", import.meta.url));
  const vm = (args, holder) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env: { ...process.env, KAIROS_LINUX_VM_HOLD_FILE: join(dir, "hold.json"), KAIROS_LINUX_VM_HOLDER: holder ?? "" } });
  try {
    const until = new Date(Date.now() + 3_600_000).toISOString();
    assert.equal(vm(["hold", "--holder", "one", "--why", "testing", "--until", until]).status, 0);
    for (const args of [["preflight"], ["nightly", "--dry-run"], ["step", "provision", "--run", "none"], ["release", "--holder", "two"], ["hold", "--holder", "two", "--why", "mine", "--until", until]]) {
      const refused = vm(args, "two");
      assert.equal(refused.status, 75, args.join(" "));
      assert.match(refused.stderr, /one holds the VM until .*: testing/);
    }
    assert.notEqual(vm(["step", "provision", "--run", "none"], "one").status, 75);
    assert.equal(vm(["release", "--holder", "one"]).status, 0);
    assert.doesNotMatch(vm(["step", "provision", "--run", "none"], "two").stderr, /holds the VM/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("failure lines pick test failures and errors out of a log", () => {
  const lines = failureLines("ok 1 - fine\nnot ok 2 - broke\n# fail 1\nerror[E0425]: cannot find value\nplain line");
  assert.deepEqual(lines, ["not ok 2 - broke", "# fail 1", "error[E0425]: cannot find value"]);
});
